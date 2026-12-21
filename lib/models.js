import { parse, stringify } from 'yaml'
import { check } from './github.js'
import { modelPath, catalogPath } from './storage.js'

const map = (v) => v && typeof v === 'object' && !Array.isArray(v)
const safeKey = (k) =>
  typeof k === 'string' &&
  /^[a-zA-Z0-9_.-]{1,128}$/.test(k) &&
  !['__proto__', 'constructor', 'prototype'].includes(k)
const text = (v) =>
  typeof v === 'string' &&
  v.length > 0 &&
  v.length <= 512 &&
  !/[\x00-\x1f]|\$\{|(?:gh[opsur]_|github_pat_|\bsk-)[a-z0-9_-]{10,}/i.test(v)
const llm = 'llm-pi-ai',
  defaults = 'agent-default-model'
const ids = [llm, defaults]
function rows(bytes) {
  if (!bytes?.length) return []
  check(bytes.length <= 4 * 1024 * 1024, '模型设置过大，请检查配置。')
  const arr = parse(bytes.toString('utf8'), { maxAliasCount: 20 }) ?? []
  check(Array.isArray(arr), '当前模型设置格式不支持合并。')
  return arr
}
const find = (arr, id) => arr.find((r) => r?.id === id || r?.name === `@deepseek-ai/dsh-${id}`)
const envFor = (k) => k.toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_API_KEY'
function simple(obj, depth = 0) {
  if (depth > 6) return undefined
  if (obj === null || ['number', 'boolean'].includes(typeof obj) || text(obj)) return obj
  if (Array.isArray(obj)) return obj.map((x) => simple(x, depth + 1)).filter((v) => v !== undefined)
  if (!map(obj)) return undefined
  const r = {}
  for (const [k, v] of Object.entries(obj)) {
    if (
      !safeKey(k) ||
      /api.?key|auth|token|credentials?|password|secret|cookie|header|proxy|url/i.test(k)
    )
      continue
    const value = simple(v, depth + 1)
    if (value !== undefined) r[k] = value
  }
  return r
}
function cleanModel(m) {
  if (!text(m?.id)) return null
  const r = { id: m.id }
  for (const k of [
    'name',
    'displayName',
    'input',
    'maxTokens',
    'contextWindow',
    'reasoning',
    'reasoningEfforts',
    'compat',
    'cost',
  ]) {
    const val = simple(m[k])
    if (val !== undefined) r[k] = val
  }
  return r
}
function cleanProvider(key, p) {
  if (!safeKey(key) || !map(p) || !Array.isArray(p.models)) return null
  const models = p.models.map(cleanModel).filter(Boolean)
  if (!models.length) return null
  const r = { models }
  for (const k of ['displayName', 'api', 'name']) if (text(p[k])) r[k] = p[k]
  if (p.baseURL) {
    if (!text(p.baseURL) || !URL.canParse(p.baseURL)) return null
    const url = new URL(p.baseURL)
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      /\/keys?\//i.test(url.pathname)
    )
      return null
    r.baseURL = p.baseURL
  }
  if (p.apiKeyEnv || p.apiKey) r.apiKeyEnv = envFor(key)
  return r
}
// Use the same projection for new uploads, old full-profile imports and new-format downloads.
export function projection(rel, bytes) {
  if (rel === catalogPath) {
    check(bytes.length <= 1024 * 1024, '插件登记表过大。')
    const pkg = JSON.parse(bytes.toString()),
      dependencies = {}
    for (const [k, v] of Object.entries(pkg.dependencies || {})) {
      if (k === 'local-backup' || !/^(@[a-z0-9_.-]+\/)?[a-z0-9][a-z0-9_.-]*$/i.test(k)) continue
      dependencies[k] =
        typeof v === 'string' && /^[~^]?\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(v) ? v : '手动安装'
    }
    return Buffer.from(JSON.stringify({ dependencies }, null, 2))
  }
  if (rel !== modelPath) return bytes
  const arr = rows(bytes),
    providers = {},
    out = []
  for (const [id, p] of Object.entries(find(arr, llm)?.config?.providers || {})) {
    const v = cleanProvider(id, p)
    if (v) providers[id] = v
  }
  if (Object.keys(providers).length)
    out.push({ id: llm, name: '@deepseek-ai/dsh-' + llm, config: { providers } })
  const def = find(arr, defaults)?.config
  if (safeKey(def?.provider) && text(def.model)) {
    const config = { provider: def.provider, model: def.model }
    if (text(def.reasoningEffort)) config.reasoningEffort = def.reasoningEffort
    out.push({ id: defaults, name: '@deepseek-ai/dsh-' + defaults, config })
  }
  return Buffer.from(stringify(out, { lineWidth: 0 }))
}
export function mergeModels(existing, source, replace) {
  const dest = rows(existing),
    incoming = rows(projection(modelPath, source))
  let dirty = false
  for (const id of ids) {
    const src = find(incoming, id)
    if (!src) continue
    const dst = find(dest, id)
    if (!dst) {
      dest.push(src)
      dirty = true
      continue
    }
    dst.config ??= {}
    check(map(dst.config), '本机渠道设置格式异常。')
    if (id === defaults) {
      if (replace || !dst.config.model) {
        Object.assign(dst.config, src.config)
        dirty = true
      }
      continue
    }
    const current = (dst.config.providers ??= {})
    check(map(current), '本机渠道列表格式异常。')
    for (const [key, p] of Object.entries(src.config.providers)) {
      if (!Object.hasOwn(current, key)) {
        current[key] = p
        dirty = true
        continue
      }
      const local = current[key]
      check(map(local), '本机渠道格式异常。')
      // Do not redirect an existing credential to another endpoint, even in replace mode.
      if ((local.baseURL || '') !== (p.baseURL || '') || (local.api || '') !== (p.api || ''))
        continue
      const models = (local.models ??= [])
      check(Array.isArray(models), '本机模型格式异常。')
      for (const m of p.models) {
        const old = models.find((v) => v?.id === m.id)
        if (!old) {
          models.push(m)
          dirty = true
        } else if (replace) {
          Object.assign(old, m)
          dirty = true
        }
      }
    }
  }
  return dirty ? Buffer.from(stringify(dest, { lineWidth: 0 })) : existing
}
