import { createHash } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'

export class Notice extends Error {}
export function check(ok, message) {
  if (!ok) throw new Notice(message)
}
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
export const blobId = (bytes) =>
  createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
export const validId = (v) => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v)
const branch = 'dsh-go-snapshots'
const prefix = 'dsh-go-v2'
const now = () => new Date().toISOString()
const api = 'https://api.github.com'
const msg = {
  401: '登录已失效，请退出后重新登录。',
  403: 'GitHub 权限不足或请求过多，请检查授权或稍后重试。',
  404: '找不到对应的仓库或版本，请刷新云端列表。',
  409: '云端已有变化，请刷新版本。',
  422: 'GitHub 未接受更新，请刷新后重试。',
}

async function bytesOf(response, limit) {
  const parts = []
  let n = 0
  for await (const part of response.body) {
    n += part.length
    check(n <= limit, '云端文件超过本版大小限制。')
    parts.push(part)
  }
  return Buffer.concat(parts, n)
}
export class GitHub {
  constructor(token, signal, transport = fetch) {
    this.signal = signal
    this.transport = transport
    this.headers = {
      Authorization: `Bearer ${token}`,
      'User-Agent': 'dsh-go-local-backup',
      'X-GitHub-Api-Version': '2022-11-28',
    }
  }
  async req(path, { method = 'GET', data, missing = false, empty = false, raw = 0 } = {}) {
    // Blob uploads are content-addressed; retrying a network failure cannot create a second version.
    const attempts =
      method === 'GET' || (method === 'POST' && path === this.path + '/git/blobs') ? 3 : 1
    for (let n = 0; n < attempts; n++) {
      this.signal.throwIfAborted()
      const deadline = AbortSignal.timeout(raw || data?.content ? 180000 : 30000)
      try {
        const r = await this.transport(api + path, {
          method,
          redirect: 'error',
          signal: AbortSignal.any([this.signal, deadline]),
          headers: {
            ...this.headers,
            Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
            'Content-Type': 'application/json',
          },
          body: data ? JSON.stringify(data) : undefined,
        })
        if (!r.ok) {
          await r.body?.cancel()
          if ((missing && r.status === 404) || (empty && r.status === 409)) return null
          if (r.status >= 500 && n + 1 < attempts) throw new Error('retry')
          throw new Notice(msg[r.status] || `GitHub 请求失败（${r.status}），请稍后重试。`)
        }
        const bytes = await bytesOf(r, raw || 24 * 1024 * 1024)
        return raw ? bytes : JSON.parse(bytes.toString('utf8'))
      } catch (e) {
        this.signal.throwIfAborted()
        if (e instanceof Notice) throw e
        if (n + 1 === attempts) throw new Notice('连接 GitHub 中断，请刷新云端版本后重试。')
        await pause(650 * (n + 1), null, { signal: this.signal })
      }
    }
  }
  async user() {
    const u = await this.req('/user')
    check(
      /^[a-z0-9][a-z0-9-]{0,38}$/i.test(u.login) && Number.isSafeInteger(u.id),
      'GitHub 账号信息不完整。',
    )
    return { login: u.login, id: u.id }
  }
  async connect(cfg, create = false) {
    const user = await this.user()
    check(
      (!cfg.userId || cfg.userId === user.id) &&
        (!cfg.repo || cfg.repo.toLowerCase() === `${user.login}/dsh-backup`.toLowerCase()),
      '登录人与原备份账号不一致，请重新登录。',
    )
    this.account = user
    this.path = `/repos/${user.login}/dsh-backup`
    let r = await this.req(this.path, { missing: true })
    check(r || !cfg.repoId, '原私密仓库不可见，请核对 GitHub 授权和仓库名称。')
    if (!r && create) {
      await this.req('/user/repos', {
        method: 'POST',
        data: {
          name: 'dsh-backup',
          private: true,
          auto_init: true,
          description: 'DSH Go · 个人备份',
        },
      })
      r = await this.req(this.path)
    }
    if (!r) return false
    this.verify(r)
    this.repoId = r.id
    this.default = r.default_branch
    check(!cfg.repoId || cfg.repoId === r.id, '同名仓库已更换，请先检查 GitHub 仓库。')
    // GitHub disallows creating Git objects in an empty, manually created repo.
    // Initialize only on a backup tap, never during login or a read-only refresh.
    if (create && r.size === 0) {
      const refs = await this.get('/branches?per_page=1', { empty: true })
      if (!refs?.length) {
        await this.guard()
        await this.get('/contents/README.md', {
          method: 'PUT',
          data: {
            message: 'Initialize private DSH Go backup',
            content: Buffer.from('# DSH Go\n\nPrivate snapshots: `dsh-go-snapshots`\n').toString(
              'base64',
            ),
          },
        })
      }
    }
    return true
  }
  verify(r) {
    check(
      r.private === true &&
        r.visibility === 'private' &&
        !r.fork &&
        r.owner?.id === this.account.id &&
        r.full_name?.toLowerCase() === `${this.account.login}/dsh-backup`.toLowerCase() &&
        Number.isSafeInteger(r.id) &&
        (!this.repoId || r.id === this.repoId),
      '已停止：目标必须是你自己的非复刻私密仓库 dsh-backup。',
    )
  }
  async guard() {
    this.verify(await this.req(this.path))
  }
  get(t, opt) {
    return this.req(this.path + t, opt)
  }
  async head() {
    const ref = await this.get('/git/ref/heads/' + branch, { missing: true, empty: true })
    if (!ref) return null
    check(validId(ref.object?.sha), '云端分支状态异常。')
    return ref.object.sha
  }
  async history() {
    const bySha = new Map()
    const read = async (sha, old) => {
      if (!sha) return
      const route = `/commits?per_page=${old ? 5 : 10}&sha=${encodeURIComponent(sha)}&path=${old ? 'backup' : prefix + '/manifest.json'}`
      const rows = await this.get(route, { empty: true })
      for (const v of rows || [])
        if (validId(v.sha)) bySha.set(v.sha, { sha: v.sha, time: v.commit.committer.date, old })
    }
    const head = await this.head()
    await read(head, false)
    if (this.default !== branch) await read(this.default, true)
    return [...bySha.values()].sort((a, b) => Date.parse(b.time) - Date.parse(a.time))
  }
  async blob(sha, max) {
    check(validId(sha), '备份文件编号无效。')
    const buf = await this.get('/git/blobs/' + sha, { raw: max })
    check(blobId(buf) === sha, '文件校验失败，没有写入本机。')
    return buf
  }
  async legacy(sha) {
    check(validId(sha), '版本无效。')
    const tree = await this.get(`/git/trees/${sha}?recursive=1`)
    check(!tree.truncated && Array.isArray(tree.tree), '旧版目录不完整，已停止恢复。')
    return tree.tree
      .filter(
        (v) =>
          v.type === 'blob' &&
          ['100644', '100755'].includes(v.mode) &&
          v.path.startsWith('backup/'),
      )
      .map((v) => ({ path: v.path.slice(7), sha: v.sha, size: v.size, exec: v.mode === '100755' }))
  }
  async manifest(sha) {
    check(validId(sha), '版本无效。')
    const buf = await this.get(`/contents/${prefix}/manifest.json?ref=${sha}`, {
      raw: 6 * 1024 * 1024,
    })
    try {
      return JSON.parse(buf.toString('utf8'))
    } catch {
      throw new Notice('备份清单损坏。')
    }
  }
  async putBlob(bytes) {
    await this.guard()
    const r = await this.get('/git/blobs', {
      method: 'POST',
      data: { encoding: 'base64', content: bytes.toString('base64') },
    })
    check(r.sha === blobId(bytes), 'GitHub 上传校验失败。')
    return r.sha
  }
  // Only advance a dedicated ref, never force, never write the previous main/backup tree.
  async publish(parent, manifest) {
    check(!parent || validId(parent), '版本无效。')
    await this.guard()
    check((await this.head()) === parent, '另一台设备已完成备份，请重试。')
    const bytes = Buffer.from(JSON.stringify(manifest))
    check(bytes.length <= 6 * 1024 * 1024, '文件清单过大，请减少备份范围。')
    const index = await this.putBlob(bytes)
    const tree = [{ path: prefix + '/manifest.json', mode: '100644', type: 'blob', sha: index }]
    const blobIds = new Set(manifest.parts.map((v) => v.sha))
    for (const sha of blobIds) {
      check(validId(sha), '文件分块无效。')
      tree.push({ path: prefix + '/parts/' + sha, mode: '100644', type: 'blob', sha })
    }
    const base = await this.get('/git/trees', { method: 'POST', data: { tree } })
    check(validId(base.sha), 'GitHub 未生成文件树。')
    const commit = await this.get('/git/commits', {
      method: 'POST',
      data: { message: `DSH Go · ${now()}`, tree: base.sha, parents: parent ? [parent] : [] },
    })
    check(validId(commit.sha), 'GitHub 未生成版本。')
    await this.guard()
    if (parent)
      await this.get('/git/refs/heads/' + branch, {
        method: 'PATCH',
        data: { sha: commit.sha, force: false },
      })
    else
      await this.get('/git/refs', {
        method: 'POST',
        data: { ref: 'refs/heads/' + branch, sha: commit.sha },
      })
    check((await this.head()) === commit.sha, '云端已变化，请刷新确认最新版本。')
    const read = await this.manifest(commit.sha)
    check(JSON.stringify(read) === bytes.toString(), '上传后校验异常，请复查云端。')
    return { sha: commit.sha, time: commit.committer?.date || manifest.time, old: false }
  }
}
