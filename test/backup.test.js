import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { parse } from 'yaml'
import { controller } from '../lib/index.js'
import { load } from '../lib/auth.js'
import { GitHub, blobId } from '../lib/github.js'
import { mergeModels, projection } from '../lib/models.js'
import { restore, preview, discard, lastPoint, undo } from '../lib/restore.js'
import { backup, download, inspect, inventory } from '../lib/snapshot.js'
import { atomic, kind, modelPath, catalogPath, privateRoot, locate } from '../lib/storage.js'
import { ids } from '../lib/view.js'

// Fixtures only. No access to a real DSH_HOME, login, network or git repository.
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-test-'))
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }))
  return dir
}
function timer() {
  let next,
    time = Date.now()
  return {
    now: () => time,
    after(ms, fn) {
      next = async () => {
        time += ms
        await fn()
      }
      return () => {
        next = null
      }
    },
    next: () => next(),
  }
}
const step = () => {}
const put = (dir, file, text) => atomic(dir, file, Buffer.from(text))
const get = (dir, file) => fs.readFileSync(locate(dir, file), 'utf8')
const session = 'sessions/work/id/session.v4.jsonl'
const model = (id, endpoint = 'https://example.org/v1') =>
  JSON.stringify([
    {
      id: 'llm-pi-ai',
      config: {
        providers: {
          demo: {
            baseURL: endpoint,
            apiKey: 'do-not-copy',
            headers: { Auth: 'no' },
            models: [{ id, maxTokens: 2048 }],
          },
        },
      },
    },
    { id: 'other', config: { secret: 'not exported' } },
  ])
