import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { check, Notice } from './github.js'

export const privateRoot = 'dsh-go/backup-secrets'
export const rollbackRoot = 'dsh-go/restore-snapshots'
export const modelPath = 'profiles/web/cordis.patch.yml'
export const catalogPath = 'profiles/web/package.json'
export const packagePrefix = 'bundle-archives/'
export const packagesDir = 'dsh-go/restored-plugins/bundle-archives'
export const packageName = (name) =>
  typeof name === 'string' && /^@?[a-z0-9][a-z0-9_.+-]{1,227}\.tgz$/i.test(name)
export const roots = {
  sessions: ['sessions', 'storages/session_projcache'],
  files: ['attachments/v1/files', 'attachments/v1/objects', 'attachments/v1/file-objects'],
  models: [modelPath],
  plugins: ['plugins', 'dsh-go/plugins', catalogPath],
  records: [
    'AGENTS.md',
    'dsh-go/ui.json',
    'storages/workspace.json',
    'storages/dsh-rewind-plugin',
    '.agent-presets',
  ],
}
const denied =
  /^(?:\.git|\.svn|node_modules|\.pnpm|\.cache|\.ssh|\.aws|\.config|\.env(?:\..*)?|\.npmrc|\.netrc|\.gitconfig|backup-secrets|backup-repo|restore-snapshots|credentials?|secrets?|tokens?|auth|hosts|id_rsa|id_ed25519)(?:\.(?:ya?ml|json|txt|bak))?$|\.(?:lock|log|tmp|bak|key|pem|p12|pfx|keystore)$/i
export function legal(rel) {
  return (
    typeof rel === 'string' &&
    rel.length > 0 &&
    rel.length <= 2048 &&
    !/[\\:\x00-\x1f\x7f]/.test(rel) &&
    rel.split('/').every((v) => v && v !== '.' && v !== '..' && Buffer.byteLength(v) <= 255)
  )
}
export function kind(rel) {
  if (
    !legal(rel) ||
    rel
      .split('/')
      .some(
        (v) =>
          denied.test(v) ||
          denied.test(v.replace(/^\./, '')) ||
          /^\.backup-|^\.git(?:modules|credentials)$|^(?:config|settings)\.local\./i.test(v),
      )
  )
    return null
  if (rel.startsWith(packagePrefix))
    return packageName(rel.slice(packagePrefix.length)) ? 'plugins' : null
  if (/^(?:dsh-go\/)?plugins\/local-backup(?:\/|$)/i.test(rel)) return null
  for (const [group, paths] of Object.entries(roots)) {
    if (
      paths.some(
        (root) => root === rel || (!/\.(?:json|yml|md)$/.test(root) && rel.startsWith(root + '/')),
      )
    )
      return group
  }
  return null
}
// The registry is informational. Never install code or replace the live package manager's files.
export function destination(rel) {
  const k = kind(rel)
  check(k, '检测到未允许的备份路径。')
  if (k === 'plugins')
    return 'dsh-go/restored-plugins/' + (rel === catalogPath ? 'installed.json' : rel)
  return rel
}
export function validTarget(rel) {
  if (!legal(rel)) return false
  const pre = 'dsh-go/restored-plugins/'
  if (rel.startsWith(pre))
    return rel === pre + 'installed.json' || kind(rel.slice(pre.length)) === 'plugins'
  return Boolean(kind(rel)) && kind(rel) !== 'plugins' && destination(rel) === rel
}
export function stat(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false })
}
// Resolve each ancestor, including the final entry. Do not follow an existing symlink on either side.
export function locate(root, rel, parents = false) {
  check(legal(rel), '文件路径不合法。')
  const segments = rel.split('/')
  let name = root
  for (let i = 0; i < segments.length; i++) {
    name = path.join(name, segments[i])
    const t = stat(name)
    check(!t?.isSymbolicLink(), '遇到符号链接，已停止操作。')
    if (i === segments.length - 1) break
    if (t) check(t.isDirectory(), '文件夹与同名文件冲突。')
    else if (parents) fs.mkdirSync(name, { mode: 0o700 })
  }
  return name
}
export function newDir(root, prefix) {
  const dir = locate(root, prefix, true)
  return fs.mkdtempSync(dir)
}
export function atomic(root, rel, bytes, mode = 0o600) {
  const name = locate(root, rel, true),
    temp = path.join(path.dirname(name), '.backup-' + randomUUID())
  try {
    if (typeof bytes === 'string') fs.copyFileSync(bytes, temp, fs.constants.COPYFILE_EXCL)
    else fs.writeFileSync(temp, bytes, { mode, flag: 'wx' })
    fs.chmodSync(temp, mode)
    fs.renameSync(temp, name)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}
export function json(root, rel) {
  const f = locate(root, rel),
    st = stat(f)
  if (!st) return null
  check(st.isFile() && st.size <= 12 * 1024 * 1024, '本机配置超出限制。')
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'))
  } catch {
    throw new Notice('本机备份配置损坏，请检查后再试。')
  }
}
export const putJson = (root, rel, obj) => atomic(root, rel, Buffer.from(JSON.stringify(obj)))
export const rmTree = (dir) => fs.rmSync(dir, { recursive: true, force: true })
export function listFiles(root, selected) {
  const out = []
  function walk(rel, group) {
    if (kind(rel) !== group) return
    const file = locate(root, rel),
      s = stat(file)
    if (!s) return
    if (s.isDirectory()) {
      for (const item of fs
        .readdirSync(file, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (item.isDirectory() || item.isFile()) walk(`${rel}/${item.name}`, group)
      }
    } else if (s.isFile())
      out.push({ file, path: rel, group, exec: !!(s.mode & 0o100), size: s.size, info: s })
  }
  for (const key of selected) for (const root of roots[key]) walk(root, key)
  return out
}
