import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { blobId, sha256 } from '../lib/github.js'
import { resumable, cleanPartial } from '../lib/resume.js'
import { pack } from '../lib/snapshot.js'
import { preview, restore, discard, undo } from '../lib/restore.js'
import { atomic, locate, newDir, privateRoot, catalogPath, packagePrefix } from '../lib/storage.js'
import { exportOne, restored } from '../lib/packages.js'

const signal = new AbortController().signal
function temp(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  return base
}
const store = (root, name, text) => atomic(root, name, Buffer.from(text))
const part = (b) => ({ sha: blobId(b), size: b.length, hash: sha256(b), group: 'files' })

test('a new preview can finish a broken transfer using only verified parts', async (t) => {
  const source = temp(t),
    dest = temp(t),
    dir = newDir(source, 'chunks-')
  const name = 'attachments/v1/objects/photos'
  const data = Buffer.alloc(4 * 1024 ** 2 + 23, 3)
  store(source, name, data)
  const m = await pack(source, dir, ['files'], signal)
  assert.equal(m.parts.length, 2)
  const calls = []
  let online = false
  const api = {
    account: { id: 22 },
    repoId: 42,
    signal,
    async blob(sha) {
      calls.push(sha)
      if (!online && sha === m.parts[1].sha) throw new Error('fixture offline')
      return fs.readFileSync(path.join(dir, sha))
    },
  }
  const show = () => preview(dest, api, m, ['files'], false, () => {})
  await assert.rejects(show(), /fixture offline/)
  assert(!fs.existsSync(locate(dest, name)))
  assert.equal(calls.length, 2)
  const cache = locate(dest, privateRoot + '/partial-v2')
  assert.equal(fs.readdirSync(cache).length, 1)
  online = true
  const plan = await show()
  assert.equal(calls.length, 3)
  assert.equal(calls[2], m.parts[1].sha)
  assert(!fs.existsSync(cache))
  assert.deepEqual(fs.readFileSync(plan.entries[0].source), data)
  discard(plan)
})

test('resume checks account, repository, content, expiry and explicit cleanup', async (t) => {
  const root = temp(t),
    data = Buffer.from('fixture bytes'),
    p = part(data),
    m = { format: 2, files: [p], parts: [p] }
  let calls = 0
  const api = {
    signal,
    repoId: 11,
    account: { id: 12 },
    async blob() {
      calls++
      return data
    },
  }
  const fetchOne = async () => {
    const cache = resumable(root, api, m, ['files'])
    assert.deepEqual(await cache.source.blob(p.sha, p.size), data)
    assert(cache.saved)
    cache.finish(false)
  }
  await fetchOne()
  await fetchOne()
  assert.equal(calls, 1)
  const file = locate(root, `${privateRoot}/partial-v2/12-11-${p.sha}`)
  fs.writeFileSync(file, Buffer.alloc(p.size))
  await fetchOne()
  assert.equal(calls, 2)
  fs.utimesSync(file, new Date(0), new Date(0))
  await fetchOne()
  assert.equal(calls, 3)
  api.account.id++
  await fetchOne()
  assert.equal(calls, 4)
  assert(!fs.existsSync(file))
  api.repoId++
  await fetchOne()
  assert.equal(calls, 5)
  cleanPartial(root, true)
  assert(!fs.existsSync(locate(root, privateRoot + '/partial-v2')))
})

test('eligible installed bundle round-trips without running scripts or copying hidden data, exports just once', async (t) => {
  const src = temp(t),
    dest = temp(t),
    share = temp(t),
    chunks = temp(t)
  const entry = 'profiles/web/node_modules/demo',
    name = 'demo-1.0.0.tgz'
  store(
    src,
    catalogPath,
    JSON.stringify({ dependencies: { demo: '1.0.0' }, dsh: { profile: { bundles: ['demo'] } } }),
  )
  const def = {
    name: 'demo',
    version: '1.0.0',
    main: 'lib/index.js',
    files: ['lib', 'cfg', '!lib/dev.js'],
    dsh: { bundle: { patch: './patch.yml' } },
    scripts: { prepare: 'exit 1' },
  }
  store(src, entry + '/package.json', JSON.stringify(def))
  store(src, entry + '/patch.yml', '[]')
  for (const f of [
    'lib/index.js',
    'lib/dev.js',
    'lib/.env',
    'cfg/secret.json',
    'cfg/readme.txt',
    'unlisted.js',
  ])
    store(src, entry + '/' + f, 'fixture')
  fs.symlinkSync(locate(src, entry + '/unlisted.js'), locate(src, entry + '/lib/link'))
  const m = await pack(src, chunks, ['plugins'], signal)
  assert(m.files.some((f) => f.path === packagePrefix + name))
  const api = { signal, blob: (sha) => fs.readFileSync(path.join(chunks, sha)) }
  const plan = await preview(dest, api, m, ['plugins'], false, () => {})
  const point = await restore(dest, plan, plan.ticket)
  discard(plan)
  assert.deepEqual(restored(dest), [name])
  assert(!fs.existsSync(locate(dest, catalogPath)))
  exportOne(dest, name, share)
  const file = path.join(share, 'Download', 'DSH-Go', name)
  assert.deepEqual(
    execFileSync('/usr/bin/tar', ['-tzf', file], { encoding: 'utf8' }).trim().split('\n').sort(),
    ['package/cfg/readme.txt', 'package/lib/index.js', 'package/package.json', 'package/patch.yml'],
  )
  assert.throws(() => exportOne(dest, name, share), /同名/)
  assert.throws(() => exportOne(dest, '../' + name, share))
  undo(dest, point.id)
  assert.deepEqual(restored(dest), [])
  assert(fs.existsSync(file))
})
