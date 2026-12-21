// Only verified V2 parts of the active owner/repository are eligible. Temporary
// download state lives under backup-secrets, never in the exported plugin tree.
import fs from 'node:fs'
import path from 'node:path'
import { blobId, sha256, validId } from './github.js'
import { privateRoot, locate, stat, atomic, rmTree } from './storage.js'

const cache = privateRoot + '/partial-v2'
const day = 24 * 60 * 60 * 1000,
  limit = 256 * 1024 ** 2
const key = /^[0-9]+-[0-9]+-[0-9a-f]{40}$/
export function cleanPartial(root, all = false) {
  const dir = locate(root, cache),
    s = stat(dir)
  if (!s?.isDirectory()) return
  if (all) {
    rmTree(dir)
    return
  }
  const deadline = Date.now() - day
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!item.isFile() || (!key.test(item.name) && !item.name.startsWith('.backup-'))) continue
    const name = path.join(dir, item.name)
    if ((stat(name)?.mtimeMs ?? 0) < deadline) fs.rmSync(name, { force: true })
  }
}
export function resumable(root, api, m, keys) {
  const none = {
    source: api,
    finish() {},
    get saved() {
      return false
    },
  }
  if (m.format !== 2 || !Number.isSafeInteger(api.account?.id) || !Number.isSafeInteger(api.repoId))
    return none
  const prefix = `${api.account.id}-${api.repoId}-`
  const byId = new Map(
    m.parts.filter((p) => keys.includes(p.group) && validId(p.sha)).map((p) => [p.sha, p]),
  )
  const remaining = new Set()
  let used = 0,
    closed = false
  const required = m.files.filter((f) => keys.includes(f.group)).reduce((sum, f) => sum + f.size, 0)
  try {
    cleanPartial(root)
    const dir = locate(root, cache)
    if (stat(dir)?.isDirectory())
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!item.isFile() || !key.test(item.name)) continue
        const file = path.join(dir, item.name),
          id = item.name.slice(prefix.length),
          part = byId.get(id)
        if (
          !item.name.startsWith(prefix) ||
          !part ||
          used + part.size > limit ||
          stat(file)?.size !== part.size
        ) {
          fs.rmSync(file, { force: true })
          continue
        }
        remaining.add(id)
        used += part.size
      }
  } catch {
    return none
  } // Optional cache: a read failure must not block normal recovery.
  const valid = (p, b) => b?.length === p.size && blobId(b) === p.sha && sha256(b) === p.hash
  const source = {
    signal: api.signal,
    async blob(id, max) {
      const part = byId.get(id)
      if (!part || part.size !== max) return api.blob(id, max)
      const rel = cache + '/' + prefix + id
      if (remaining.has(id)) {
        try {
          const file = locate(root, rel),
            st = stat(file)
          if (st?.isFile() && st.size === part.size) {
            const bytes = fs.readFileSync(file, {
              flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
            })
            if (valid(part, bytes)) return bytes
          }
          fs.rmSync(file, { force: true })
        } catch {}
        remaining.delete(id)
        used -= part.size
      }
      const bytes = await api.blob(id, max)
      if (
        !closed &&
        !api.signal.aborted &&
        !remaining.has(id) &&
        used + part.size <= limit &&
        valid(part, bytes)
      ) {
        try {
          const { bavail, bsize } = fs.statfsSync(root)
          if (bavail * bsize > required + limit + 64 * 1024 ** 2) {
            atomic(root, rel, bytes)
            used += part.size
            remaining.add(id)
          }
        } catch {}
      }
      return bytes
    },
  }
  return {
    source,
    get saved() {
      return remaining.size > 0
    },
    finish(ok) {
      closed = true
      if (ok)
        try {
          cleanPartial(root, true)
          remaining.clear()
        } catch {}
    },
  }
}
