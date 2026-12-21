import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { setImmediate as yieldTask } from 'node:timers/promises'
import { check, blobId, validId, sha256 } from './github.js'
import {
  kind,
  listFiles,
  modelPath,
  catalogPath,
  destination,
  privateRoot,
  newDir,
  rmTree,
  locate,
  stat,
} from './storage.js'
import { projection } from './models.js'
import { packageFiles } from './packages.js'
import { ids } from './view.js'

const block = 4 * 1024 * 1024,
  maxTotal = 2 * 1024 ** 3,
  maxFiles = 30000
const hash = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const bytes = (v) => Number.isSafeInteger(v) && v >= 0 && v <= maxTotal
const projected = (p) => p === modelPath || p === catalogPath
const invalid = '备份清单有损坏或不兼容的内容。'
const tooBig = '备份已超出单次限制（最多 2 GB、3 万个文件）。'
export function room(dir, n) {
  const { bavail, bsize } = fs.statfsSync(dir)
  check(bavail * bsize > n + 16 * 1024 ** 2, '手机剩余存储空间不足。')
}
export function inspect(m) {
  check([1, 2].includes(m?.format) && Array.isArray(m.files) && Array.isArray(m.parts), invalid)
  check(m.files.length <= maxFiles && m.parts.length <= maxFiles, tooBig)
  const paths = new Set(),
    stats = {},
    sums = {}
  let total = 0
  check(m.format !== 1 || !m.parts.length, invalid)
  for (const f of m.files) {
    check(
      f &&
        ids.includes(f.group) &&
        kind(f.path) === f.group &&
        bytes(f.size) &&
        !paths.has(f.path) &&
        typeof f.exec === 'boolean',
      invalid,
    )
    check(m.format === 1 ? validId(f.sha) && f.size <= 100 * 1024 ** 2 : hash(f.hash), invalid)
    check(!projected(f.path) || f.size <= block, invalid)
    paths.add(f.path)
    total += f.size
    check(total <= maxTotal, tooBig)
    const row = (stats[f.group] ??= { count: 0, bytes: 0 })
    row.count++
    row.bytes += f.size
  }
  if (m.format === 2) {
    for (const part of m.parts) {
      check(
        part &&
          ids.includes(part.group) &&
          validId(part.sha) &&
          hash(part.hash) &&
          bytes(part.size) &&
          part.size > 0 &&
          part.size <= block,
        invalid,
      )
      sums[part.group] = (sums[part.group] || 0) + part.size
    }
    for (const group of ids) check((stats[group]?.bytes || 0) === (sums[group] || 0), invalid)
  }
  return stats
}
export async function inventory(api, v) {
  let m
  if (v.old) {
    const files = (await api.legacy(v.sha))
      .map((f) => ({ ...f, group: kind(f.path) }))
      .filter((f) => f.group)
    m = { format: 1, time: v.time, files, parts: [] }
  } else {
    m = await api.manifest(v.sha)
    check(m?.format === 2, invalid)
  }
  const stats = inspect(m)
  check(Object.keys(stats).length, '这个版本没有支持的备份内容。')
  return { m, stats }
}
function writeAll(fd, buf) {
  for (let at = 0; at < buf.length; ) {
    const n = fs.writeSync(fd, buf, at, buf.length - at)
    check(n > 0, '存储写入中断。')
    at += n
  }
}
// Keep one small block in memory. Parts never cross category boundaries.
export async function pack(root, dir, keys, signal, progress = () => {}, options = {}) {
  const { prior, reuse = [], scan } = options
  const current = keys.filter((k) => !reuse.includes(k))
  const files = scan
    ? scan.files.filter((f) => current.includes(f.group))
    : listFiles(root, current)
  if (current.includes('plugins')) {
    files.push(...(await packageFiles(root, dir, signal, scan?.sources)))
    // Restored bundles are deliberately inactive. Keep verified, not-yet-installed
    // copies in the next full snapshot instead of losing them after a reinstall.
    if (prior && scan) {
      const live = new Set(files.map((f) => f.path))
      for (const f of prior.files) {
        if (f.group !== 'plugins' || live.has(f.path) || f.path === catalogPath) continue
        const copy = destination(f.path),
          file = locate(root, copy)
        if (stat(file)?.size === f.size && fingerprint(file) === f.hash) files.push({ ...f, copy })
      }
    }
  }
  // Keep the previous order and append new attachments at the end. A new image
  // should not shift every existing 4 MiB block in the user's photo history.
  if (prior) {
    const rank = new Map(prior.files.map((f, i) => [f.path, i]))
    files.sort((a, b) => (rank.get(a.path) ?? maxFiles) - (rank.get(b.path) ?? maxFiles))
  }
  const total = files.reduce((a, f) => a + f.size, 0)
  check(files.length || reuse.length, '本机还没有可备份的数据。')
  check(total <= maxTotal && files.length <= maxFiles, tooBig)
  room(root, total)
  const m = { format: 2, time: new Date().toISOString(), files: [], parts: [] }
  const buffer = Buffer.allocUnsafe(block)
  let used = 0,
    done = 0
  function flush(group) {
    if (!used) return
    const buf = buffer.subarray(0, used),
      sha = blobId(buf)
    m.parts.push({ group, size: used, sha, hash: sha256(buf) })
    fs.writeFileSync(path.join(dir, sha), buf, { mode: 0o600 })
    used = 0
  }
  for (const group of ids) {
    if (reuse.includes(group)) {
      m.files.push(...prior.files.filter((f) => f.group === group))
      m.parts.push(...prior.parts.filter((p) => p.group === group))
      continue
    }
    for (const f of files.filter((e) => e.group === group)) {
      signal.throwIfAborted()
      const hash = createHash('sha256')
      const name = f.packed ? locate(dir, f.packed) : locate(root, f.copy ?? f.path)
      const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
      try {
        const before = fs.fstatSync(fd)
        check(before.isFile() && before.size <= maxTotal, '文件类型或大小已变化，请重试。')
        // Session files can grow after enumeration. Snapshot at open, then verify the whole read.
        f.size = before.size
        let data
        if (projected(f.path)) {
          check(f.size <= block, '模型或插件配置文件过大。')
          data = projection(f.path, fs.readFileSync(fd))
        }
        const size = data?.length ?? f.size
        for (let pos = 0; pos < size; ) {
          signal.throwIfAborted()
          const n = Math.min(block - used, size - pos)
          if (data) data.copy(buffer, used, pos, pos + n)
          else
            check(
              fs.readSync(fd, buffer, used, n, pos) === n,
              '读取不完整，请停下正在写入的任务后重试。',
            )
          hash.update(buffer.subarray(used, used + n))
          used += n
          pos += n
          if (used === block) {
            flush(group)
            await yieldTask()
          }
        }
        const after = fs.fstatSync(fd)
        check(
          after.size === before.size && after.mtimeMs === before.mtimeMs,
          '读取时文件变化，请在对话停止后备份。',
        )
        const digest = hash.digest('hex')
        check(!f.copy || digest === f.hash, '已恢复的插件包正在变化。')
        m.files.push({ path: f.path, group, size, exec: f.exec, hash: digest })
        if (group === 'sessions' && f.path.startsWith('sessions/') && size >= 256 * 1024)
          flush(group)
      } finally {
        fs.closeSync(fd)
      }
      progress(++done, files.length)
      if (done % 30 === 0) await yieldTask()
    }
    flush(group)
  }
  inspect(m)
  return m
}
function sameFiles(a, b) {
  if (a.length !== b.length) return false
  const seen = new Map(a.map((f) => [f.path, f]))
  return b.every((f) => {
    const old = seen.get(f.path)
    return (
      old &&
      old.hash === f.hash &&
      old.size === f.size &&
      old.exec === f.exec &&
      old.group === f.group
    )
  })
}
export async function backup(root, api, keys, step, options = {}) {
  const dir = newDir(root, privateRoot + '/out-')
  try {
    const head = await api.head()
    const prior = head ? await api.manifest(head) : null
    if (head) {
      check(prior?.format === 2, invalid)
      inspect(prior)
    }
    const reuse = prior && head === options.base ? options.reuse : []
    step(2, keys.includes('plugins') ? '整理本机数据与插件' : '整理本机文件')
    const m = await pack(
      root,
      dir,
      keys,
      api.signal,
      (n, total) => step(2, `整理文件  ${n} / ${total}`),
      { prior, reuse, scan: options.scan },
    )
    const info = { files: m.files.length, bytes: m.files.reduce((a, f) => a + f.size, 0) }
    api.signal.throwIfAborted()
    if (prior && sameFiles(prior.files, m.files)) {
      check((await api.head()) === head, '云端出现新版本，稍后会重新检查。')
      return { ...info, unchanged: true, version: { sha: head, time: prior.time, old: false } }
    }
    options.beforeUpload?.(head, prior, m)
    const known = new Map((prior?.parts || []).map((p) => [p.sha, p.hash]))
    const pending = [
      ...new Set(m.parts.filter((p) => known.get(p.sha) !== p.hash).map((p) => p.sha)),
    ]
    for (const [i, sha] of pending.entries()) {
      api.signal.throwIfAborted()
      options.assertActive?.()
      step(3, `上传分块  ${i + 1} / ${pending.length}`)
      const data = fs.readFileSync(path.join(dir, sha))
      check(blobId(data) === sha, invalid)
      await api.putBlob(data)
    }
    api.signal.throwIfAborted()
    options.assertActive?.()
    step(4, '发布版本并回读校验', false)
    return { ...info, version: await api.publish(head, m), uploaded: pending.length }
  } finally {
    rmTree(dir)
  }
}
// Staged files use opaque numeric names. No remote path is used for extraction.
export async function download(api, m, selected, dir, progress = () => {}) {
  const stats = inspect(m)
  const keys = ids.filter((k) => selected.includes(k) && stats[k])
  check(keys.length, '请先选择恢复内容。')
  room(
    dir,
    keys.reduce((a, k) => a + stats[k].bytes, 0),
  )
  const out = []
  const count = keys.reduce((a, k) => a + stats[k].count, 0)
  for (const key of keys) {
    const parts = m.parts.filter((p) => p.group === key)
    let i = 0,
      buf = Buffer.alloc(0),
      offset = 0
    // At most three in flight within the selected category. Settle failures even on cancellation.
    const pending = new Map()
    const fetchPart = (index) => {
      if (index >= parts.length || pending.has(index)) return
      const p = parts[index]
      const result = Promise.resolve()
        .then(() => api.blob(p.sha, p.size))
        .then(
          (data) => ({ data }),
          (error) => ({ error }),
        )
      pending.set(index, result)
    }
    for (const f of m.files.filter((f) => f.group === key)) {
      api.signal.throwIfAborted()
      progress(out.length + 1, count)
      const source = path.join(dir, String(out.length))
      if (m.format === 1) {
        const data = await api.blob(f.sha, Math.max(1, f.size))
        check(data.length === f.size && blobId(data) === f.sha, invalid)
        fs.writeFileSync(source, data, { mode: 0o600, flag: 'wx' })
      } else {
        const fd = fs.openSync(source, 'wx', 0o600),
          digest = createHash('sha256')
        try {
          for (let left = f.size; left > 0; ) {
            if (offset === buf.length) {
              api.signal.throwIfAborted()
              const p = parts[i]
              check(p, invalid)
              fetchPart(i)
              fetchPart(i + 1)
              fetchPart(i + 2)
              const answer = await pending.get(i)
              pending.delete(i++)
              if (answer.error) throw answer.error
              buf = answer.data
              offset = 0
              check(buf.length === p.size && sha256(buf) === p.hash, '云端分块校验失败。')
              progress(out.length + 1, count, i, parts.length)
            }
            const n = Math.min(left, buf.length - offset),
              part = buf.subarray(offset, offset + n)
            digest.update(part)
            writeAll(fd, part)
            offset += n
            left -= n
          }
          check(digest.digest('hex') === f.hash, '文件与云端清单不一致。')
        } finally {
          fs.closeSync(fd)
        }
      }
      if (projected(f.path)) fs.writeFileSync(source, projection(f.path, fs.readFileSync(source)))
      out.push({ path: f.path, exec: f.exec, source })
      if (out.length % 40 === 0) await yieldTask()
    }
  }
  return out
}
export function fingerprint(file) {
  const st = stat(file)
  if (!st) return null
  check(st.isFile() && !st.isSymbolicLink(), '本机存在同名目录或链接。')
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW),
    h = createHash('sha256')
  try {
    const b = Buffer.allocUnsafe(Math.min(st.size + 1, 256 * 1024))
    let n
    while ((n = fs.readSync(fd, b, 0, b.length, null))) h.update(b.subarray(0, n))
    return h.digest('hex')
  } finally {
    fs.closeSync(fd)
  }
}
