import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { apply, controller } from '../lib/index.js'
import { exclusive, schedule, timing } from '../lib/automatic.js'
import { load, save } from '../lib/auth.js'
import { blobId, Notice } from '../lib/github.js'
import { atomic, locate, modelPath, privateRoot, putJson, rollbackRoot } from '../lib/storage.js'
import { download, inspect } from '../lib/snapshot.js'
import { ids } from '../lib/view.js'

function dir(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-'))
  t.after(() => fs.rmSync(folder, { force: true, recursive: true }))
  return folder
}
const write = (root, p, s) => atomic(root, p, Buffer.from(s))
const chat = 'sessions/project/abc/session.v4.jsonl.zstd'
const pic = 'attachments/v1/objects/aa/obj'
const plugin = 'dsh-go/plugins/local-other/lib/index.js'
const populate = (root) => {
  write(root, chat, 'hello')
  write(root, pic, 'image')
  write(root, plugin, '// plugin')
  write(root, 'AGENTS.md', 'example')
  write(
    root,
    modelPath,
    JSON.stringify([
      {
        id: 'llm-pi-ai',
        config: { providers: { demo: { apiKey: 'local-only-value', models: [{ id: 'demo' }] } } },
      },
    ]),
  )
  write(root, 'plugins/.env', 'not for upload')
}
function clock() {
  let now = Date.now(),
    job
  return {
    now: () => now,
    get delay() {
      return job?.ms
    },
    after(ms, fn) {
      assert(!job, 'no overlapping alarms')
      job = { ms, fn }
      return () => {
        job = null
      }
    },
    async next() {
      assert(job, 'no alarm scheduled')
      const { ms, fn } = job
      job = null
      now += ms
      await fn()
    },
  }
}
function cloud() {
  const blobs = new Map(),
    rows = []
  return {
    account: { login: 'demo', id: 11 },
    repoId: 22,
    signal: new AbortController().signal,
    writes: 0,
    connects: 0,
    rows,
    blobs,
    async connect() {
      this.connects++
      if (this.offline) throw new Notice('网络未连接。')
      return true
    },
    async history() {
      return rows.slice()
    },
    async head() {
      return rows[0]?.sha ?? null
    },
    async manifest(sha) {
      return rows.find((r) => r.sha === sha).m
    },
    async putBlob(buf) {
      this.writes++
      blobs.set(blobId(buf), buf)
    },
    async blob(sha) {
      return blobs.get(sha)
    },
    async publish(parent, m) {
      assert.equal(parent, await this.head())
      assert(!JSON.stringify(m).includes('local-only-value'))
      const row = { sha: blobId(Buffer.from(JSON.stringify(m))), time: m.time, m }
      rows.unshift(row)
      if (this.lost) {
        this.lost = false
        throw new Notice('响应中断。')
      }
      return row
    },
  }
}
function run(t, api, root = dir(t)) {
  const time = clock(),
    c = controller(
      root,
      () => api,
      async () => 'fixture-token',
      time,
    )
  t.after(() => c.close())
  return {
    time,
    c,
    root,
    async tap(id, value) {
      const r = c.panel.actions[id]({}, { value })
      assert(!r?.toast, r?.toast)
      await c.settled()
    },
    ui() {
      let view
      c.panel.data({}, (d) => {
        view = d
      })()
      assert(!JSON.stringify(view).includes('fixture-token'))
      return view
    },
  }
}
function ticket(dev) {
  return dev
    .ui()
    .body.flatMap((x) => x.items || [])
    .find((x) => x.action?.id === 'apply')?.action.args
}

