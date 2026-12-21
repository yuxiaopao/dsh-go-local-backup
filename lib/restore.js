import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setImmediate as yieldTask } from 'node:timers/promises'
import { check, Notice } from './github.js'
import {
  locate,
  stat,
  atomic,
  destination,
  validTarget,
  modelPath,
  privateRoot,
  rollbackRoot,
  json,
  putJson,
  newDir,
  rmTree,
} from './storage.js'
import { download, fingerprint, inspect, room } from './snapshot.js'
import { resumable } from './resume.js'
import { mergeModels } from './models.js'
import { workspaceInputs, mergeWorkspace, workspacePath } from './workspaces.js'

const index = rollbackRoot + '/latest.json'
const changed = '预览后本机文件有变化，请重新预览。'
const conflict = '有文件在恢复后被改动，已停止撤销，保留新内容。'
const missing = '本机还原点不完整。'
const digest = (x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)
const locked = '会话仍在使用，已停止。请关闭其他会话后再试。'
function withLock(root, rel, fn) {
  if (!rel.startsWith('sessions/')) return fn()
  const name = locate(root, path.posix.dirname(rel) + '/session.lock', true)
  const fd = fs.openSync(
    name,
    fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW,
    0o600,
  )
  try {
    // flock applies to the inherited open file description; the parent's fd retains the lease.
    const result = spawnSync('/usr/bin/flock', ['-n', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
      timeout: 3000,
    })
    check(result.status === 0 && fs.fstatSync(fd).ino === stat(name)?.ino, locked)
    return fn()
  } finally {
    fs.closeSync(fd)
  }
}
export function discard(plan) {
  if (plan?.dir) rmTree(plan.dir)
}
export async function preview(root, api, m, keys, replace, step) {
  inspect(m) // Validate the full manifest before pruning or reading resumable parts.
  const dir = newDir(root, privateRoot + '/in-')
  try {
    const cache = resumable(root, api, m, keys)
    let data
    try {
      data = await download(cache.source, m, keys, dir, (a, b, i, n) =>
        step(2, n > 1 ? `文件 ${a}/${b} · 本类分块 ${i}/${n}` : `下载并校验  ${a} / ${b}`),
      )
    } finally {
      cache.finish(!!data)
    }
    step(3, '对比本机文件并检查会话索引')
    const headers = await workspaceInputs(root, dir, data, replace, api.signal)
    const plan = {
      ticket: randomUUID(),
      dir,
      mode: replace ? 'replace' : 'merge',
      add: 0,
      change: 0,
      skip: 0,
      entries: [],
    }
    let needed = 0,
      largest = 0
    for (const [i, f] of data.entries()) {
      api.signal.throwIfAborted()
      if (i % 30 === 0) await yieldTask()
      const rel = destination(f.path),
        target = locate(root, rel),
        s = stat(target)
      check(validTarget(rel) && (!s || s.isFile()), '目标地址与本机文件夹冲突。')
      if (s && !replace && rel !== modelPath && rel !== workspacePath) {
        plan.skip++
        continue
      }
      const before = fingerprint(target)
      if (rel === modelPath || rel === workspacePath) {
        const max = rel === workspacePath ? 8 * 1024 ** 2 : 4 * 1024 ** 2
        check(
          (s?.size || 0) <= max && (stat(f.source)?.size || 0) <= max,
          '索引或模型设置过大，请检查文件。',
        )
        const existing = s ? fs.readFileSync(target) : null,
          incoming = f.synthetic ? null : fs.readFileSync(f.source)
        const result =
          rel === modelPath
            ? mergeModels(existing, incoming, replace)
            : mergeWorkspace(existing, incoming, headers)
        if (!result || result === existing) {
          if (!f.synthetic) plan.skip++
          continue
        }
        fs.writeFileSync(f.source, result, { mode: 0o600 })
      }
      const after = fingerprint(f.source)
      if (before === after) {
        plan.skip++
        continue
      }
      if (s) {
        plan.change++
        needed += s.size
      } else plan.add++
      const size = stat(f.source).size
      needed += size
      largest = Math.max(largest, size, s?.size || 0)
      plan.entries.push({
        rel,
        before,
        after,
        mode: s ? s.mode & 0o777 : 0o600,
        source: f.source,
        exec: f.exec && rel.startsWith('dsh-go/restored-plugins/'),
      })
    }
    check(
      plan.entries.length <= 30000 &&
        Buffer.byteLength(
          JSON.stringify(
            plan.entries.map(({ rel, before, after, mode }) => ({ rel, before, after, mode })),
          ),
        ) <
          11 * 1024 ** 2,
      '还原点过大，请分批选择类别。',
    )
    room(root, needed + largest)
    return plan
  } catch (e) {
    rmTree(dir)
    throw e
  }
}
export function lastPoint(root) {
  const j = json(root, index)
  if (!j) return null
  check(
    typeof j.id === 'string' &&
      /^[a-f0-9-]{36}$/.test(j.id) &&
      Array.isArray(j.entries) &&
      j.entries.length <= 30000,
    missing,
  )
  return { id: j.id, count: j.entries.length, time: j.time, interrupted: j.status !== 'complete' }
}
function previous(root, j, i) {
  return locate(root, `${rollbackRoot}/${j.id}/${i}`)
}
function revert(root, j) {
  const changes = []
  for (const [i, e] of j.entries.entries()) {
    check(
      validTarget(e.rel) &&
        digest(e.after) &&
        (e.before === null || digest(e.before)) &&
        Number.isInteger(e.mode) &&
        e.mode >= 0 &&
        e.mode <= 0o777,
      missing,
    )
    const file = locate(root, e.rel),
      actual = fingerprint(file)
    if (actual === e.before) continue // Interrupted or partially undone transaction.
    check(actual === e.after, conflict)
    const saved = previous(root, j, i)
    if (e.before) check(fingerprint(saved) === e.before, missing)
    changes.push({ file, saved, e })
  }
  for (const { file, saved, e } of changes.reverse())
    withLock(root, e.rel, () => {
      check(fingerprint(file) === e.after, conflict)
      if (e.before) atomic(root, e.rel, saved, e.mode)
      else fs.unlinkSync(file)
    })
}
export function undo(root, ticket) {
  const info = lastPoint(root)
  check(info && info.id === ticket, '请重新打开撤销页面。')
  const j = json(root, index)
  revert(root, j)
  fs.unlinkSync(locate(root, index))
  rmTree(locate(root, rollbackRoot + '/' + info.id))
}
export async function restore(root, plan, ticket) {
  check(plan?.ticket === ticket && plan.entries.length, '请重新预览修改内容。')
  const old = lastPoint(root)
  check(!old?.interrupted, '请先撤销上次中断的恢复。')
  if (old) old.journal = json(root, index)
  const j = { id: randomUUID(), time: new Date().toISOString(), status: 'writing', entries: [] }
  const folder = locate(root, rollbackRoot + '/' + j.id, true)
  fs.mkdirSync(folder, { mode: 0o700 })
  let recorded = false
  try {
    for (const [i, e] of plan.entries.entries()) {
      const { rel, before, after, mode } = e
      check(validTarget(rel) && fingerprint(e.source) === after, changed)
      const file = locate(root, rel)
      check(fingerprint(file) === before, changed)
      if (before) {
        const saved = previous(root, j, i)
        fs.copyFileSync(file, saved, fs.constants.COPYFILE_EXCL)
        fs.chmodSync(saved, 0o600)
        check(fingerprint(saved) === before, changed)
      }
      j.entries.push({ rel, before, after, mode })
      if (i % 30 === 0) await yieldTask()
    }
    putJson(root, index, j)
    recorded = true
    for (const [i, e] of plan.entries.entries()) {
      withLock(root, e.rel, () => {
        const file = locate(root, e.rel)
        check(fingerprint(file) === e.before, changed)
        atomic(root, e.rel, e.source, e.exec ? 0o700 : 0o600)
      })
      if (i % 20 === 0) await yieldTask()
    }
    j.status = 'complete'
    putJson(root, index, j)
  } catch (e) {
    if (recorded) {
      try {
        revert(root, j)
      } catch {
        throw new Notice('恢复中断，还原点已保留。请关掉相关会话后点「撤销上次恢复」。')
      }
      if (old) putJson(root, index, old.journal)
      else fs.unlinkSync(locate(root, index))
    }
    rmTree(folder)
    throw e
  }
  if (old)
    try {
      rmTree(locate(root, rollbackRoot + '/' + old.id))
    } catch {}
  return lastPoint(root)
}
