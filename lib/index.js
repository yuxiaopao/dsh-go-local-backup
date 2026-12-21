import path from 'node:path'
import os from 'node:os'
import { GitHub, Notice, check } from './github.js'
import { save, load, login, logout } from './auth.js'
import { backup, inventory } from './snapshot.js'
import { discard, preview, restore, lastPoint, undo } from './restore.js'
import { render, view, ids, size } from './view.js'
import { restored, exportOne } from './packages.js'
import { cleanPartial } from './resume.js'

export const name = 'local-backup'
const message = (e) =>
  e instanceof Notice
    ? e.message
    : e?.code === 'ENOSPC'
      ? '手机存储空间不足。'
      : '操作中断，请检查本机文件、存储空间或网络。'
const toggle = (keys, k) => (keys.includes(k) ? keys.filter((x) => x !== k) : [...keys, k])
const homePath = () => path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'))

// One controller per engine. Actions only schedule work after a tap; feeds never initiate GitHub calls.
export function controller(
  root = homePath(),
  client = (token, signal) => new GitHub(token, signal),
  authorize = login,
) {
  const feeds = new Set()
  const state = { page: 'home', notice: '', scope: [...ids] }
  let cfg = null,
    manifest,
    plan,
    task,
    expiry,
    timer,
    lastPush = 0,
    closed = false
  function settings() {
    cfg = load(root)
    state.account = cfg?.account
    state.scope = cfg?.scope || [...ids]
    state.last = cfg?.lastBackup
    state.undo = lastPoint(root)
  }
  try {
    settings()
    cleanPartial(root)
  } catch (e) {
    state.notice = message(e)
  }
  function refresh() {
    if (closed || !feeds.size || timer) return
    timer = setTimeout(
      () => {
        timer = null
        lastPush = Date.now()
        const data = render(state)
        for (const emit of feeds)
          try {
            emit(data)
          } catch {
            feeds.delete(emit)
          }
      },
      Math.max(0, 270 - (Date.now() - lastPush)),
    )
  }
  function clear() {
    clearTimeout(expiry)
    const old = plan
    state.plan = plan = undefined
    discard(old)
  }
  function home(note = '') {
    clear()
    manifest = undefined
    state.page = 'home'
    state.notice = note
    state.selected = []
    state.versions = []
    state.version = undefined
    state.stats = {}
    state.scope = cfg?.scope || [...ids]
    state.replace = false
    state.undo = lastPoint(root)
  }
  function start(name, steps, work, cancelable = true) {
    check(!task, '已有任务正在运行。')
    const abort = new AbortController()
    state.notice = ''
    const step = (stage, detail, canStop = cancelable, code) => {
      if (closed) return
      state.job = { name, stage, steps, detail, cancelable: canStop, code }
      refresh()
    }
    step(1, '正在准备…')
    const job = (task = { abort })
    job.done = Promise.resolve()
      .then(() => work(abort.signal, step))
      .catch((e) => {
        state.notice = abort.signal.aborted ? '已停止。若已提交，请刷新云端确认。' : message(e)
        if (state.page === 'confirm' || state.page === 'undo') {
          try {
            home(state.notice)
          } catch {
            state.page = 'home'
          }
        }
      })
      .finally(() => {
        task = undefined
        state.job = undefined
        refresh()
      })
  }
  async function connect(signal, create = false) {
    state.checked = false
    state.empty = false
    check(cfg, '请先登录。')
    const api = client(cfg.token, signal),
      found = await api.connect(cfg, create)
    state.empty = !found
    if (found) {
      cfg.userId = api.account.id
      cfg.repoId = api.repoId
      state.checked = true
      save(root, cfg)
      return api
    }
    return null
  }
  function remember(versions) {
    const latest = versions[0]
    state.summary = latest
      ? `${latest.old ? '兼容版' : '最新版本'} · ${latest.sha.slice(0, 7)}`
      : '暂无云端版本'
    state.versions = versions
    state.last = cfg.lastBackup = latest?.time
    save(root, cfg)
  }
  // A shortcut can open the very same preview as manual selection. Neither path writes live files.
  async function prepare(api, signal, step) {
    plan = await preview(root, api, manifest, state.selected, state.replace, step)
    if (signal.aborted || closed) {
      clear()
      return
    }
    if (!plan.entries.length) {
      const n = plan.skip
      clear()
      state.notice = `${n} 个文件无需更新。`
      return
    }
    const { ticket, mode, add, change, skip } = plan
    state.plan = { ticket, mode, add, change, skip }
    state.page = 'confirm'
    expiry = setTimeout(
      () => {
        if (!task && plan) {
          clear()
          state.page = 'pick'
          state.notice = '预览已过期，请重新预览。'
          refresh()
        }
      },
      15 * 60 * 1000,
    )
    expiry.unref?.()
  }
  function needPage(page) {
    check(state.page === page, '页面已变化，请按当前页面操作。')
  }
  function action(id, args = {}) {
    try {
      if (task) {
        if (id === 'authorize' && state.job.code)
          return { copy: state.job.code, link: 'https://github.com/login/device' }
        if (id === 'stop' && state.job.cancelable) {
          task.abort.abort()
          return { toast: '正在停止任务' }
        }
        return { toast: '请等待当前任务完成' }
      }
      state.notice = ''
      if (id === 'home') {
        home()
        refresh()
        return
      }
      if (id === 'login' && !cfg) {
        start('登录 GitHub', 3, async (signal, step) => {
          step(1, '准备官方登录组件')
          const token = await authorize(root, signal, step)
          signal.throwIfAborted()
          const api = client(token, signal)
          const found = await api.connect({})
          const { login: account, id: userId } = api.account
          const next = {
            token,
            account,
            userId,
            repo: `${account}/dsh-backup`,
            repoId: api.repoId,
            scope: [...ids],
          }
          signal.throwIfAborted()
          save(root, next)
          cfg = next
          settings()
          state.checked = found
          state.empty = !found
          remember(found ? await api.history() : [])
          home(found ? '登录成功，已连接私密仓库。' : '登录成功，首次备份时将创建私密仓库。')
        })
        return
      }
      check(cfg, '请先登录 GitHub。')
      switch (id) {
        case 'archives': {
          check(['archives', 'home'].includes(state.page), '请返回首页。')
          state.archives = restored(root)
          state.offset =
            Number.isSafeInteger(args.offset) &&
            args.offset >= 0 &&
            args.offset < state.archives.length
              ? args.offset
              : 0
          state.page = 'archives'
          break
        }
        case 'exportArchive': {
          needPage('archives')
          check(state.archives.includes(args.name), '请重新选择安装包。')
          state.exportName = args.name
          state.page = 'export'
          break
        }
        case 'cancelExport':
          needPage('export')
          state.page = 'archives'
          break
        case 'copyArchive': {
          needPage('export')
          check(state.exportName === args.name, '请重新选择安装包。')
          exportOne(root, args.name)
          state.page = 'archives'
          state.notice =
            '已保存到下载目录 DSH-Go。请到「设置 › 插件 › 已安装 › 从本地导入」选择该包。'
          break
        }
        case 'scope':
        case 'disconnect':
        case 'undo':
          needPage('home')
          state.page = id
          break
        case 'logout':
          needPage('disconnect')
          logout(root)
          cfg = null
          state.checked = false
          state.empty = false
          state.summary = ''
          settings()
          home('已退出插件账号。')
          cleanPartial(root, true)
          break
        case 'toggleScope':
          needPage('scope')
          check(ids.includes(args.key), '无效类别。')
          state.scope = toggle(state.scope, args.key)
          break
        case 'saveScope': {
          needPage('scope')
          check(state.scope.length, '请至少选择一类。')
          const next = { ...cfg, scope: state.scope }
          save(root, next)
          cfg = next
          home('已保存备份范围。')
          break
        }
        case 'backup':
          needPage('home')
          start('备份到 GitHub', 4, async (signal, step) => {
            step(1, '核对仓库所有者与私密性')
            const api = await connect(signal, true)
            const result = await backup(root, api, cfg.scope, step)
            remember([result.version])
            home(`已备份并校验 ${result.files} 个文件 · ${size(result.bytes)}`)
          })
          break
        case 'latest':
        case 'latestChats':
          needPage('home')
          start(id === 'latestChats' ? '拉取最近会话' : '拉取最近备份', 3, async (signal, step) => {
            step(1, '检查仓库并查找最新版本')
            const api = await connect(signal)
            remember(api ? await api.history() : [])
            const version = state.versions[0]
            check(version, '还没有云端版本。')
            const { m, stats } = await inventory(api, version)
            manifest = m
            state.stats = stats
            state.version = version
            state.selected = ids.filter((k) => stats[k])
            state.replace = false
            state.page = 'pick'
            if (id === 'latestChats') {
              check(stats.sessions, '最近版本没有会话，请点「切换版本」查看更早的备份。')
              state.selected = ['sessions']
            }
            await prepare(api, signal, step)
          })
          break
        case 'refresh':
        case 'restore':
          check(['home', 'history'].includes(state.page), '请从首页进入。')
          start('查找云端版本', 2, async (signal, step) => {
            const api = await connect(signal)
            step(2, '读取云端备份时间')
            remember(api ? await api.history() : [])
            if (id === 'refresh') home(api ? '已刷新云端状态。' : '还没有私密备份仓库。')
            else state.page = 'history'
          })
          break
        case 'history':
          needPage('pick')
          state.page = 'history'
          break
        case 'choose': {
          needPage('history')
          const version = state.versions.find((v) => v.sha === args.sha)
          check(version, '请刷新版本列表。')
          start('查看备份内容', 2, async (signal, step) => {
            const api = await connect(signal)
            check(api, '找不到对应仓库。')
            step(2, '读取类别与文件大小')
            const { m, stats } = await inventory(api, version)
            manifest = m
            state.stats = stats
            state.version = version
            state.selected = ids.filter((k) => stats[k])
            state.replace = false
            state.page = 'pick'
          })
          break
        }
        case 'toggle':
          needPage('pick')
          check(ids.includes(args.key) && state.stats[args.key], '这个版本没有该类别。')
          state.selected = toggle(state.selected, args.key)
          break
        case 'all':
          needPage('pick')
          state.selected = ids.filter((k) => state.stats[k])
          break
        case 'chats':
          needPage('pick')
          check(state.stats.sessions, '这个版本没有会话。')
          state.selected = ['sessions']
          break
        case 'mode':
          needPage('pick')
          state.replace = !state.replace
          break
        case 'preview':
          needPage('pick')
          check(state.selected.length, '请至少选择一类。')
          start('恢复预览', 3, async (signal, step) => {
            const api = await connect(signal)
            check(api, '找不到对应仓库。')
            await prepare(api, signal, step)
          })
          break
        case 'revise':
          needPage('confirm')
          clear()
          state.page = 'pick'
          break
        case 'apply': {
          needPage('confirm')
          check(plan && plan.ticket === args.ticket, '预览已过期，请重新预览。')
          clearTimeout(expiry)
          start(
            '恢复到本机',
            2,
            async (_, step) => {
              step(1, '核对本机变化并建立还原点')
              const p = await restore(root, plan, args.ticket)
              step(2, '已保存还原点')
              home(`已恢复 ${p.count} 个文件。重启引擎后查看；模型密钥需补填，插件需单独安装。`)
            },
            false,
          )
          break
        }
        case 'undoCommit':
          needPage('undo')
          check(state.undo?.id === args.ticket, '还原点已更新。')
          start(
            '撤销恢复',
            1,
            async (_, step) => {
              step(1, '核对文件并还原')
              undo(root, args.ticket)
              home('已撤销恢复。请重启引擎。')
            },
            false,
          )
          break
        default:
          return { toast: '请重新打开备份中心。' }
      }
      refresh()
    } catch (e) {
      return { toast: message(e).slice(0, 40) }
    }
  }
  const actions = {}
  for (const id of [
    'login',
    'authorize',
    'stop',
    'home',
    'backup',
    'scope',
    'toggleScope',
    'saveScope',
    'refresh',
    'latest',
    'latestChats',
    'archives',
    'exportArchive',
    'cancelExport',
    'copyArchive',
    'restore',
    'choose',
    'history',
    'toggle',
    'all',
    'chats',
    'mode',
    'preview',
    'revise',
    'apply',
    'disconnect',
    'logout',
    'undo',
    'undoCommit',
  ]) {
    actions[id] = (_, event) => action(id, event?.value)
  }
  return {
    panel: {
      view,
      actions,
      data: (_, emit) => {
        feeds.add(emit)
        emit(render(state))
        return () => feeds.delete(emit)
      },
    },
    settled: () => task?.done,
    close() {
      closed = true
      clearTimeout(timer)
      clearTimeout(expiry)
      feeds.clear()
      if (state.job?.cancelable) task?.abort.abort()
      if (task) task.done.finally(clear)
      else clear()
    },
  }
}
export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    const c = controller()
    ctx.dshGo.on('backup-now', () => ({ open: 'panel:backup-center' }))
    ctx.dshGo.panel('backup-center', c.panel)
    ctx.on?.('dispose', () => c.close())
  })
}
