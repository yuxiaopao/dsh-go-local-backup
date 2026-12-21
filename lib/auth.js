import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Notice, check, sha256 } from './github.js'
import { json, putJson, privateRoot, newDir, locate, rmTree, stat, atomic } from './storage.js'
import { ids } from './view.js'
import { downloadCli } from './cli-download.js'

const exec = promisify(execFile)
const file = privateRoot + '/config.json'
export function load(root) {
  const saved = json(root, file)
  if (!saved) return null
  const match = /^([a-z0-9-]{1,39})\/dsh-backup$/i.exec(saved.repo)
  check(
    match && typeof saved.token === 'string' && saved.token.trim(),
    '本机登录信息损坏，请重新登录。',
  )
  const keys = ids.filter((k) => Array.isArray(saved.scope) && saved.scope.includes(k))
  return { ...saved, account: match[1], scope: keys.length ? keys : [...ids] }
}
export function save(root, cfg) {
  const { token, repo, userId, repoId, scope, lastBackup } = cfg
  putJson(root, file, { token, repo, userId, repoId, scope, lastBackup })
}
export function logout(root) {
  fs.rmSync(locate(root, file), { force: true })
}

// Try the system CLI first. On minimal Android Ubuntu images extract only the verified binary.
const release = '2.108.0'
const releases = {
  arm64: ['arm64', 'dc79baf37de1cd59e48ea51176ab2e2f86822da14fc1f7aec7a9c5f6792843ac', 13929354],
  x64: ['amd64', '76a64c047e63e296c7dc193ec56918dd852b6da8f1dbeeab5e60eb1faed01b7f', 15327042],
}
async function cli(root, dir, env, signal, step) {
  if (stat('/usr/bin/gh')?.isFile()) return '/usr/bin/gh'
  check(
    process.platform === 'linux' && releases[process.arch],
    '请在引擎主机安装官方 GitHub CLI 后登录。',
  )
  const [arch, digest, size] = releases[process.arch]
  const cache = `${privateRoot}/gh-${release}-${arch}.deb`
  const local = locate(root, cache)
  if (stat(local)?.size !== size || sha256(fs.readFileSync(local)) !== digest) {
    const url = `https://github.com/cli/cli/releases/download/v${release}/gh_${release}_linux_${arch}.deb`
    const data = await downloadCli(url, size, digest, signal, step)
    atomic(root, cache, data)
  }
  step(1, '校验并准备登录组件')
  check(sha256(fs.readFileSync(local)) === digest, '登录组件校验失败。')
  await exec('/usr/bin/dpkg-deb', ['-x', local, dir], { env, signal, timeout: 30000 })
  return path.join(dir, 'usr/bin/gh')
}
export async function login(root, abort, step) {
  const dir = newDir(root, privateRoot + '/auth-')
  const signal = AbortSignal.any([abort, AbortSignal.timeout(17 * 60 * 1000)])
  const env = {
    HOME: dir,
    GH_CONFIG_DIR: dir,
    PATH: '/usr/bin:/bin',
    GH_BROWSER: '/bin/true',
    GH_NO_UPDATE_NOTIFIER: '1',
    LANG: 'C',
    NO_COLOR: '1',
  }
  try {
    const bin = await cli(root, dir, env, signal, step)
    step(1, '正在申请 GitHub 设备码')
    await new Promise((resolve, reject) => {
      const child = spawn(
        bin,
        [
          'auth',
          'login',
          '--hostname',
          'github.com',
          '--git-protocol',
          'https',
          '--web',
          '--insecure-storage',
        ],
        { env, signal, stdio: ['pipe', 'pipe', 'pipe'] },
      )
      let output = '',
        shown = false
      const consume = (chunk) => {
        if (shown) return
        output = (output + chunk.toString()).slice(-1500)
        const code = /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/.exec(output)?.[0]
        if (code) {
          shown = true
          step(2, '等待你在浏览器确认', true, code)
          output = ''
        }
      }
      child.stdout.on('data', consume)
      child.stderr.on('data', consume)
      child.stdin.on('error', () => {})
      child.stdin.end('Y\n\n')
      child.once('error', reject)
      child.once('close', (code) =>
        code === 0 && shown
          ? resolve()
          : reject(new Notice('GitHub 授权未完成或已过期，请重新登录。')),
      )
    })
    step(3, '核对账号与私密仓库')
    const r = await exec(bin, ['auth', 'token', '--hostname', 'github.com'], {
      env,
      signal,
      timeout: 10000,
      maxBuffer: 4096,
    })
    const token = r.stdout.trim()
    check(token && token.length < 1024, '登录结果无效，请重试。')
    return token
  } catch (e) {
    abort.throwIfAborted()
    if (e instanceof Notice) throw e
    throw new Notice('登录组件启动失败，请检查网络或安装官方 gh 后重试。')
  } finally {
    rmTree(dir)
  }
}