test('login schedules all five groups without any subscription, restart catches up and deduplicates', async (t) => {
  const api = cloud(),
    a = run(t, api)
  populate(a.root)
  assert.equal(a.time.delay, undefined)
  await a.tap('login')
  assert.equal(a.time.delay, timing.start)
  assert.equal(api.rows.length, 0)
  await a.time.next()
  assert.equal(api.rows.length, 1)
  const m = api.rows[0].m
  assert.deepEqual(Object.keys(inspect(m)), ids)
  assert.equal(m.files.length, 5)
  for (const b of api.blobs.values())
    for (const s of ['fixture-token', 'local-only-value', 'not for upload']) assert(!b.includes(s))
  const count = api.connects,
    writes = api.writes
  await a.time.next()
  assert.equal(api.connects, count)
  assert.equal(api.rows.length, 1)
  write(a.root, chat, 'hello')
  await a.time.next()
  assert.equal(api.rows.length, 1)
  assert.equal(api.writes, writes)
  write(a.root, chat, 'user added text')
  a.c.turnEnded()
  a.c.turnEnded()
  assert.equal(a.time.delay, timing.minimum)
  await a.time.next()
  assert.equal(api.rows.length, 2)
  assert.equal(api.writes, writes + 1)
  assert.deepEqual(Object.keys(inspect(api.rows[0].m)), ids)
  const data = await download(api, api.rows[0].m, ids, dir(t))
  assert.equal(fs.readFileSync(data.find((x) => x.path === pic).source, 'utf8'), 'image')
  a.c.close()
  assert.equal(a.time.delay, undefined)
  write(a.root, 'AGENTS.md', 'edit during shutdown')
  const b = run(t, api, a.root)
  await b.time.next()
  assert.equal(api.rows.length, 3)
  assert.equal(api.writes, writes + 2)
  await b.tap('pause')
  assert.equal(b.time.delay, undefined)
  b.c.turnEnded()
  assert.equal(b.time.delay, undefined)
  b.c.close()
  const d = run(t, api, a.root)
  assert.equal(d.time.delay, undefined)
  await d.tap('resume')
  await d.time.next()
  assert.equal(api.rows.length, 3)
  await d.tap('disconnect')
  await d.tap('logout')
  assert.equal(d.time.delay, undefined)
  assert.equal(load(a.root), null)
})
test('existing backup blocks new phone writes, partial restore stays on hold, full restore re-arms', async (t) => {
  const api = cloud(),
    a = run(t, api)
  populate(a.root)
  await a.tap('login')
  await a.time.next()
  const b = run(t, api)
  write(b.root, 'AGENTS.md', 'new device')
  await b.tap('login')
  b.c.turnEnded()
  assert.equal(b.time.delay, undefined)
  assert.equal(load(b.root).auto.mode, 'hold')
  await b.tap('latestChats')
  await b.tap('apply', ticket(b))
  assert.equal(b.time.delay, undefined)
  await b.tap('latest')
  assert.equal(b.time.delay, undefined)
  await b.tap('apply', ticket(b))
  assert.equal(b.time.delay, timing.start)
  assert.equal(api.rows.length, 1)
  assert.equal(load(b.root).auto.mode, 'on')
  await b.time.next()
  assert.equal(api.rows.length, 2)
  assert(
    api.rows[0].m.files.some((f) => f.path === plugin),
    'restored but inactive plugin retained',
  )
  assert.equal(fs.existsSync(path.join(b.root, plugin)), false)
  write(a.root, chat, 'new local edit on original phone')
  const count = api.writes
  await a.time.next()
  assert.equal(api.rows.length, 2)
  assert.equal(api.writes, count)
  assert.equal(load(a.root).auto.mode, 'hold')
})
test('empty local sessions and interrupted restore cannot supersede cloud chats', async (t) => {
  const api = cloud(),
    a = run(t, api)
  populate(a.root)
  await a.tap('login')
  await a.time.next()
  fs.unlinkSync(locate(a.root, chat))
  write(a.root, 'AGENTS.md', 'new settings')
  const restoreFile = rollbackRoot + '/latest.json'
  putJson(a.root, restoreFile, { id: '0'.repeat(36), status: 'writing', entries: [] })
  await a.time.next()
  assert.equal(a.time.delay, timing.retry)
  assert.equal(api.rows.length, 1)
  fs.unlinkSync(locate(a.root, restoreFile))
  await a.time.next()
  assert.equal(load(a.root).auto.mode, 'hold')
  assert.equal(api.rows.length, 1)
})
test('network failures back off, recover a lost publish response, and never duplicate versions', async (t) => {
  const api = cloud(),
    a = run(t, api)
  populate(a.root)
  await a.tap('login')
  api.offline = true
  await a.time.next()
  a.c.turnEnded()
  assert.equal(a.time.delay, timing.retry)
  await a.time.next()
  assert.equal(a.time.delay, timing.retry * 2)
  assert.equal(api.rows.length, 0)
  api.offline = false
  api.lost = true
  await a.time.next()
  assert.equal(api.rows.length, 1)
  assert(load(a.root).auto.pending)
  write(a.root, chat, 'more after a lost confirmation')
  await a.time.next()
  assert.equal(api.rows.length, 2)
  assert.equal(load(a.root).auto.head, api.rows[0].sha)
  assert.equal(load(a.root).auto.pending, undefined)
  await a.time.next()
  assert.equal(api.rows.length, 2)
})
test('old manual-only accounts wait for opt-in and ignore the old subset, pending previews block uploads', async (t) => {
  const root = dir(t)
  populate(root)
  putJson(root, privateRoot + '/config.json', {
    token: 'fixture-token',
    repo: 'demo/dsh-backup',
    scope: ['sessions'],
  })
  const api = cloud(),
    a = run(t, api, root)
  a.c.turnEnded()
  assert.equal(a.time.delay, undefined)
  await a.tap('adopt')
  await a.tap('enable')
  await a.time.next()
  assert.equal(api.rows.length, 1)
  assert.deepEqual(Object.keys(inspect(api.rows[0].m)), ids)
  fs.unlinkSync(locate(root, pic))
  await a.tap('latest')
  assert(ticket(a))
  await a.time.next()
  assert.equal(a.time.delay, timing.quiet)
  assert.equal(api.rows.length, 1)
  await a.tap('apply', ticket(a))
  await a.time.next()
  assert.equal(api.rows.length, 1)
  await exclusive(root, async () => {
    await assert.rejects(
      exclusive(root, async () => {}),
      /另一个引擎/,
    )
  })
  const cfg = load(root)
  cfg.auto.mode = 'paused'
  save(root, cfg)
  write(root, chat, 'changed elsewhere')
  await a.time.next()
  assert.equal(api.rows.length, 1)
})
test('timer coalesces turn events, respects backoff, does not overlap or revive after disposal', async () => {
  const time = clock()
  let n = 0,
    release
  const alarm = schedule(async () => {
    n++
    if (n === 1) return 'idle'
    if (n === 2) {
      await new Promise((r) => {
        release = r
      })
      return 'success'
    }
    return 'failed'
  }, time)
  alarm.start()
  await time.next()
  assert.equal(time.delay, timing.poll)
  for (let i = 0; i < 100; i++) alarm.turn()
  assert.equal(time.delay, timing.quiet)
  const running = time.next()
  alarm.turn()
  alarm.turn()
  assert.equal(time.delay, undefined)
  release()
  await running
  assert.equal(time.delay, timing.minimum)
  assert.equal(n, 2)
  for (let i = 0; i < 9; i++) {
    await time.next()
    alarm.turn()
    assert.equal(time.delay, Math.min(timing.maxRetry, timing.retry * 2 ** i))
  }
  alarm.stop()
  alarm.turn()
  assert.equal(time.delay, undefined)
})
test('native plugin registers session completion at engine scope and disposes without opening panel', (t) => {
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = dir(t)
  try {
    let fn, dispose, feed
    const ctx = {
      inject(keys, cb) {
        assert.deepEqual(keys, ['dshGo'])
        cb(ctx)
      },
      on(name, cb) {
        assert.equal(name, 'session/event')
        fn = cb
      },
      effect(cb) {
        dispose = cb()
      },
      dshGo: {
        on() {},
        panel(id, panel) {
          feed = panel
        },
      },
    }
    apply(ctx)
    fn({}, { type: 'turn/end' })
    assert(feed.actions.login)
    assert(!feed.actions.backup)
    dispose()
  } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
  }
})
