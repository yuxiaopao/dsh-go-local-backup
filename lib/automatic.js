import fs from 'node:fs'
import { Worker } from 'node:worker_threads'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { load, save } from './auth.js'
import { check, Notice, sha256, validId } from './github.js'
import { packageSources } from './packages.js'
import { backup } from './snapshot.js'
import { listFiles, locate, privateRoot, stat } from './storage.js'
import { ids } from './view.js'

const minute = 60_000
export const timing = {
  start: 12_000,
  quiet: 20_000,
  minimum: 2 * minute,
  poll: 5 * minute,
  audit: 24 * 60 * minute,
  retry: minute,
  maxRetry: 30 * minute,
}
const system = {
  now: Date.now,
  after: (ms, fn) => {
    const t = setTimeout(fn, ms)
    t.unref?.()
    return () => clearTimeout(t)
  },
}

// One engine-owned alarm, independent of the panel subscriptions. Turn events
// only move an existing alarm earlier; a busy chat cannot postpone it forever.
export function schedule(run, clock = system) {
  let cancel,
    due = 0,
    earliest = 0,
    failures = 0,
    running = false,
    wanted = false,
    enabled = false,
    epoch = 0
  function arm(delay) {
    if (!enabled) return
    if (running) {
      wanted = true
      return
    }
    const now = clock.now(),
      next = Math.max(now + delay, earliest)
    if (cancel && due <= next) return
    cancel?.()
    due = next
    cancel = clock.after(next - now, tick)
  }
  async function tick() {
    cancel = undefined
    due = 0
    if (!enabled || running) return
    const generation = epoch
    running = true
    wanted = false
    let result
    try {
      result = await run()
    } catch {
      result = 'failed'
    } finally {
      running = false
      if (enabled && generation === epoch) {
        if (result === 'failed') {
          const delay = Math.min(timing.maxRetry, timing.retry * 2 ** Math.min(5, failures++))
          earliest = clock.now() + delay
          arm(delay)
        } else if (result === 'busy') arm(timing.quiet)
        else {
          failures = 0
          earliest = result === 'success' ? clock.now() + timing.minimum : 0
          arm(wanted ? timing.quiet : timing.poll)
        }
      } else if (enabled) arm(timing.start)
    }
  }
  function stop() {
    enabled = false
    epoch++
    cancel?.()
    cancel = undefined
    due = earliest = failures = 0
    wanted = false
  }
  return {
    start() {
      stop()
      enabled = true
      arm(timing.start)
    },
    stop,
    turn() {
      arm(timing.quiet)
    },
    get due() {
      return due
    },
  }
}

// flock is released by the OS even after an engine crash. Share this lock with
// restore/undo so another engine cannot snapshot a half-written restore.
export async function exclusive(root, work) {
  const file = locate(root, privateRoot + '/sync.lock', true)
  const fd = fs.openSync(
    file,
    fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW,
    0o600,
  )
  try {
    const result = spawnSync('/usr/bin/flock', ['-n', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
      timeout: 3000,
    })
    check(
      result.status === 0 && fs.fstatSync(fd).ino === stat(file)?.ino,
      '另一个引擎正在备份或恢复，请稍后再试。',
    )
    return await work()
  } finally {
    fs.closeSync(fd)
  }
}

// Only fingerprints stay on this device. Never serialize these stats, file
// names, or bundle source paths into an additional cloud index.
export function scanSources(root, signal) {
  const files = listFiles(root, ids),
    sources = packageSources(root, signal)
  const digests = Object.fromEntries(ids.map((k) => [k, createHash('sha256')]))
  const add = (group, name, s) => {
    signal.throwIfAborted()
    check(s?.isFile(), '备份源正在更新。')
    digests[group].update(
      JSON.stringify([name, s.dev, s.ino, s.mode, s.size, s.mtimeMs, s.ctimeMs]),
    )
  }
  for (const f of files) add(f.group, f.path, f.info)
  for (const { installed, files: items, filename } of sources)
    for (const f of items) add('plugins', filename + '/' + f, stat(locate(installed, f)))
  const stamps = Object.fromEntries(ids.map((k) => [k, digests[k].digest('hex')]))
  return { files, sources, stamps }
}
async function readSources(root, signal) {
  signal.throwIfAborted()
  const worker = new Worker(new URL('./scan-worker.js', import.meta.url), {
    workerData: { job: 'local-backup:scan', root },
    execArgv: [],
  })
  const stop = () => {
    void worker.terminate()
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    const result = await new Promise((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', () => reject(new Notice('本机检查中断。')))
    })
    signal.throwIfAborted()
    check(result.scan, result.error)
    return result.scan
  } finally {
    signal.removeEventListener('abort', stop)
    await worker.terminate()
  }
}
export function enrollment(version, mode = 'on') {
  return { mode, head: version && !version.old ? version.sha : null }
}
export class Protect extends Notice {}
const hasChats = (m) =>
  m?.files.some(
    (f) => /^sessions\/.+\/session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(f.path) && f.size > 0,
  )
const changed = '云端有其他设备的新版本。请先恢复最新备份，或确认以本机为准。'

// Never infer consent from gh's global sign-in or a legacy saved token.
// The installation must opt in at login or explicitly enable this binding.
export async function automatic(root, cfg, client, signal, step, now = Date.now()) {
  const state = cfg.auto
  function assertActive() {
    signal.throwIfAborted()
    const saved = load(root)
    check(
      state?.mode === 'on' &&
        saved?.auto?.mode === 'on' &&
        saved.token === cfg.token &&
        saved.repo === cfg.repo &&
        saved.userId === cfg.userId &&
        saved.repoId === cfg.repoId &&
        saved.auto.head === state.head,
      '本机绑定已变化，已停止上传。',
    )
  }
  assertActive()
  check(state.head === null || validId(state.head), '本机同步记录异常，请重新登录。')
  const scan = await readSources(root, signal)
  assertActive()
  if (!scan.files.length && !scan.sources.length) return { empty: true }
  const age = now - state.audit
  const reuse =
    state.head && age >= 0 && age < timing.audit
      ? ids.filter((k) => state.stamps?.[k] === scan.stamps[k])
      : []
  if (reuse.length === ids.length) return { idle: true }
  step(1, '核对账号与私密仓库')
  const api = client(cfg.token, signal)
  check(await api.connect(cfg, true), '未连接到个人私密仓库。')
  assertActive()
  cfg.userId = api.account.id
  cfg.repoId = api.repoId
  save(root, cfg)
  const result = await backup(root, api, ids, step, {
    scan,
    base: state.head,
    reuse,
    assertActive,
    beforeUpload(head, prior, next) {
      assertActive()
      // A previous HTTP response can be lost after GitHub advances the ref.
      const recovered = prior && state.pending === sha256(JSON.stringify(prior))
      if (head !== state.head && !recovered) throw new Protect(changed)
      if (hasChats(prior) && !hasChats(next))
        throw new Protect('本机缺少云端会话，已保护原备份。请先恢复会话。')
      state.pending = sha256(JSON.stringify(next))
      save(root, cfg)
    },
  })
  assertActive()
  cfg.lastBackup = result.version.time
  cfg.auto = {
    mode: 'on',
    head: result.version.sha,
    stamps: scan.stamps,
    audit: reuse.length ? state.audit : now,
  }
  save(root, cfg)
  return result
}