function mock() {
  const blobs = new Map(),
    versions = []
  return {
    blobs,
    versions,
    account: { login: 'demo', id: 11 },
    repoId: 22,
    signal: new AbortController().signal,
    connect: async () => true,
    history: async () => versions,
    head: async () => versions[0]?.sha ?? null,
    manifest: async () => versions[0].manifest,
    async putBlob(b) {
      this.uploads = (this.uploads || 0) + 1
      blobs.set(blobId(b), b)
      return blobId(b)
    },
    async blob(sha) {
      this.reads = (this.reads || 0) + 1
      return blobs.get(sha)
    },
    async publish(head, manifest) {
      assert.equal(head, await this.head())
      const row = {
        time: manifest.time,
        sha: blobId(Buffer.from(JSON.stringify(manifest))),
        manifest,
      }
      versions.unshift(row)
      return row
    },
  }
}
async function fixture(t) {
  const root = temp(t),
    api = mock()
  put(root, session, '{"text":"hi"}\n')
  put(root, modelPath, model('remote'))
  put(root, 'AGENTS.md', 'instructions')
  put(
    root,
    catalogPath,
    JSON.stringify({ dependencies: { 'local-backup': '1.0.0', plugin: 'file:/tmp/private' } }),
  )
  put(root, 'dsh-go/plugins/local-demo/lib/index.js', '/* never run */')
  put(root, 'dsh-go/plugins/local-demo/.env', 'hidden')
  put(root, 'attachments/v1/objects/test', Buffer.alloc(4 * 1024 * 1024 + 7, 7))
  put(root, 'sessions/work/id/session.lock', 'lock')
  await backup(root, api, ids, step)
  return { root, api, m: await api.manifest() }
}
test('five categories, chunk boundaries, incremental upload, selection, restore and undo', async (t) => {
  const { api, root, m } = await fixture(t),
    dest = temp(t)
  assert.deepEqual(Object.keys(inspect(m)), ids)
  assert.equal(m.files.length, 6)
  const uploads = api.uploads
  await backup(root, api, ids, step)
  assert.equal(api.uploads, uploads)
  const chats = await preview(dest, api, m, ['sessions'], false, step)
  assert.equal(chats.add, 1)
  assert.equal(api.reads, 1)
  assert(!fs.existsSync(path.join(dest, session)))
  discard(chats)
  const r = await preview(dest, api, m, ids, false, step)
  const point = await restore(dest, r, r.ticket)
  discard(r)
  assert.equal(point.count, 6)
  assert.equal(get(dest, session), get(root, session))
  assert.deepEqual(
    fs.readFileSync(path.join(dest, 'attachments/v1/objects/test')),
    fs.readFileSync(path.join(root, 'attachments/v1/objects/test')),
  )
  assert(!get(dest, modelPath).includes('do-not-copy'))
  assert(!get(dest, modelPath).includes('other'))
  assert(!fs.existsSync(path.join(dest, 'dsh-go/plugins/local-demo')))
  assert(!get(dest, 'dsh-go/restored-plugins/installed.json').includes('/tmp/private'))
  const second = await preview(dest, api, m, ids, false, step)
  assert.equal(second.skip, 6)
  assert.equal(second.entries.length, 0)
  discard(second)
  undo(dest, point.id)
  assert(!lastPoint(dest))
  assert(r.entries.every((e) => !fs.existsSync(path.join(dest, e.rel))))
})
test('reject traversal, symlinks, nested credentials and a damaged block before restore', async (t) => {
  for (const p of [
    '../sessions/a',
    'sessions/../a',
    'sessions/a\\b',
    '/sessions/z',
    'sessions/.credentials.yaml',
    'plugins/x/node_modules/a',
    'plugins/demo/.git/config',
    'dsh-go/plugins/local-backup/config.json',
    'profiles/web/.credentials.yaml',
    'dsh-go/backup-secrets/config.json',
  ])
    assert.equal(kind(p), null)
  const { m, api } = await fixture(t),
    root = temp(t)
  fs.symlinkSync(temp(t), path.join(root, 'sessions'))
  await assert.rejects(preview(root, api, m, ['sessions'], false, step), /符号链接/)
  assert.throws(() => inspect({ ...m, files: [...m.files, m.files[0]] }))
  const p = m.parts.find((p) => p.group === 'records')
  api.blobs.set(p.sha, Buffer.alloc(p.size, 4))
  await assert.rejects(preview(root, api, m, ['records'], false, step), /校验/)
  assert(!fs.existsSync(path.join(root, 'AGENTS.md')))
})
test('merge keeps local edits, replace validates its ticket and detects edits both ways', async (t) => {
  const { m, api } = await fixture(t),
    root = temp(t)
  put(root, 'AGENTS.md', 'local')
  const show = (replace) => preview(root, api, m, ['records'], replace, step)
  const skip = await show(false)
  assert.equal(skip.skip, 1)
  discard(skip)
  const stale = await show(true)
  assert.equal(stale.change, 1)
  await assert.rejects(restore(root, stale, 'invalid'), /预览/)
  put(root, 'AGENTS.md', 'edit')
  await assert.rejects(restore(root, stale, stale.ticket), /变化/)
  discard(stale)
  assert(!lastPoint(root))
  const plan = await show(true),
    point = await restore(root, plan, plan.ticket)
  discard(plan)
  assert.equal(get(root, 'AGENTS.md'), 'instructions')
  put(root, 'AGENTS.md', 'new')
  assert.throws(() => undo(root, point.id), /改动/)
  assert.equal(get(root, 'AGENTS.md'), 'new')
  put(root, 'AGENTS.md', 'instructions')
  undo(root, point.id)
  assert.equal(get(root, 'AGENTS.md'), 'edit')
})
test('a busy session rolls back earlier writes and preserves the previous undo point', async (t) => {
  const { m, api } = await fixture(t),
    root = temp(t)
  const prior = await preview(root, api, m, ['models'], false, step),
    saved = await restore(root, prior, prior.ticket)
  discard(prior)
  const r = await preview(root, api, m, ['sessions', 'records'], false, step)
  r.entries.reverse()
  const fd = fs.openSync(locate(root, 'sessions/work/id/session.lock', true), 'w')
  try {
    assert.equal(
      spawnSync('/usr/bin/flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] })
        .status,
      0,
    )
    await assert.rejects(restore(root, r, r.ticket), /会话仍在使用/)
    assert(!fs.existsSync(path.join(root, 'AGENTS.md')))
    assert(!fs.existsSync(path.join(root, session)))
    assert.equal(lastPoint(root).id, saved.id)
    undo(root, saved.id)
  } finally {
    fs.closeSync(fd)
    discard(r)
  }
})
test('model merge preserves local keys, unrelated rows and endpoint ownership', () => {
  const local = Buffer.from(model('local')),
    input = projection(modelPath, Buffer.from(model('remote')))
  const [llm, other] = parse(mergeModels(local, input, false).toString())
  const p = llm.config.providers.demo
  assert.equal(other.id, 'other')
  assert.equal(p.apiKey, 'do-not-copy')
  assert.deepEqual(
    p.models.map((m) => m.id),
    ['local', 'remote'],
  )
  assert.equal(
    mergeModels(local, Buffer.from(model('new', 'https://different.example/')), true),
    local,
  )
})
test('old version import allows only supported files and reprojects the model list', async (t) => {
  const api = mock(),
    b = Buffer.from(model('old')),
    sha = await api.putBlob(b)
  api.legacy = async () =>
    [modelPath, 'profiles/web/.credentials.yaml', 'dsh-go/backup-secrets/config.json'].map(
      (path) => ({ path, size: b.length, sha, exec: false }),
    )
  const { m } = await inventory(api, { old: true })
  assert.equal(m.files.length, 1)
  const [file] = await download(api, m, ids, temp(t))
  assert(!fs.readFileSync(file.source, 'utf8').includes('do-not-copy'))
})
test('public, forked, swapped, or foreign repositories never receive a blob', async () => {
  const user = { id: 11, login: 'demo' },
    repo = {
      private: true,
      fork: false,
      owner: user,
      visibility: 'private',
      full_name: 'demo/dsh-backup',
      id: 22,
    }
  for (const patch of [
    { private: false },
    { visibility: 'public' },
    { fork: true },
    { owner: { id: 9 } },
    { full_name: 'demo/code' },
    { id: 23 },
  ]) {
    let writes = 0,
      changed = false
    const api = new GitHub('fixture', new AbortController().signal, async (url, opts) => {
      if (opts.method !== 'GET') writes++
      return Response.json(url.endsWith('/user') ? user : changed ? { ...repo, ...patch } : repo)
    })
    await api.connect({ repoId: 22 })
    changed = true
    await assert.rejects(api.putBlob(Buffer.from('no')))
    assert.equal(writes, 0)
  }
})
test('private repository creation is restricted to backup; a lost binding never recreates it', async () => {
  const user = { id: 11, login: 'demo' }
  let repo = null
  const writes = []
  const api = new GitHub('fixture', new AbortController().signal, async (url, opts) => {
    const p = new URL(url).pathname
    if (opts.method !== 'GET') writes.push([opts.method, p, JSON.parse(opts.body)])
    if (p === '/user') return Response.json(user)
    if (p === '/user/repos')
      repo = {
        private: true,
        fork: false,
        owner: user,
        visibility: 'private',
        full_name: 'demo/dsh-backup',
        id: 22,
        size: 0,
      }
    if (p.endsWith('/branches')) return Response.json([])
    return repo ? Response.json(repo) : new Response('', { status: 404 })
  })
  assert.equal(await api.connect({}), false)
  assert.equal(writes.length, 0)
  await assert.rejects(api.connect({ repoId: 22 }, true), /不可见/)
  assert.equal(writes.length, 0)
  assert.equal(await api.connect({}, true), true)
  assert.equal(writes.length, 2)
  assert.equal(writes[0][2].private, true)
  assert.equal(writes[0][2].name, 'dsh-backup')
  assert.deepEqual(writes[1].slice(0, 2), ['PUT', '/repos/demo/dsh-backup/contents/README.md'])
  assert.equal(await api.connect({ repoId: 22 }), true)
  assert.equal(writes.length, 2)
})
test('controller login, automatic backup, versions, chat-only preview, confirm and undo', async (t) => {
  const root = temp(t),
    api = mock(),
    clock = timer(),
    c = controller(
      root,
      () => api,
      async () => 'fixture-local-token',
      clock,
    )
  t.after(() => c.close())
  const data = () => {
    let d
    c.panel.data({}, (x) => {
      d = x
    })()
    assert(!JSON.stringify(d).includes('fixture-local-token'))
    return d
  }
  const tap = async (id, value) => {
    const reply = c.panel.actions[id]({}, { value })
    await c.settled()
    assert(!reply?.toast, reply?.toast)
  }
  const find = (id) =>
    data()
      .body.flatMap((n) => n.items || [])
      .find((a) => a.action?.id === id)?.action.args
  assert(!load(root))
  await tap('login')
  assert.equal(load(root).account, 'demo')
  assert.equal(fs.statSync(locate(root, privateRoot + '/config.json')).mode & 0o777, 0o600)
  put(root, session, 'sample')
  put(root, 'AGENTS.md', 'example')
  await clock.next()
  assert(load(root).lastBackup)
  await tap('refresh')
  assert(JSON.stringify(data()).includes(api.versions[0].sha.slice(0, 7)))
  assert.equal(c.panel.actions.scope, undefined)
  assert.equal(c.panel.actions.backup, undefined)
  assert.equal(load(root).auto.mode, 'on')
  fs.unlinkSync(locate(root, session))
  await tap('restore')
  await tap('choose', find('choose'))
  await tap('chats')
  await tap('preview')
  assert(!fs.existsSync(path.join(root, session)))
  await tap('apply', find('apply'))
  assert.equal(get(root, session), 'sample')
  await tap('undo')
  await tap('undoCommit', find('undoCommit'))
  assert(!fs.existsSync(path.join(root, session)))
  const reads = api.reads
  await tap('latestChats')
  assert.equal(api.reads, reads + 1)
  assert(find('apply'))
  await tap('revise')
  await tap('home')
  await tap('latest')
  assert(find('apply'))
  assert(!fs.existsSync(path.join(root, session)))
  await tap('revise')
  assert(!find('apply'))
  await tap('home')
  await tap('latest')
  await tap('apply', find('apply'))
  assert.equal(get(root, session), 'sample')
  await tap('disconnect')
  await tap('logout')
  assert.equal(load(root), null)
})
