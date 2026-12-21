// DSH's v2 workspace registry is already initialized on most new phones. Merely
// copying the logs there would leave the sessions out of the workspace list.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createZstdDecompress } from 'node:zlib'
import { check, Notice } from './github.js'
import { locate, stat } from './storage.js'

export const workspacePath = 'storages/workspace.json'
const invalid = '工作区索引版本不符或正在修改，请暂停其他任务后重试。'
const key = (s) =>
  typeof s === 'string' &&
  s.length > 0 &&
  s.length <= 512 &&
  !/[\x00-\x1f]/.test(s) &&
  !['__proto__', 'prototype', 'constructor'].includes(s)
const absolute = (s) =>
  typeof s === 'string' && s.length <= 4096 && path.posix.isAbsolute(s) && !/[\x00-\x1f]/.test(s)
const record = (x) => x && typeof x === 'object' && !Array.isArray(x)
const idList = (a) => Array.isArray(a) && a.every(key) && new Set(a).size === a.length
const cap = 8 * 1024 * 1024
function readRegistry(bytes) {
  if (!bytes) return null
  check(bytes.length <= cap, invalid)
  let doc
  try {
    doc = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new Notice(invalid)
  }
  const g = doc?.global,
    rows = doc?.tables?.workspaces
  check(
    doc?.unit?.name === 'workspace' &&
      doc.unit.version === 2 &&
      record(rows) &&
      typeof g?.initialized === 'boolean' &&
      !g.pendingMutation,
    invalid,
  )
  check(
    idList(g.workspaceIds) &&
      Object.keys(rows).length === g.workspaceIds.length &&
      idList(g.archivedSessionIds ?? []) &&
      idList(g.pinnedSessionIds ?? []),
    invalid,
  )
  check(g.defaultWorkspaceId === undefined || key(g.defaultWorkspaceId), invalid)
  const paths = new Set(),
    used = new Set()
  for (const id of g.workspaceIds) {
    const row = rows[id]
    check(
      Object.hasOwn(rows, id) &&
        record(row) &&
        absolute(row.path) &&
        !paths.has(row.path) &&
        typeof row.title === 'string' &&
        typeof row.createdAt === 'string' &&
        typeof row.updatedAt === 'string' &&
        idList(row.sessionIds),
      invalid,
    )
    paths.add(row.path)
    for (const sid of row.sessionIds) {
      check(!used.has(sid), invalid)
      used.add(sid)
    }
  }
  return doc
}
// Only read the first physical line. The workspace path is metadata, not a path
// to create or extract into. Unknown historical headers remain ordinary logs.
async function header(file, zstd) {
  const stream = fs.createReadStream(file, {
    highWaterMark: 8192,
    flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  })
  const reader = zstd ? stream.pipe(createZstdDecompress({ chunkSize: 8192 })) : stream
  if (zstd) stream.on('error', (e) => reader.destroy(e))
  try {
    let line = Buffer.alloc(0)
    for await (const chunk of reader) {
      const end = chunk.indexOf(10)
      line = Buffer.concat([line, end < 0 ? chunk : chunk.subarray(0, end)])
      if (line.length > 128 * 1024) return null
      if (end >= 0) break
    }
    const h = JSON.parse(line.toString('utf8'))
    return h?.type === 'session' && key(h.id) && absolute(h.cwd) ? { id: h.id, cwd: h.cwd } : null
  } catch {
    return null
  } finally {
    reader.destroy()
    stream.destroy()
  }
}
export async function workspaceInputs(root, dir, data, replace, signal) {
  const headers = [],
    seen = new Set()
  for (const f of data) {
    if (!/^sessions\/[^/]+\/[^/]+\/session(?:\.v[1-9]\d*)?\.jsonl(?:\.zstd)?$/.test(f.path))
      continue
    signal.throwIfAborted()
    const target = locate(root, f.path)
    const h = await header(
      !replace && stat(target)?.isFile() ? target : f.source,
      f.path.endsWith('.zstd'),
    )
    if (!h || seen.has(h.id)) continue
    const encoded = h.id.replace(
      /[^A-Za-z0-9._-]/g,
      (c) => '~' + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'),
    )
    if (encoded !== f.path.split('/')[2]) continue
    seen.add(h.id)
    headers.push(h)
  }
  // Process the registry last, with the same preview ticket, fingerprint checks
  // and undo journal as the files it lists. No extra cloud category is fetched.
  const i = data.findIndex((f) => f.path === workspacePath)
  if (i >= 0) data.push(...data.splice(i, 1))
  else if (headers.length)
    data.push({
      path: workspacePath,
      source: path.join(dir, 'workspace'),
      synthetic: true,
      exec: false,
    })
  return headers
}
export function mergeWorkspace(existing, incoming, headers) {
  const local = readRegistry(existing),
    remote = readRegistry(incoming)
  const doc = local ??
    remote ?? {
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: { workspaces: {} },
    }
  const g = doc.global,
    rows = doc.tables.workspaces,
    byPath = new Map(),
    owned = new Set(),
    added = new Set()
  let dirty = false
  for (const id of g.workspaceIds) {
    const r = rows[id]
    byPath.set(r.path, r)
    for (const sid of r.sessionIds) owned.add(sid)
  }
  function append(id, row) {
    let current = byPath.get(row.path)
    if (!current) {
      if (!id || Object.hasOwn(rows, id) || id === g.defaultWorkspaceId) id = randomUUID()
      current = {
        path: row.path,
        title: row.title,
        sessionIds: [],
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }
      rows[id] = current
      g.workspaceIds.push(id)
      byPath.set(row.path, current)
      dirty = true
    }
    for (const sid of row.sessionIds) {
      if (owned.has(sid)) continue
      current.sessionIds.push(sid)
      owned.add(sid)
      added.add(sid)
      dirty = true
    }
  }
  if (local && remote) {
    for (const id of remote.global.workspaceIds) append(id, remote.tables.workspaces[id])
    const flags = new Set([...(g.archivedSessionIds || []), ...(g.pinnedSessionIds || [])])
    for (const name of ['archivedSessionIds', 'pinnedSessionIds'])
      for (const sid of remote.global[name] || []) {
        if (!added.has(sid) || flags.has(sid)) continue
        ;(g[name] ??= []).push(sid)
        flags.add(sid)
      }
  }
  const time = new Date().toISOString()
  for (const h of headers)
    if (!owned.has(h.id))
      append(null, {
        path: h.cwd,
        title: path.posix.basename(h.cwd) || '/',
        sessionIds: [h.id],
        createdAt: time,
        updatedAt: time,
      })
  if (!dirty) return existing ?? incoming
  const result = Buffer.from(JSON.stringify(doc))
  readRegistry(result)
  return result
}
