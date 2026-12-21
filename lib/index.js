import path from 'node:path'
import os from 'node:os'
import { GitHub, Notice, check } from './github.js'
import { save, load, login, logout } from './auth.js'
import { inventory } from './snapshot.js'
import { automatic, enrollment, exclusive, Protect, schedule } from './automatic.js'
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

// The engine owns the scheduler. Opening or closing the panel never starts an upload.
export function controller(
  root = homePath(),
  client = (token, signal) => new GitHub(token, signal),
  authorize = login,
  clock,
) {
  const feeds = new Set()
  const state = { page: 'home', notice: '' }
  const alarm = schedule(sync, clock)
  let cfg = null,
    manifest,
    plan,
    task,
    expiry,
    timer,
    lastPush = 0,
    closed = false
  function arm() {
    alarm.stop()
    state.syncError = ''
    state.syncNote = ''
    state.mode = cfg?.auto?.mode || 'manual'
    if (!closed && state.mode === 'on') alarm.start()
  }
  function settings() {
    cfg = load(root)
    state.account = cfg?.account
    state.last = cfg?.lastBackup
    state.undo = lastPoint(root)
    arm()
  }
  function changeMode(auto) {
    const next = { ...cfg, auto }
    save(root, next)
    cfg = next
    arm()
  }
  async function sync() {
    if (closed || cfg?.auto?.mode !== 'on' || task || plan) return 'busy'
    // The preview expires automatically. Leaving any other page open is harmless.
    const abort = new AbortController(),
      job = (task = { abort, auto: true })
    const step = (stage, detail, cancelable = true) => {
      state.job = { name: '正在自动备份', stage, steps: 4, detail, cancelable }
      refresh()
    }
    job.done = Promise.resolve()
      .then(() =>
        exclusive(root, async () => {
          abort.signal.throwIfAborted()
          check(!lastPoint(root)?.interrupted, '请先撤销上次中断的恢复。')
          const result = await automatic(root, cfg, client, abort.signal, step, clock?.now())
          if (closed) return 'busy'
          state.syncError = ''
          if (result.idle || result.empty) {
            if (result.empty) state.syncNote = '等待本机产生数据。'
            return 'idle'
          }
          state.checked = true
          state.empty = false
          state.last = result.version.time
          state.summary = `最新版本 · ${result.version.sha.slice(0, 7)}`
          state.syncNote = result.unchanged
            ? '数据没有变化，已核对云端。'
            : `已自动备份 ${result.files} 个文件 · ${size(result.bytes)}`
          return 'success'
        }),
      )
      .catch((e) => {
        if (closed) return 'busy'
        state.checked = false
        if (e instanceof Protect) {
          try {
            changeMode({ ...cfg.auto, mode: 'hold' })
          } catch {
            alarm.stop()
            state.mode = 'hold'
          }
          state.syncError = message(e)
          return 'busy'
        }
        state.syncError = abort.signal.aborted ? '本次已停止。' : message(e)
        return 'failed'
      })
      .finally(() => {
        task = undefined
        state.job = undefined
        refresh()
      })
    return job.done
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
  // A fresh installation can follow the cloud head only after a full restore.
  // A preview alone (or a partial restore) never authorizes an upload.
  function afterRestore() {
    if (
      state.mode !== 'hold' ||
      !state.version ||
      state.version.sha !== state.versions[0]?.sha ||
      !Object.keys(state.stats).every((k) => state.selected.includes(k))
    )
      return ''
    changeMode(enrollment(state.version))
    return '自动备份已开启。'
  }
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
      if (closed) return { toast: '请重新打开备份中心。' }
      if (task) {
        if (id === 'authorize' && state.job?.code)
          return { copy: state.job.code, link: 'https://github.com/login/device' }
        if (id === 'stop' && state.job?.cancelable) {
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
          const versions = found ? await api.history() : []
          const next = {
            token,
            account,
            userId,
            repo: `${account}/dsh-backup`,
            repoId: api.repoId,
            auto: enrollment(versions[0], versions.length ? 'hold' : 'on'),
            lastBackup: versions[0]?.time,
          }
          signal.throwIfAborted()
          save(root, next)
          settings()
          state.checked = found
          state.empty = !found
          home(
            versions.length ? '已找到云端备份，请先恢复最新版本。' : '登录成功，自动备份已开启。',
          )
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
        case 'adopt':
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
        case 'pause':
          needPage('home')
          check(state.mode === 'on', '自动备份已暂停。')
          changeMode({ ...cfg.auto, mode: 'paused' })
          home('已暂停，云端版本保留。')
          break
        case 'resume':
          needPage('home')
          check(state.mode === 'paused', '请先核对云端版本。')
          changeMode({ ...cfg.auto, mode: 'on' })
          home('已恢复自动备份。')
          break
        case 'enable':
          needPage('adopt')
          start('启用自动备份', 2, async (signal, step) => {
            step(1, '核对私密仓库')
            const api = await connect(signal)
            step(2, '检查云端版本')
            const head = api ? await api.head() : null
            signal.throwIfAborted()
            changeMode(enrollment(head ? { sha: head } : null))
            home('已开启自动备份，云端历史保留。')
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
              const p = await exclusive(root, () => restore(root, plan, args.ticket))
              step(2, '已保存还原点')
              const note = afterRestore()
              home(
                `已恢复 ${p.count} 个文件。${note}重启引擎后查看；模型密钥需补填，插件需单独安装。`,
              )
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
              await exclusive(root, () => undo(root, args.ticket))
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
    'adopt',
    'enable',
    'pause',
    'resume',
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
    turnEnded: () => alarm.turn(),
    close() {
      closed = true
      alarm.stop()
      clearTimeout(timer)
      clearTimeout(expiry)
      feeds.clear()
      if (task?.auto || state.job?.cancelable) task?.abort.abort()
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
    ctx.on('session/event', (_, event) => {
      if (event?.type === 'turn/end') c.turnEnded()
    })
    ctx.effect(() => () => c.close())
  })
}
