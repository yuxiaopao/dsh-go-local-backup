// Repack only registered third-party bundles already installed in this profile.
// No package scripts, network installs, dependency trees or arbitrary symlink targets.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import { check, Notice } from './github.js'
import {
  catalogPath,
  json,
  kind,
  legal,
  locate,
  stat,
  packagePrefix,
  packagesDir,
  packageName,
} from './storage.js'

const archiveLimit = 32 * 1024 ** 2,
  unpackLimit = 120 * 1024 ** 2
const pkgName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i
function publishedFiles(dir, def) {
  const globs = def.files
    .filter((g) => typeof g === 'string' && g.length < 256)
    .map((g) => g.replace(/^\.\//, '').replace(/\/$/, ''))
  const include = globs.filter((g) => g && !g.startsWith('!')),
    exclude = globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1))
  const main = typeof def.main === 'string' ? def.main.replace(/^\.\//, '') : ''
  const result = []
  let size = 0,
    visited = 0
  function walk(rel, includeAll = false) {
    for (const d of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      check(++visited <= 30000, '单个插件文件过多，请检查插件。')
      const f = rel ? rel + '/' + d.name : d.name
      if (
        d.name.startsWith('.') ||
        kind('plugins/pack/' + f) !== 'plugins' ||
        exclude.some((g) => path.matchesGlob(f, g))
      )
        continue
      const keep = includeAll || include.some((g) => path.matchesGlob(f, g))
      if (d.isDirectory()) {
        walk(f, keep)
        continue
      }
      if (
        !d.isFile() ||
        (!keep &&
          !/^((readme|licen[sc]e)(\.[a-z]+)?|package\.json)$/i.test(f) &&
          f !== main &&
          f !== def.dsh.bundle.patch.replace(/^\.\//, ''))
      )
        continue
      const s = stat(locate(dir, f))
      check(s?.isFile(), '插件正在更新，请稍后再试。')
      size += s.size
      check(size <= unpackLimit && result.length < 10000, '插件超出本地导入限制，请检查插件。')
      result.push(f)
    }
  }
  walk('')
  return result.sort()
}
async function archive(dir, files, output, signal) {
  const args = [
    '--create',
    '--file=-',
    '--format=posix',
    '--pax-option=delete=atime,delete=ctime,exthdr.name=%d/PaxHeaders/%f',
    '--hard-dereference',
    '--no-recursion',
    '--mtime=@0',
    '--owner=0',
    '--group=0',
    '--numeric-owner',
    '--transform=s,^,package/,',
    '--null',
    '--verbatim-files-from',
    '--files-from=-',
  ]
  const child = spawn('/usr/bin/tar', args, {
    cwd: dir,
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    signal,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const done = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) =>
      code === 0 ? resolve() : reject(new Notice('打包插件失败，请停下插件更新后重试。')),
    )
  })
  child.stdin.on('error', () => {})
  child.stdin.end(files.join('\0') + '\0')
  try {
    await Promise.all([
      done,
      pipeline(
        child.stdout,
        createGzip({ level: 6 }),
        fs.createWriteStream(output, { flags: 'wx', mode: 0o600 }),
        { signal },
      ),
    ])
  } finally {
    if (child.exitCode === null) child.kill()
  }
}
// The scanner and archiver must consider exactly the same registered bundle sources.
export function packageSources(root, signal) {
  const catalog = json(root, catalogPath),
    out = []
  const bundles = catalog?.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) return out
  const store = locate(root, 'profiles/web/node_modules')
  if (!stat(store)?.isDirectory()) return out
  const base = fs.realpathSync(store)
  for (const name of [...new Set(bundles)].sort()) {
    signal.throwIfAborted()
    if (
      typeof name !== 'string' ||
      name.length > 160 ||
      !pkgName.test(name) ||
      name === 'local-backup' ||
      name.startsWith('@deepseek-ai/') ||
      !Object.hasOwn(catalog.dependencies || {}, name)
    )
      continue
    const entry = path.join(store, name)
    if (!fs.existsSync(entry)) continue
    const installed = fs.realpathSync(entry)
    if (
      !installed.startsWith(base + '/') ||
      !installed.endsWith('/node_modules/' + name) ||
      !stat(installed)?.isDirectory()
    )
      continue
    const def = json(installed, 'package.json')
    if (
      def?.name !== name ||
      !Array.isArray(def.files) ||
      !def.files.length ||
      def.files.length > 512 ||
      typeof def.dsh?.bundle?.patch !== 'string' ||
      typeof def.version !== 'string' ||
      !/^\d[\w.+-]{0,60}$/.test(def.version)
    )
      continue
    const filename = name.replace('/', '--') + '-' + def.version + '.tgz'
    if (!packageName(filename)) continue
    const files = publishedFiles(installed, def)
    if (
      !files.includes('package.json') ||
      !files.includes(def.dsh.bundle.patch.replace(/^\.\//, ''))
    )
      continue
    out.push({ installed, files, filename })
  }
  return out
}
export async function packageFiles(root, dir, signal, sources = packageSources(root, signal)) {
  const out = []
  for (const { installed, files, filename } of sources) {
    signal.throwIfAborted()
    const packed = 'package-' + out.length + '.tgz',
      file = locate(dir, packed)
    await archive(installed, files, file, signal)
    const size = stat(file).size
    check(size <= archiveLimit, '插件压缩包超过 32 MB，请检查插件。')
    out.push({ packed, file, path: packagePrefix + filename, group: 'plugins', size, exec: false })
  }
  return out
}
export function restored(root) {
  const dir = locate(root, packagesDir)
  if (!stat(dir)?.isDirectory()) return []
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((f) => f.isFile() && packageName(f.name))
    .map((f) => f.name)
    .sort()
}
// Separate user gesture for copying one already-restored archive to shared Android storage.
export function exportOne(root, name, shared = '/sdcard') {
  check(packageName(name) && legal(name), '安装包名称无效。')
  const file = locate(root, packagesDir + '/' + name),
    s = stat(file)
  check(s?.isFile() && s.size > 0 && s.size <= archiveLimit, '未找到对应安装包，或超过 32 MB。')
  check(
    stat(shared)?.isDirectory() || fs.statSync(shared, { throwIfNoEntry: false })?.isDirectory(),
    '请先允许手机存储访问。',
  )
  const target = locate(shared, 'Download/DSH-Go/' + name, true)
  check(!stat(target), '下载目录已有同名文件，请先核对原文件。')
  fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL)
}
