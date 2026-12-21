// 单列原生面板。整段 children 是数据绑定，切换步骤不必重新打开面板。
export const groups = [
  ['sessions', '会话记录', 'chats', '聊天与索引，恢复时补回工作区关联'],
  ['files', '图片与附件', 'gallery', '图片、文档和文件索引'],
  ['models', '模型与渠道', 'model', '渠道、模型及默认选择，不含 API 密钥'],
  ['plugins', '本地插件', 'plugin', '本地源码、可打包的插件与安装清单'],
  ['records', '重要记录', 'bookmark', '工作区索引、界面、指令与回退记录'],
]
export const ids = groups.map(([id]) => id)
export const names = (selected) =>
  groups
    .filter(([k]) => selected.includes(k))
    .map(([, name]) => name)
    .join('、')
export function size(n) {
  if (!Number.isFinite(n)) return '—'
  let i = 0
  while (n >= 1024 && i < 3) {
    n /= 1024
    i++
  }
  return `${n.toFixed(i && n < 100 ? 1 : 0)} ${['B', 'KB', 'MB', 'GB'][i]}`
}
export function date(iso) {
  const d = new Date(iso)
  if (!iso || !Number.isFinite(+d)) return '暂无记录'
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}  ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const title = (text) => ({ type: 'text', text, style: { size: 'title', weight: 'bold' } })
const label = (text) => ({ type: 'text', text, style: { size: 'body', weight: 'semibold' } })
const hint = (text) => ({ type: 'text', text, tone: 'muted', style: { size: 'caption' } })
const card = (...children) => ({
  type: 'stack',
  style: { card: 'outlined', gap: 'S', padding: 'M' },
  children,
})
// V2 reserves filled buttons for the host. Use native actions, not custom tap targets.
const buttons = (...items) => ({
  type: 'actions',
  items: items.map(([label, action, icon]) => ({ label, action, icon })),
})
const list = (items) => ({ type: 'list', items })
const back = () => buttons(['返回首页', 'home', 'home'])
const act = (id, args) => ({ id, args })
const fmt = (s) => (s ? `${s.count} 个文件 · ${size(s.bytes)}` : '无内容')
export const view = () => ({
  v: 2,
  type: 'stack',
  accent: '#242424',
  style: { gap: 'M' },
  children: [
    {
      type: 'text',
      text: { $: 'data.eyebrow' },
      tone: 'muted',
      style: { size: 'caption', weight: 'medium' },
    },
    { type: 'stack', style: { gap: 'M' }, children: { $: 'data.body' } },
  ],
})
function items(stats, selected) {
  return groups
    .filter(([key]) => stats[key]?.count)
    .map(([key, name, icon]) => ({
      title: name,
      icon,
      subtitle: fmt(stats[key]),
      trailing: selected.includes(key) ? '✓ 已选' : '选择',
      action: act('toggle', { key }),
    }))
}
function total(stats, keys) {
  return keys.reduce(
    (a, k) => ({
      bytes: a.bytes + (stats[k]?.bytes || 0),
      count: a.count + (stats[k]?.count || 0),
    }),
    { bytes: 0, count: 0 },
  )
}
export function render(s) {
  const {
    page,
    account,
    notice,
    job,
    version,
    versions = [],
    selected = [],
    mode = 'manual',
    stats = {},
    plan,
  } = s
  const body = []
  if (job) {
    body.push(
      title(job.name),
      card(
        {
          type: 'progress',
          label: `第 ${job.stage} 步，共 ${job.steps} 步`,
          max: job.steps,
          value: job.stage - 1,
        },
        label(job.detail),
        hint('完成前请保持本机引擎运行，可离开面板。'),
      ),
    )
    if (job.cancelable) body.push(buttons(['停止任务', 'stop', 'stop']))
    if (job.code)
      body.push(
        card(
          label('GitHub 一次性设备码'),
          title(job.code),
          hint('仅在 github.com/login/device 输入。请核对浏览器中的账号。'),
          buttons(['复制并去授权', 'authorize', 'external']),
        ),
      )
  } else if (page === 'confirm' && plan) {
    body.push(
      title('确认恢复'),
      hint(`${date(version.time)} · ${names(selected)}`),
      card(
        {
          type: 'keyValue',
          items: [
            ['新增文件', plan.add],
            ['更新文件', plan.change],
            ['保持原样', plan.skip],
          ],
        },
        hint(
          plan.mode === 'merge'
            ? '已有文件保留，已有渠道只补缺失项。'
            : '同名文件会替换；本机独有文件保留。',
        ),
      ),
    )
    if (selected.includes('sessions') || selected.includes('records'))
      body.push(hint('工作区索引会合并，保留原有会话归属。不会下载工作区里的项目文件。'))
    if (selected.includes('models'))
      body.push(hint('恢复模型列表后，请在「设置 › 模型」补填密钥。'))
    if (selected.includes('plugins'))
      body.push(hint('插件不会自动运行。恢复后点「已恢复的插件」导出安装包，只安装信任的来源。'))
    body.push(
      hint('操作前会留本机还原点。请先停下其他会话和写入。'),
      buttons(
        ['确认恢复', act('apply', { ticket: plan.ticket }), 'download'],
        ['返回修改', 'revise', 'edit'],
      ),
    )
  } else if (page === 'undo' && s.undo) {
    body.push(
      title('撤销上次恢复'),
      card(label(date(s.undo.time)), hint(`${s.undo.count} 个文件 · 仅还原这次变化`)),
      hint('如有文件在恢复后又被改动，将停止撤销，保留你的新内容。'),
      buttons(
        ['确认撤销', act('undoCommit', { ticket: s.undo.id }), 'history'],
        ['返回', 'home', 'home'],
      ),
    )
  } else if (page === 'adopt') {
    body.push(
      title('用这台设备自动备份？'),
      hint('将自动上传会话、附件、模型列表、插件和重要记录到你的私密仓库。无需逐项选择。'),
      hint(
        '如果刚重装，请先恢复最新备份。启用后会以本机数据创建新版本，旧版本仍在 GitHub 历史中。',
      ),
      buttons(['开启自动备份', 'enable', 'cloud'], ['返回', 'home', 'home']),
    )
  } else if (page === 'disconnect') {
    body.push(
      title('退出插件账号？'),
      hint('只清除本插件保存的登录信息，不删除 GitHub 仓库，也不影响系统里的 GitHub CLI。'),
      buttons(['退出登录', 'logout', 'account'], ['取消', 'home', 'home']),
    )
  } else if (!account) {
    body.push(
      title('登录一次，自动备份'),
      hint(
        '本机引擎运行时，自动将会话、附件、模型列表、插件和重要记录上传到你名下的私密仓库 dsh-backup。',
      ),
      card(
        label('已有备份？先恢复，再自动上传'),
        hint('首次使用会自动创建私密仓库。已有云端版本时，新设备暂停上传，等你确认恢复。'),
        buttons(['登录并开启自动备份', 'login', 'account']),
      ),
      hint('模型密钥不随配置上传。聊天和附件可能包含个人信息；私密仓库没有端到端加密。'),
      hint('使用官方 GitHub CLI 登录，授权含多个仓库的读写权限。若未安装，将下载并校验官方组件。'),
    )
  } else if (page === 'archives') {
    const offset = s.offset || 0,
      rows = s.archives.slice(offset, offset + 10)
    body.push(
      title('已恢复的插件'),
      hint(
        '选择安装包保存到手机下载目录，再到「设置 › 插件 › 已安装 › 从本地导入」。只安装你信任的包。',
      ),
    )
    if (rows.length)
      body.push(
        list(
          rows.map((name) => ({
            title: name,
            icon: 'plugin',
            trailing: '导出 ›',
            action: act('exportArchive', { name }),
          })),
        ),
      )
    else
      body.push(
        label('暂无已恢复的安装包'),
        hint('先从云端恢复「本地插件」。旧版可能只有源码与清单。'),
      )
    const pages = []
    if (offset > 0) pages.push(['上一页', act('archives', { offset: offset - 10 }), 'list'])
    if (offset + rows.length < s.archives.length)
      pages.push(['下一页', act('archives', { offset: offset + 10 }), 'list'])
    if (pages.length) body.push(buttons(...pages))
    body.push(hint('源码与清单在引擎目录 dsh-go/restored-plugins 下，不会自动启用。'), back())
  } else if (page === 'export') {
    body.push(
      title('保存到手机下载目录？'),
      card(
        label(s.exportName),
        hint('目标：Download/DSH-Go · 其他拥有存储权限的应用也可能读取。不会覆盖同名文件。'),
      ),
      buttons(
        ['保存安装包', act('copyArchive', { name: s.exportName }), 'save'],
        ['取消', 'cancelExport', 'home'],
      ),
    )
  } else if (page === 'history') {
    body.push(title('云端版本'), hint('点选日期查看内容，不会立即写入手机。'))
    if (versions.length)
      body.push(
        list(
          versions.map((v, i) => ({
            title: date(v.time),
            subtitle: v.old ? '兼容版 · 过滤凭据后读取' : `版本 ${v.sha.slice(0, 7)}`,
            icon: 'history',
            trailing: i === 0 ? '最近 ›' : '查看 ›',
            action: act('choose', { sha: v.sha }),
          })),
        ),
      )
    else body.push(hint('这里还没有备份。请在原设备先完成一次备份。'))
    body.push(buttons(['重新获取', 'restore', 'refresh'], ['返回', 'home', 'home']))
  } else if (page === 'pick' && version) {
    body.push(
      title('恢复哪些内容？'),
      hint(`${date(version.time)} · ${version.old ? '兼容版' : '云端版本'}`),
      card(
        list(items(stats, selected)),
        buttons(['全部选择', 'all', 'check'], ['只要会话', 'chats', 'chats']),
      ),
    )
    body.push(
      label(`${selected.length} 类 · ${size(total(stats, selected).bytes)}`),
      hint(
        version.old ? '旧版按文件下载，可先选会话。' : '下载中断后再次预览，将复用已校验的分块。',
      ),
      list([
        {
          title: s.replace ? '替换同名文件' : '只补缺失内容',
          subtitle: s.replace ? '保留本机独有文件，点击切换' : '推荐 · 本机已有内容优先，点击切换',
          trailing: '切换',
          icon: 'diff',
          action: 'mode',
        },
      ]),
      buttons(['预览恢复', 'preview', 'download'], ['切换版本', 'history', 'history']),
      back(),
    )
  } else {
    const on = mode === 'on',
      paused = mode === 'paused',
      hold = mode === 'hold'
    const status = s.checked
      ? '私密仓库 · 已核验'
      : s.empty
        ? '首次自动备份时创建私密仓库'
        : '上传前核对私密性'
    body.push(
      title(
        on
          ? '自动备份已开启'
          : paused
            ? '自动备份已暂停'
            : hold
              ? '先恢复云端记录'
              : '开启自动备份',
      ),
      card(
        hint(status),
        label(`${account}/dsh-backup`),
        { type: 'divider', size: 'S' },
        hint('最近一次云端备份'),
        title(s.last ? date(s.last) : s.checked || s.empty ? '还没有备份' : '等待检查'),
        hint(
          s.syncError
            ? s.syncError + (on ? ' 将自动重试。' : '')
            : on
              ? s.syncNote || '引擎运行时自动检查，有变化才上传。'
              : hold
                ? '已暂停上传，避免新设备的空白记录替代旧备份。完整恢复最新版本后自动开启。'
                : paused
                  ? '暂停期间不会自动上传。'
                  : '旧版已登录。启用一次后，日常无需操作。',
        ),
        buttons(...(s.last ? [['恢复最新备份', 'latest', 'download']] : []), [
          '查看历史',
          'restore',
          'history',
        ]),
      ),
      hint('自动备份全部五类：会话、附件、模型列表、插件、重要记录。无需勾选。'),
    )
    body.push(
      list([
        ...(s.last
          ? [
              {
                icon: 'chats',
                title: '只拉取会话',
                subtitle: '最近版本 · 跳过图片和附件',
                trailing: '预览 ›',
                action: 'latestChats',
              },
            ]
          : []),
        {
          icon: 'refresh',
          title: '刷新云端状态',
          subtitle: s.summary || '检查仓库和最新版本',
          trailing: '刷新 ›',
          action: 'refresh',
        },
        {
          icon: 'clock',
          title: on ? '自动备份' : paused ? '恢复自动备份' : '以本机为备份来源',
          subtitle: on
            ? '对话结束后检查，每 5 分钟再检查一次'
            : paused
              ? '继续备份全部五类'
              : '开启后按本机内容建立新版本',
          trailing: on ? '暂停' : paused ? '继续' : '查看 ›',
          action: on ? 'pause' : paused ? 'resume' : 'adopt',
        },
        {
          icon: 'plugin',
          title: '已恢复的插件',
          subtitle: '选择安装包，保存到手机下载目录',
          trailing: '查看 ›',
          action: 'archives',
        },
        ...(s.undo
          ? [
              {
                icon: 'history',
                title: s.undo.interrupted ? '撤销中断的恢复' : '撤销上次恢复',
                subtitle: date(s.undo.time),
                trailing: '查看 ›',
                action: 'undo',
              },
            ]
          : []),
        {
          icon: 'account',
          title: 'GitHub 账号',
          subtitle: '@' + account,
          trailing: '退出 ›',
          action: 'disconnect',
        },
      ]),
    )
    body.push(hint('会话和附件可能含敏感内容。私密仓库未做端到端加密，模型密钥单独保留在设备上。'))
  }
  if (notice && !job) body.splice(1, 0, card(label(notice)))
  return { eyebrow: 'DSH GO    /    GITHUB', body }
}
