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
const tooBig = '备份超出限制，请缩小范围（最多 2 GB、3 万个文件）。'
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
export async function pack(root, dir, keys, signal, progress = () => {}) {
  const files = listFiles(root, keys)
  if (keys.includes('plugins')) files.push(...(await packageFiles(root, dir, signal)))
  const total = files.reduce((a, f) => a + f.size, 0)
  check(files.length, '选择的类别还没有数据。')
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
    for (const f of files.filter((e) => e.group === group)) {
      signal.throwIfAborted()
      const hash = createHash('sha256')
      const name = f.packed ? locate(dir, f.packed) : locate(root, f.path)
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
        m.files.push({ path: f.path, group, size, exec: f.exec, hash: hash.digest('hex') })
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
export async function backup(root, api, keys, step) {
  const dir = newDir(root, privateRoot + '/out-')
  try {
    const head = await api.head()
    const prior = head ? await api.manifest(head) : null
    if (head) {
      check(prior?.format === 2, invalid)
      inspect(prior)
    }
    step(2, keys.includes('plugins') ? '整理已安装的插件' : '整理本机文件')
    const m = await pack(root, dir, keys, api.signal, (n, total) =>
      step(2, `整理文件  ${n} / ${total}`),
    )
    const known = new Map((prior?.parts || []).map((p) => [p.sha, p.hash]))
    const pending = [
      ...new Set(m.parts.filter((p) => known.get(p.sha) !== p.hash).map((p) => p.sha)),
    ]
    for (const [i, sha] of pending.entries()) {
      step(3, `上传分块  ${i + 1} / ${pending.length}`)
      const data = fs.readFileSync(path.join(dir, sha))
      check(blobId(data) === sha, invalid)
      await api.putBlob(data)
    }
    step(4, '发布版本并回读校验', false)
    return {
      version: await api.publish(head, m),
      files: m.files.length,
      bytes: m.files.reduce((a, f) => a + f.size, 0),
    }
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
