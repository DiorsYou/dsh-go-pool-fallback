/**
 * dsh-go-pool-fallback v0.21 —— 多订阅配额池
 *
 * 思路变更（按用户要求）：
 *   保持 provider = opencode-go 不变（保住 pi-ai 对它的 reasoning 特判），
 *   轮换"被解析的那把 key"：
 *     accounts[] 各自保存一把 key（credentialRef）
 *     keyPool.activeCredentialRef 是 adapter 实际读取的 ref
 *     轮转 = 把 activeCredentialRef 的值写成下一个账号的 key
 *
 * 依据：
 *  - pi-ai：apiKeyEnv 是 credential-ref，"Credentials resolve per stream call"
 *    → 改写该 ref 的值对下一次请求生效
 *  - credentials.set(ref, value) 是唯一写路径
 *  - dsh-agent-loop:617-637 chunk 先落盘、错误分支不产生 assistant/tool-call → 不接管重试
 *  - agent/request 可替换 provider/model（切官方用）
 *
 * v14 分段轮转：
 *   分数 = min(周剩余%, 月剩余%)；每段阈值 = min(rotateSegmentPercent, 进段时的分数)
 *   本段消耗满阈值 → 重选（分数降序、平局保留当前）；周/月重置把分数涨回来时重建基准；
 *   重置边界（停留时长已够跨过下次周重置）不切。目的：三个号平均摊，别等撞墙才反应。
 *
 * 安全闸门：keyPool.enabled 默认 false —— 关着时只采集并展示用量，不写凭据、不改路由
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'

export const name = 'dsh-go-pool-fallback'
export const inject = ['webServer', 'connection', 'credentials', 'llm']

const USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'
const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir()
const STATE_DIR = path.join(HOME, '.dsh', 'dsh-go-pool-fallback')
const STATE_FILE = path.join(STATE_DIR, 'state.json')
// 改名迁移：从旧目录挑最新的那份状态复制过来，账号与事件历史不丢
const LEGACY_STATE_DIRS = [
  path.join(HOME, '.dsh', 'dsh-go-pool'),
  path.join(HOME, '.dsh', 'dsh-go-fallback'),
]
const EXHAUSTED_AT = 100
const LIVE_VERSION = 21
const MAX_TIMEOUT_MS = 2147483647
const PACKAGE_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    return typeof pkg?.version === 'string' && pkg.version ? pkg.version : String(LIVE_VERSION)
  } catch {
    return String(LIVE_VERSION)
  }
})()

try {
  if (!fs.existsSync(STATE_FILE)) {
    const candidates = LEGACY_STATE_DIRS
      .map((dir) => path.join(dir, 'state.json'))
      .filter((file) => fs.existsSync(file))
      .map((file) => ({ file, mtimeMs: fs.statSync(file).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    if (candidates.length) {
      fs.mkdirSync(STATE_DIR, { recursive: true })
      fs.copyFileSync(candidates[0].file, STATE_FILE)
    }
  }
} catch {}

const DEFAULTS = {
  enabled: true,
  dryRun: false,
  provider: 'opencode-go',
  model: 'deepseek-v4.1-flash',
  keyPool: { enabled: false, activeCredentialRef: '' },
  accounts: [],
  official: { provider: '', model: '' },
  // 程序化入口（dsh-as-mcp / CLI / 预设）会把会话钉在官方 provider 上，
  // 这些 provider 的请求默认被接管进订阅池（同一个模型，只换计费通道）。
  adoptOfficial: { enabled: true, providers: ['deepseek-account', 'deepseek-official'], models: ['deepseek-flash'] },
  usageRefreshMinMs: 60000,
  usageWarnPercent: 85,
  usageWarnRefreshMs: 15000,
  usageWaitMs: 3000,
  rotateSegmentPercent: 50,
  rebalanceMarginPercent: 20,
  // 换号策略：segment（默认，分段+再平衡）/ sequential（榨干再换）/ max（永远用最多的）/ resetFirst（先重置的先花）
  strategy: 'segment',
  // resetFirst 专用：对方的月度重置时间要早这么多小时才值得切过去（防抖）
  resetAdvanceHours: 12,
  probeInitialMs: 300000,
  probeMaxMs: 1800000,
  // 已过期（401/403）的账号：重试间隔比"额度耗尽"更慢，续费后能自己恢复
  expiredProbeMs: 1800000,
  expiredProbeMaxMs: 21600000,
  probeMinDelayMs: 5000,
  maxOfficialCallsPerDay: 0,
}

let CURRENT = null

/* ---------------- state ---------------- */

// Reuse one in-memory state and slot queue across module reloads in this process.
// Separate host processes must use separate DSH homes; this is not a distributed lock.
const runtimeKey = Symbol.for('dsh-go-pool-fallback.runtime.v1')
const runtimes = globalThis[runtimeKey] ||= new Map()
if (!runtimes.has(STATE_FILE)) runtimes.set(STATE_FILE, { state: null, flushTimer: null, slotTail: Promise.resolve(), dispose: null })
const runtime = runtimes.get(STATE_FILE)
runtime.slotScope ||= new AsyncLocalStorage()
const today = () => new Date().toISOString().slice(0, 10)

function blank() {
  return {
    version: LIVE_VERSION,
    paused: false,
    bootAt: null,
    liveVersion: null,
    liveBootAt: null,
    staleRoute: false,
    activeAccountId: null,
    extraAccounts: [],
    rotation: { activeId: null, baselineRemain: null, baselineAt: null, lastReason: null },
    events: [],
    accounts: {},
    sessions: {},
    totals: { switches: 0, keySwaps: 0, autoKeySwaps: 0, manualKeySwaps: 0, keySwapFailures: 0, reselections: 0, officialCalls: 0, officialCallsToday: 0, usageFetches: 0, day: today() },
  }
}

function rollDay(s) {
  const d = today()
  if (s.totals.day !== d) {
    s.totals.day = d
    s.totals.officialCallsToday = 0
  }
  return s
}

function load() {
  if (runtime.state) return rollDay(runtime.state)
  let state
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    state = raw && typeof raw === 'object' ? raw : blank()
  } catch {
    state = blank()
  }
  state.version = LIVE_VERSION
  state.extraAccounts ||= []
  state.rotation ||= { activeId: null, baselineRemain: null, baselineAt: null, lastReason: null }
  state.events ||= []
  state.accounts ||= {}
  state.sessions ||= {}
  state.totals ||= blank().totals
  runtime.state = state
  return rollDay(state)
}

function persist() {
  const tmp = `${STATE_FILE}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify({ ...load(), updatedAt: new Date().toISOString() }, null, 2), { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, STATE_FILE)
    runtime.lastPersistError = null
  } catch (e) {
    runtime.lastPersistError = e?.code || e?.message || 'persist_failed'
    console.warn('[dsh-go-pool-fallback] state persist failed:', runtime.lastPersistError)
    try { fs.unlinkSync(tmp) } catch {}
  }
}

function flush() {
  if (runtime.flushTimer) return
  runtime.flushTimer = setTimeout(() => {
    runtime.flushTimer = null
    persist()
  }, 50)
  runtime.flushTimer.unref?.()
}

/** 切换事件留痕：便于事后复盘，绝不写入任何凭据 */
function logEvent(type, data) {
  const s = load()
  s.events ||= []
  s.events.push({ at: new Date().toISOString(), type, ...(data || {}) })
  if (s.events.length > 200) s.events = s.events.slice(-200)
}

function accountState(id) {
  const s = load()
  if (!Object.hasOwn(s.accounts, id)) s.accounts[id] = {
    blocked: false,
    blockedBy: null,
    blockingTiers: [],
    usage: null,
    verified: false,
    expired: false,
    expiredAt: null,
    expiredBy: null,
    probe: { nextAt: 0, backoffMs: null, lastAt: null, lastError: null },
    lastFailure: null,
  }
  return s.accounts[id]
}

function sessionState(sid) {
  const s = load()
  if (!Object.hasOwn(s.sessions, String(sid))) s.sessions[String(sid)] = { needsContinuation: false, officialCalls: 0, ownedByPool: false, poolServed: false }
  return s.sessions[String(sid)]
}

/* ---------------- accounts ---------------- */

const accounts = (cfg) => {
  const base = (cfg.accounts || []).filter((a) => a && a.id && a.credentialRef)
  const extra = (load().extraAccounts || []).filter((a) => a && a.id && a.credentialRef)
  const seen = new Set(base.map((a) => a.id))
  return [...base, ...extra.filter((a) => !seen.has(a.id))]
}

/* ---------------- 分段轮转 ---------------- */

/** 账号可用余量：周与月里先撞墙的那个（各自额度的百分比，可直接 min） */
function remainPercent(tiers) {
  if (!tiers) return null
  const rem = []
  for (const k of ['weekly', 'monthly']) {
    const v = tiers[k]
    if (v && typeof v.percent === 'number') rem.push(Math.max(0, 100 - v.percent))
  }
  return rem.length ? Math.min(...rem) : null
}

function weeklyResetAt(tiers) {
  const iso = tiers?.weekly?.resetsAt
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : null
}

function clampSeg(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return 50
  return Math.min(100, Math.max(1, n))
}

/* ---------------- 订阅到期 ---------------- */

// 401/403 = key 失效（订阅到期、被停用、被换掉），跟"额度用满"是两件事
const AUTH_ERRORS = new Set(['http_401', 'http_403'])
// usage 里每档都带 status，正常是 "ok"；出现这些词就当订阅没了
const EXPIRED_STATUS = /expired|inactive|suspend|cancel|disabled|past_?due|unpaid/i

/** 从 tiers 的 status 里判断是否已过期，返回命中的档位名或 null */
function expiredTierOf(tiers) {
  for (const [k, v] of Object.entries(tiers || {})) {
    if (v && typeof v.status === 'string' && EXPIRED_STATUS.test(v.status)) return k
  }
  return null
}

/** 分最高者；与最高分相差 1 个百分点内算平局，平局时保留当前账号 */
function bestOf(list, score, tieKeep) {
  let best = null
  for (const a of list) {
    if (!best) {
      best = a
      continue
    }
    const d = score(a) - score(best)
    if (d > 1) best = a
    else if (d >= -1 && tieKeep && a.id === tieKeep.id) best = a
  }
  return best
}

/**
 * 换号策略：纯函数，输入当前盘子，输出"这一轮用谁"。
 * 想换策略只改这里——rotationTarget 只负责状态维护与落库，不参与判断。
 *
 *   入参：{ cfg, usable, current, score, seg, consumed }
 *     usable   当前可用的账号数组（已排除封锁/过期）
 *     current  当前账号（一定在 usable 里）
 *     score(a) 该账号的余量分：min(周剩余, 月剩余)，取不到用量时为 50
 *     seg      本段阈值；consumed 本段已消耗
 *   返回：{ account, reason }  account 必须是 usable 里的一个
 */
const STRATEGIES = {
  // 默认：分段轮转 + 再平衡。既不一撞墙才换，也不每轮都换。
  segment({ cfg, usable, current, score, seg, consumed }) {
    const best = bestOf(usable, score, current)
    const lead = score(best) - score(current)
    const margin = Number(cfg.rebalanceMarginPercent)
    const marginSafe = Number.isFinite(margin) ? margin : 20

    // 别的号领先超过 margin 就直接换，不等段走完：避免贴着 100% 走
    if (lead > marginSafe) return { account: best, reason: 'rebalance' }

    // 段还没走完：留在当前号
    if (consumed < seg) return { account: current, reason: 'hold' }

    // 重置边界保护：本段已停留的时间足够走到下次周重置，就别切
    const resetAt = weeklyResetAt(accountState(current.id).usage?.tiers)
    const baseAt = Date.parse(load().rotation.baselineAt || '')
    const dwell = Number.isFinite(baseAt) ? Date.now() - baseAt : 0
    if (resetAt && resetAt > Date.now() && Date.now() + dwell >= resetAt) {
      return { account: current, reason: 'hold_reset_boundary' }
    }

    return { account: best, reason: best.id === current.id ? 'hold_best' : 'segment' }
  },

  // 顺序：当前号还能用就一直用它，撞满了才换下一个（老版本的行为）
  sequential({ current }) {
    return { account: current, reason: 'hold' }
  },

  // 贪心：永远用余量最多的那个，不做迟滞（切得最勤，换来最大单号余量）
  max({ usable, current, score }) {
    const best = bestOf(usable, score, current)
    return { account: best, reason: best.id === current.id ? 'hold' : 'max' }
  },

  // 先重置的先花：用"月度额度最早重置"的那个号。
  // 道理很简单——下个月先回血的额度，这个月先花掉不会浪费；
  // 反过来把快过期的号晾着，它重置时没花完的部分就作废了。
  resetFirst({ cfg, usable, current, score }) {
    const resetAt = (a) => {
      const t = Date.parse(accountState(a.id).usage?.tiers?.monthly?.resetsAt || '')
      return Number.isFinite(t) ? t : Infinity
    }
    const lead = Number(cfg.resetAdvanceHours)
    const leadSafe = (Number.isFinite(lead) ? lead : 12) * 3600 * 1000
    const cand = usable
      .filter((a) => a.id !== current.id)
      .filter((a) => resetAt(a) + leadSafe < resetAt(current))
      .sort((x, y) => resetAt(x) - resetAt(y) || score(y) - score(x))[0]
    return { account: cand || current, reason: cand ? 'reset_first' : 'hold' }
  },
}

function strategyOf(cfg) {
  return STRATEGIES[cfg.strategy] || STRATEGIES.segment
}

/**
 * 选出本轮该用哪个账号。负责状态维护（基准、锁定、重置重建），
 * 具体判断交给 STRATEGIES 里的策略函数。
 */
function rotationTarget(cfg, maintain = true) {
  const s = load()
  const list = accounts(cfg)
  const segMax = clampSeg(cfg.rotateSegmentPercent)
  if (!list.length) return { account: null, reason: 'no_accounts', seg: segMax, consumed: null }

  const usable = list.filter((a) => !accountState(a.id).blocked)
  if (!usable.length) return { account: null, reason: 'all_blocked', seg: segMax, consumed: null }

  const rot = maintain ? s.rotation : { ...s.rotation }
  const score = (a) => {
    const r = remainPercent(accountState(a.id).usage?.tiers)
    return r === null ? 50 : r
  }

  const current = usable.find((a) => a.id === s.activeAccountId) || null

  // Only establish from real usage. Keep the same decision pass so strategies
  // such as resetFirst can select a better account on the very first request.
  if (current && (rot.activeId !== current.id || typeof rot.baselineRemain !== 'number')) {
    const baseline = remainPercent(accountState(current.id).usage?.tiers)
    if (baseline === null) return { account: current, reason: 'establish', seg: segMax, consumed: 0 }
    rot.activeId = current.id
    rot.baselineRemain = baseline
    rot.baselineAt = new Date().toISOString()
    rot.lastReason = 'establish'
    if (maintain) flush()
  }

  if (!current) {
    // 当前账号被封：从可用集合里挑最优
    return { account: bestOf(usable, score, null), reason: 'no_current', seg: segMax, consumed: null }
  }

  // 手动指定的账号：钉住，不参与分段/再平衡判定。
  // 只有在它被封（上面那一支）或又没有可用额度时才会被换掉——
  // 用户手动切过来就是不想被自动改回去。
  if (rot.pin && rot.pin.id === current.id) {
    return { account: current, reason: 'pinned', seg: segMax, consumed: null }
  }

  const nowRemain = score(current)
  // 周/月重置把额度退回来了：把基准推回当前，负增量不算消耗
  if (nowRemain > rot.baselineRemain + 1) {
    rot.baselineRemain = nowRemain
    rot.baselineAt = new Date().toISOString()
    rot.lastReason = 'reset'
    if (maintain) flush()
  }

  const seg = Math.min(segMax, rot.baselineRemain)
  const consumed = Math.max(0, rot.baselineRemain - nowRemain)

  const out = strategyOf(cfg)({ cfg, usable, current, score, seg, consumed, segMax })
  return { account: out.account, reason: out.reason, seg, consumed }
}

/* ---------------- credentials & usage ---------------- */

async function resolveValue(ctx, ref) {
  if (!ref) return ''
  try {
    const r = await ctx.credentials.resolve(ref)
    return r?.value || ''
  } catch {
    return ''
  }
}

async function fetchUsage(ctx, credentialRef, suppliedKey) {
  const key = suppliedKey ?? await resolveValue(ctx, credentialRef)
  if (!key) return { ok: false, error: 'credential_unavailable' }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 10000)
  try {
    const res = await fetch(USAGE_URL, { headers: { Authorization: `Bearer ${key}` }, signal: ctrl.signal })
    if (!res.ok) return { ok: false, error: `http_${res.status}` }
    const body = await res.json()
    const u = body?.usage ?? body
    const tiers = {}
    for (const k of ['rolling', 'weekly', 'monthly']) {
      const v = u?.[k]
      if (v && Number.isFinite(v.percent)) tiers[k] = { percent: v.percent, resetsAt: v.resetsAt ?? null, status: v.status ?? null }
    }
    return Object.keys(tiers).length ? { ok: true, tiers } : { ok: false, error: 'shape' }
  } catch (e) {
    return { ok: false, error: e?.name === 'AbortError' ? 'timeout' : 'transport' }
  } finally {
    clearTimeout(timer)
  }
}

const exhaustedTiers = (tiers) =>
  Object.entries(tiers).filter(([, v]) => v.percent >= EXHAUSTED_AT).map(([k]) => k)

const maxPercent = (tiers) =>
  Math.max(...Object.values(tiers).map((v) => (typeof v.percent === 'number' ? v.percent : 0)), 0)

function fullyClear(tiers, blocking) {
  if (!Array.isArray(blocking) || blocking.length === 0) return false
  for (const k of blocking) {
    const v = tiers[k]
    if (!v || typeof v.percent !== 'number') return false
    if (v.percent >= EXHAUSTED_AT) return false
  }
  for (const v of Object.values(tiers)) {
    if (typeof v.percent === 'number' && v.percent >= EXHAUSTED_AT) return false
  }
  return true
}

/* ---------------- plugin ---------------- */

export function apply(ctx, config) {
  const base = { ...DEFAULTS, ...(config || {}) }
  const cfg = base
  const keyPool = { ...DEFAULTS.keyPool, ...(base.keyPool || {}) }
  const off = { ...DEFAULTS.official, ...(base.official || {}) }
  const adoptCfg = { ...DEFAULTS.adoptOfficial, ...(base.adoptOfficial || {}) }
  const adoptOn = adoptCfg.enabled !== false
  const adoptProviders = new Set((adoptCfg.providers || []).map((x) => String(x)))
  const adoptModels = new Set((adoptCfg.models || []).map((x) => String(x)))
  runtime.dispose?.()
  let alive = true

  const timers = new Map()
  let usageTimer = null
  const inflight = new Map()
  const disposers = []

  CURRENT = { cfg, ctx }

  const safeRegister = (route) => {
    try {
      const d = ctx.webServer.register(route)
      if (typeof d === 'function') disposers.push(d)
    } catch {
      const s = load()
      s.staleRoute = true
      s.staleRouteAt = new Date().toISOString()
      flush()
      console.warn('[dsh-go-pool-fallback] route already present:', route.path)
    }
  }

  const clearTimers = () => {
    for (const t of timers.values()) clearTimeout(t)
    timers.clear()
    if (usageTimer) {
      clearTimeout(usageTimer)
      usageTimer = null
    }
  }

  const officialReady = () => Boolean(off.provider && off.model)

  const refKey = (r) => String(r).toLowerCase()
  const poolErrors = () => {
    const errors = []
    const slotKey = keyPool.activeCredentialRef ? refKey(keyPool.activeCredentialRef) : ''
    if (keyPool.enabled && !keyPool.activeCredentialRef) errors.push('keyPool.activeCredentialRef 为空')
    const ids = new Set(), refs = new Set()
    for (const a of [...(cfg.accounts || []), ...(load().extraAccounts || [])]) {
      if (!a || typeof a.id !== 'string' || typeof a.credentialRef !== 'string' || !a.id || !a.credentialRef) {
        errors.push('每个账号必须配置 id 与 credentialRef')
        continue
      }
      const id = a.id.toLowerCase()
      const rk = refKey(a.credentialRef)
      if (['__proto__', 'constructor', 'prototype'].includes(id) || ids.has(id)) errors.push(`账号 id 重复或不可用：${a.id}`)
      if (refs.has(rk)) errors.push(`账号 credentialRef 重复：${a.credentialRef}`)
      if (slotKey && rk === slotKey) errors.push(`账号 ${a.id} 直接用了 activeCredentialRef；每个账号必须有独立的 credentialRef`)
      ids.add(id)
      refs.add(rk)
    }
    return errors
  }
  const poolProblems = () => [
    ...poolErrors(),
    ...(!STRATEGIES[cfg.strategy] ? [`strategy=${cfg.strategy} 未知，已回退到 segment`] : []),
  ]
  const writeProblem = () => {
    if (!alive) return 'plugin_disposed'
    if (!cfg.enabled) return 'plugin_disabled'
    if (load().paused) return 'plugin_paused'
    if (cfg.dryRun) return 'dry_run'
    if (!keyPool.enabled) return 'key_pool_disabled'
    if (poolErrors().length) return 'invalid_pool_config'
    return null
  }
  const cancel = new AbortController()
  async function acquireSlot(signal) {
    if (runtime.slotScope.getStore()?.held) throw routingError('GO_POOL_NESTED_CALL', 'Go 池不支持在同一个流中嵌套调用或改写轮转槽。')
    const previous = runtime.slotTail.catch(() => {})
    let release
    const held = new Promise(resolve => { release = resolve })
    runtime.slotTail = previous.then(() => held)
    const combined = signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal
    let abort
    try {
      combined.throwIfAborted()
      await Promise.race([previous, new Promise((_, reject) => {
        abort = () => reject(combined.reason)
        combined.addEventListener('abort', abort, { once: true })
      })])
      combined.throwIfAborted()
      return release
    } catch (e) {
      previous.then(release)
      throw e
    } finally {
      if (abort) combined.removeEventListener('abort', abort)
    }
  }
  const failureOwners = new WeakMap()
  const routingError = (code, message) => Object.assign(new Error(message), { code })
  function reserveOfficial(sid) {
    const s = load()
    const cap = Number(cfg.maxOfficialCallsPerDay) || 0
    if (cap > 0 && (s.totals.officialCallsToday || 0) >= cap) {
      throw routingError('GO_POOL_OFFICIAL_LIMIT', 'Go 池的每日官方调用上限已达到；本次请求未发送。')
    }
    s.totals.officialCallsToday = (s.totals.officialCallsToday || 0) + 1
    s.totals.officialCalls = (s.totals.officialCalls || 0) + 1
    const session = sessionState(sid)
    session.officialCalls = (session.officialCalls || 0) + 1
    flush()
  }

  /** 标记不可用；重复探活失败仍必须更新退避并重新排程。 */
  function markExpired(account, why, probing = false) {
    if (!alive) return
    const ts = accountState(account.id)
    const wasExpired = ts.expired && ts.blockedBy === 'auth'
    const base = Number(cfg.expiredProbeMs) || 1800000
    const cap = Number(cfg.expiredProbeMaxMs) || 21600000
    ts.expired = true
    ts.expiredAt ||= new Date().toISOString()
    ts.expiredBy = why
    ts.blocked = true
    ts.blockedBy = 'auth'
    ts.blockingTiers = []
    if (!wasExpired || probing || !ts.probe.nextAt || ts.probe.nextAt <= Date.now()) {
      const backoff = wasExpired ? Math.min((ts.probe.backoffMs || base) * 2, cap) : base
      ts.probe = { nextAt: Date.now() + backoff, backoffMs: backoff, lastAt: ts.probe?.lastAt ?? null, lastError: why }
    }
    if (!wasExpired) logEvent('expire', { account: account.id, by: why })
    flush()
    scheduleProbe(account)
  }

  function stopProbe(id) {
    if (timers.has(id)) clearTimeout(timers.get(id))
    timers.delete(id)
  }

  function scheduleProbe(account) {
    if (!alive || !cfg.enabled || load().paused) return
    const ts = accountState(account.id)
    if (!ts.blocked || timers.has(account.id)) return
    const rawDelay = Math.max(Number(cfg.probeMinDelayMs) || 5000, (ts.probe.nextAt || 0) - Date.now())
    // Node.js setTimeout overflows past 2^31-1 ms (~24.85d) and clamps to 1ms.
    const delay = Math.min(rawDelay, MAX_TIMEOUT_MS)
    const timer = setTimeout(async () => {
      timers.delete(account.id)
      if (!alive || !cfg.enabled || load().paused || !accounts(cfg).some(a => a.id === account.id && a.credentialRef === account.credentialRef)) return
      const cur = accountState(account.id)
      if (!cur.blocked) return
      if ((cur.probe.nextAt || 0) > Date.now()) {
        scheduleProbe(account)
        return
      }
      try { await startRefresh(account, true) } catch {}
    }, delay)
    timer.unref?.()
    timers.set(account.id, timer)
  }

  function applyUsage(account, u, probing = false) {
    if (!alive) return
    const ts = accountState(account.id)
    if (probing) ts.probe.lastAt = new Date().toISOString()
    if (!u.ok) {
      ts.lastUsageError = u.error
      if (AUTH_ERRORS.has(u.error)) markExpired(account, u.error, probing)
      else if (ts.blocked) {
        const base = ts.expired ? Number(cfg.expiredProbeMs) || 1800000 : Number(cfg.probeInitialMs) || 300000
        const cap = ts.expired ? Number(cfg.expiredProbeMaxMs) || 21600000 : Number(cfg.probeMaxMs) || 1800000
        ts.probe.lastError = u.error
        ts.probe.backoffMs = Math.min((ts.probe.backoffMs || base) * 2, cap)
        ts.probe.nextAt = Date.now() + ts.probe.backoffMs
        stopProbe(account.id)
        scheduleProbe(account)
      }
      flush()
      return
    }
    ts.verified = true
    ts.lastUsageError = null
    ts.usage = { at: Date.now(), tiers: u.tiers }
    const expiredTier = expiredTierOf(u.tiers)
    if (expiredTier) {
      markExpired(account, `status:${expiredTier}`, probing)
      return
    }
    if (ts.expired) {
      ts.expired = false
      ts.expiredAt = null
      ts.expiredBy = null
      ts.blocked = false
      ts.blockedBy = null
      ts.blockingTiers = []
      logEvent('unexpire', { account: account.id, by: probing ? 'probe' : 'usage' })
    }
    const blocking = exhaustedTiers(u.tiers)
    if (blocking.length) {
      const changed = !ts.blocked || String(ts.blockingTiers || '') !== String(blocking)
      if (changed) logEvent('block', { account: account.id, by: 'usage', tiers: blocking })
      ts.blocked = true
      ts.blockedBy = 'usage'
      ts.blockingTiers = blocking
      ts.blockedAt ||= new Date().toISOString()
      const now = Date.now()
      const future = blocking.map(k => Date.parse(u.tiers[k]?.resetsAt || '')).filter(t => Number.isFinite(t) && t > now)
      const base = Number(cfg.probeInitialMs) || 300000
      ts.probe.backoffMs = probing ? Math.min((ts.probe.backoffMs || base) * 2, Number(cfg.probeMaxMs) || 1800000) : (ts.probe.backoffMs || base)
      ts.probe.nextAt = future.length ? Math.min(...future) : now + ts.probe.backoffMs
      ts.probe.lastError = null
      stopProbe(account.id)
      scheduleProbe(account)
    } else if (!ts.blocked || fullyClear(u.tiers, ts.blockingTiers)) {
      if (ts.blocked) logEvent('unblock', { account: account.id, by: probing ? 'probe' : 'usage', tiers: ts.blockingTiers })
      ts.blocked = false
      ts.blockedBy = null
      ts.blockedAt = null
      ts.blockingTiers = []
      ts.probe = { nextAt: 0, backoffMs: null, lastAt: ts.probe.lastAt, lastError: null }
      stopProbe(account.id)
    } else {
      ts.probe.nextAt = Date.now() + (Number(cfg.probeInitialMs) || 300000)
      stopProbe(account.id)
      scheduleProbe(account)
    }
    flush()
  }

  async function refreshAccount(account, probing = false) {
    const key = await resolveValue(ctx, account.credentialRef)
    const u = await fetchUsage(ctx, account.credentialRef, key)
    // Do not apply old-key results to a newly supplied credential or removed account.
    const currentKey = await resolveValue(ctx, account.credentialRef)
    if (!alive || currentKey !== key || !accounts(cfg).some(a => a.id === account.id && a.credentialRef === account.credentialRef)) return { ok: false, error: 'stale_refresh' }
    if (key) {
      const s = load()
      s.totals.usageFetches = (s.totals.usageFetches || 0) + 1
    }
    applyUsage(account, u, probing)
    return u
  }

  function startRefresh(account, probing = false) {
    let p = inflight.get(account.id)
    if (!p) {
      p = refreshAccount(account, probing).finally(() => inflight.delete(account.id))
      inflight.set(account.id, p)
    }
    return p
  }

  async function ensureUsage(account) {
    const ts = accountState(account.id)
    const age = ts.usage ? Date.now() - ts.usage.at : Infinity
    const near = ts.usage ? maxPercent(ts.usage.tiers) >= cfg.usageWarnPercent : false
    if (ts.usage && age < cfg.usageRefreshMinMs && (!near || age < cfg.usageWarnRefreshMs)) return ts.usage
    let timer
    try {
      await Promise.race([startRefresh(account).catch(() => {}), new Promise(resolve => {
        timer = setTimeout(resolve, Number(cfg.usageWaitMs) || 3000)
        timer.unref?.()
      })])
    } finally { clearTimeout(timer) }
    return accountState(account.id).usage
  }

  /** 把 activeCredentialRef 的值切成目标账号的 key；不记录、不回显 key */

  /** 进入新的一段：记下进入时的分数与时间；分段消耗从这一刻开始算 */
  function markSegment(account, reason) {
    const st = load()
    const r = remainPercent(accountState(account.id).usage?.tiers)
    const why = reason || 'auto'
    const prevPin = st.rotation?.pin
    // 手动指定 = 钉住，之后分段/再平衡都不碰它；自动切换一律解钉
    let pin = null
    if (why === 'manual') pin = { id: account.id, at: new Date().toISOString() }
    else if (prevPin && prevPin.id === account.id && (why === 'boot' || why === 'sync')) pin = prevPin
    st.rotation = {
      activeId: account.id,
      // null = 还没有真实用量，等第一次判定（rotationTarget 的 establish）再定段起点
      baselineRemain: r,
      baselineAt: new Date().toISOString(),
      lastReason: why,
      pin,
    }
    flush()
    return st
  }

  async function swapActiveKeyUnlocked(target, origin = 'auto', reason = null) {
    let problem = writeProblem()
    if (problem) return { ok: false, error: problem }
    if (!accounts(cfg).some(a => a.id === target.id && a.credentialRef === target.credentialRef)) return { ok: false, error: 'unknown_account' }
    const ref = keyPool.activeCredentialRef
    const value = await resolveValue(ctx, target.credentialRef)
    if (!value) return { ok: false, error: 'target_credential_unavailable' }
    const current = await resolveValue(ctx, ref)
    problem = writeProblem()
    if (problem) return { ok: false, error: problem }
    const s = load()
    const changedAccount = s.activeAccountId !== target.id
    if (current === value) {
      if (changedAccount || origin === 'manual') markSegment(target, reason || origin)
      s.activeAccountId = target.id
      flush()
      return { ok: true, noop: true, value }
    }
    try {
      await ctx.credentials.set(ref, value)
      if (!alive) return { ok: false, error: 'plugin_disposed' }
      // A changed key on the same account does not erase its segment or manual pin.
      if (changedAccount || origin === 'manual') markSegment(target, reason || origin)
      s.totals.keySwaps = (s.totals.keySwaps || 0) + 1
      const counter = origin === 'manual' ? 'manualKeySwaps' : 'autoKeySwaps'
      s.totals[counter] = (s.totals[counter] || 0) + 1
      s.activeAccountId = target.id
      logEvent('key_swap', { to: target.id, origin })
      flush()
      return { ok: true, value }
    } catch {
      if (!alive) return { ok: false, error: 'plugin_disposed' }
      s.totals.keySwapFailures = (s.totals.keySwapFailures || 0) + 1
      s.lastKeySwapError = 'credential_write_failed'
      flush()
      return { ok: false, error: 'set_failed' }
    }
  }

  async function swapActiveKey(target, origin = 'auto', reason = null, signal) {
    const problem = writeProblem()
    if (problem) return { ok: false, error: problem }
    const release = await acquireSlot(signal)
    try {
      // A queued manual activation may have changed the pin/active account.
      // Re-select only after acquiring the slot; never commit a stale decision.
      const choice = origin === 'manual' ? null : rotationTarget(cfg, reason !== 'sync')
      const actual = choice ? choice.account : target
      if (!actual) return { ok: false, error: 'pool_unavailable' }
      const actualReason = choice && actual.id !== target.id ? choice.reason : reason
      const from = load().activeAccountId
      const result = await swapActiveKeyUnlocked(actual, origin, actualReason)
      // Never expose the in-memory credential snapshot to HTTP callers.
      const { value, ...publicResult } = result
      return { ...publicResult, accountId: actual.id, previousAccountId: from, reason: actualReason }
    } finally { release() }
  }

  /**
   * 槽位漂移自检：轮转槽里的值必须等于当前活动账号的 key。
   * 用户重填 key、或在控制台轮换 key 后，仅凭 activeAccountId 看不出来，
   * 必须比一次真实值，否则请求会带着已撤销的旧 key 去打，直接 401。
   */
  async function syncActiveSlot() {
    const problem = writeProblem()
    if (problem) return { ok: false, error: problem }
    const ref = keyPool.activeCredentialRef
    if (!ref) return { ok: false, error: 'active_credential_ref_missing' }
    const list = accounts(cfg)
    if (list.length === 0) return { ok: true, skipped: true }

    const r = await swapActiveKey(list[0], 'auto', 'sync')
    return { ...r, ...(r.noop ? { inSync: true } : {}) }
  }

  function resumeBlockedProbes() {
    for (const a of accounts(cfg)) {
      if (accountState(a.id).blocked) scheduleProbe(a)
    }
  }

  /**
   * 分段轮转需要所有账号的余量，不能只刷当前账号：
   * 面板关着的时候没人触发 refresh，这里自己按 usageRefreshMinMs 巡一遍。
   * 已封锁的账号交给探针，不重复打。
   */
  function startUsageLoop() {
    if (usageTimer) return
    const schedule = () => {
      if (!alive) return
      const ms = Math.max(15000, Number(cfg.usageRefreshMinMs) || 60000)
      usageTimer = setTimeout(tick, ms)
      usageTimer.unref?.()
    }
    const tick = async () => {
      usageTimer = null
      if (!alive) return
      const st = load()
      if (!cfg.enabled || st.paused) return schedule()
      for (const a of accounts(cfg)) {
        if (!alive) return
        if (accountState(a.id).blocked) continue
        try {
          await ensureUsage(a)
        } catch {}
      }
      schedule()
    }
    schedule()
  }

  /* Route only declared provider/model pairs; all official exits share one cap. */
  ctx.on('agent/request', async (payload, next) => {
    const reqBase = await next()
    const sid = payload?.agent?.id
    if (!sid || !alive || !cfg.enabled || load().paused || cfg.dryRun || !keyPool.enabled) return reqBase
    const onPool = reqBase.provider === cfg.provider && reqBase.model === cfg.model
    const onFallback = officialReady() && reqBase.provider === off.provider && reqBase.model === off.model
    const adoptable = adoptOn && adoptProviders.has(reqBase.provider) && adoptModels.has(reqBase.model)
    if (!onPool && !onFallback && !adoptable) return reqBase
    const session = sessionState(sid)
    if (onFallback && !onPool && !adoptable && !session.ownedByPool) {
      reserveOfficial(sid)
      return reqBase
    }
    if (onPool && !accounts(cfg).length) return reqBase
    const errors = poolErrors()
    if (errors.length) throw routingError('GO_POOL_CONFIG', 'Go 池配置无效；请查看设置页的配置问题。')
    await Promise.all(accounts(cfg).filter(a => !accountState(a.id).blocked).map(a => ensureUsage(a).catch(() => {})))
    if (!alive) throw routingError('GO_POOL_DISPOSED', 'Go 池插件已重新加载；请重试本次请求。')
    if (!cfg.enabled || load().paused || cfg.dryRun) return reqBase
    payload?.signal?.throwIfAborted()
    const s = load()
    const rt = rotationTarget(cfg, false)
    if (rt.account) {
      const reason = onPool || session.ownedByPool ? rt.reason : 'adopt'
      const r = await swapActiveKey(rt.account, 'auto', reason, payload?.signal)
      if (!alive) throw routingError('GO_POOL_DISPOSED', 'Go 池插件已重新加载；请重试本次请求。')
      if (r.ok) {
        const from = r.previousAccountId
        if (from !== r.accountId) {
          s.totals.switches = (s.totals.switches || 0) + 1
          if (r.reason === 'segment' || r.reason === 'rebalance') {
            s.totals.reselections = (s.totals.reselections || 0) + 1
            logEvent('reselect', { from, to: r.accountId, reason: r.reason, seg: rt.seg, consumed: rt.consumed })
          }
        }
        if (!onPool && !session.poolServed && adoptable) {
          session.poolServed = true
          s.totals.adopted = (s.totals.adopted || 0) + 1
          logEvent('adopt', { session: String(sid), account: r.accountId, from: `${reqBase.provider}/${reqBase.model}` })
        }
        if (!onPool && session.ownedByPool) {
          session.ownedByPool = false
          s.totals.switches = (s.totals.switches || 0) + 1
          logEvent('to_pool', { session: String(sid), account: r.accountId, reason: r.reason })
        }
        flush()
        return onPool ? reqBase : { ...reqBase, provider: cfg.provider, model: cfg.model }
      }
      if (onPool) throw routingError('GO_POOL_CREDENTIAL', 'Go 池凭据未能同步；本次请求未发送。')
      if (adoptable) {
        logEvent('adopt_failed', { session: String(sid), from: `${reqBase.provider}/${reqBase.model}`, error: r.error || 'swap_failed' })
        flush()
      }
    }
    if (!onPool) {
      reserveOfficial(sid)
      return reqBase
    }
    if (!officialReady()) throw routingError('GO_POOL_UNAVAILABLE', 'Go 池暂无可用账号，且未配置官方兜底。')
    reserveOfficial(sid)
    session.ownedByPool = true
    s.totals.switches = (s.totals.switches || 0) + 1
    logEvent('to_official', { session: String(sid) })
    flush()
    return { ...reqBase, provider: off.provider, model: off.model }
  })

  /* A shared slot cannot provide per-request credentials without serializing
     the stream. Keep the lock through the full downstream iterator: another
     middleware may yield a synthetic chunk before the adapter reads its key. */
  ctx.on('llm/stream', async function* (options, next) {
    if (!alive && options.provider === cfg.provider && options.model === cfg.model) throw routingError('GO_POOL_DISPOSED', 'Go 池插件已重新加载；请重试本次请求。')
    if (options.provider !== cfg.provider || options.model !== cfg.model || !cfg.enabled || load().paused || cfg.dryRun || !keyPool.enabled || !accounts(cfg).length) {
      yield* next()
      return
    }
    const release = await acquireSlot(options.signal)
    const scope = { held: true }
    let iterator
    let finished = false
    try {
      const problem = writeProblem()
      if (problem) throw routingError('GO_POOL_CONFIG', 'Go 池当前不可写入凭据；本次请求未发送。')
      const fromId = load().activeAccountId
      const rt = rotationTarget(cfg)
      const target = rt.account
      if (!target) throw routingError('GO_POOL_UNAVAILABLE', 'Go 池暂无可用账号；请从下一轮继续。')
      const switching = fromId !== target.id
      const result = await swapActiveKeyUnlocked(target, 'auto', switching ? rt.reason : 'sync')
      if (!result.ok) throw routingError('GO_POOL_CREDENTIAL', 'Go 池凭据未能同步；本次请求未发送。')
      if (switching) {
        const s = load()
        s.totals.switches = (s.totals.switches || 0) + 1
        if (rt.reason === 'segment' || rt.reason === 'rebalance') {
          s.totals.reselections = (s.totals.reselections || 0) + 1
          logEvent('reselect', { from: fromId, to: target.id, reason: rt.reason, seg: rt.seg, consumed: rt.consumed })
        }
        flush()
      }
      options.signal?.throwIfAborted()
      const owner = { account: { id: target.id, credentialRef: target.credentialRef }, value: result.value }
      iterator = runtime.slotScope.run(scope, () => next()[Symbol.asyncIterator]())
      while (true) {
        const item = await runtime.slotScope.run(scope, () => iterator.next())
        if (item.done) { finished = true; break }
        const chunk = item.value
        options.signal?.throwIfAborted()
        const failure = chunk?.type === 'finish' && chunk.reason?.kind === 'error' ? chunk.reason.failure : null
        if (alive && failure && typeof failure === 'object') failureOwners.set(failure, owner)
        yield chunk
      }
    } finally {
      try {
        if (iterator && !finished) await runtime.slotScope.run(scope, () => iterator.return?.())
      } finally { scope.held = false; release() }
    }
  }, { prepend: true })

  ctx.on('agent/request-error', async (payload, next) => {
    const sid = payload?.agent?.id
    const failure = payload?.failure
    if (!sid || !failure || typeof failure !== 'object' || !alive || !cfg.enabled || load().paused || cfg.dryRun || !keyPool.enabled || payload.provider !== cfg.provider) return next()
    const owner = failureOwners.get(failure)
    failureOwners.delete(failure)
    // Never guess from global activeAccountId: another stream may have rotated.
    if (!owner) return next()
    const active = accounts(cfg).find(a => a.id === owner.account.id && a.credentialRef === owner.account.credentialRef)
    if (!active || await resolveValue(ctx, active.credentialRef) !== owner.value || !alive) return next()
    const status = typeof failure.status === 'number' ? failure.status : null
    const auth = status === 401 || status === 403 || failure.code === 'AUTH'
    const quota = status === 402 || failure.code === 'QUOTA_EXCEEDED'
    if (!auth && !quota) return next()
    if (auth) {
      markExpired(active, status ? `http_${status}` : 'AUTH')
    } else {
      const u = await fetchUsage(ctx, active.credentialRef, owner.value)
      const currentKey = await resolveValue(ctx, active.credentialRef)
      if (!alive || currentKey !== owner.value) return next()
      applyUsage(active, u)
      accountState(active.id).lastFailure = {
        at: new Date().toISOString(), status, code: failure.code || null,
        decision: !u.ok ? 'hold_usage_unknown' : exhaustedTiers(u.tiers).length ? 'blocked_usage' : 'hold_not_at_100',
      }
      if (!accountState(active.id).blocked) { flush(); return next() }
    }
    sessionState(sid).needsContinuation = true
    const rt = rotationTarget(cfg)
    if (rt.account && rt.account.id !== active.id) {
      try {
        const r = await swapActiveKey(rt.account, 'auto', auth ? 'expired' : 'exhausted', payload.signal)
        if (r.ok && alive) {
          const s = load()
          s.totals.switches = (s.totals.switches || 0) + 1
          logEvent('to_next', { session: String(sid), from: active.id, to: r.accountId, by: status ? `http_${status}` : failure.code })
        }
      } catch {}
    }
    if (alive) flush()
    return next()
  })

  /* 状态 */
  safeRegister({
    kind: 'exact',
    path: '/dsh-go-pool-fallback/api/v2/state',
    handler: async (req, res) => {
      const c = CURRENT
      if (!c || !alive || c.ctx !== ctx) return send(res, 503, { ok: false, error: 'plugin not ready' })
      if (gate(c.ctx, req, res)) return
      const s = load()
      const problems = poolProblems()
      send(res, 200, {
        ok: true,
        version: PACKAGE_VERSION,
        liveVersion: s.liveVersion ?? null,
        liveBootAt: s.liveBootAt ?? null,
        lastPersistError: runtime.lastPersistError ?? null,
        enabled: c.cfg.enabled,
        dryRun: c.cfg.dryRun,
        paused: s.paused,
        keyPool: { enabled: keyPool.enabled, activeCredentialRef: keyPool.activeCredentialRef || null },
        poolProblems: problems,
        activeAccountId: s.activeAccountId,
        rotation: (() => {
          const rt = rotationTarget(c.cfg, false)
          return {
            activeId: rt.account?.id ?? null,
            reason: rt.reason,
            seg: rt.seg,
            consumed: rt.consumed,
            segmentPercent: clampSeg(c.cfg.rotateSegmentPercent),
            strategy: c.cfg.strategy || 'segment',
          }
        })(),
        activeCredentialRef: keyPool.activeCredentialRef || null,
        accountsEditable: true,
        pool: { provider: c.cfg.provider, model: c.cfg.model },
        official: { provider: off.provider || null, model: off.model || null, ready: officialReady() },
        accounts: accounts(c.cfg).map((a) => {
          const isCfg = (c.cfg.accounts || []).some((x) => x && x.id === a.id)
          const ts = accountState(a.id)
          return {
            id: a.id,
            source: isCfg ? 'config' : 'ui',
            credentialRef: a.credentialRef,
            blocked: ts.blocked,
            blockedBy: ts.blockedBy ?? null,
            blockingTiers: ts.blockingTiers,
            expired: ts.expired === true,
            expiredAt: ts.expiredAt ?? null,
            expiredBy: ts.expiredBy ?? null,
            usage: ts.usage,
            probe: ts.probe,
          }
        }),
        totals: s.totals,
        sessions: s.sessions,
        events: (s.events || []).slice(-30),
        note: 'keySwaps 为改写 activeCredentialRef 的次数；officialCalls 为调用次数不是余额',
      })
    },
  })

  safeRegister({
    kind: 'exact',
    path: '/dsh-go-pool-fallback/api/v2/action',
    handler: async (req, res) => {
      const c = CURRENT
      if (!c || !alive || c.ctx !== ctx) return send(res, 503, { ok: false, error: 'plugin not ready' })
      if (gate(c.ctx, req, res)) return
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'POST only' })
      const parsed = await readJson(req)
      if (!alive) return send(res, 503, { ok: false, error: 'plugin not ready' })
      if (!parsed.ok) return send(res, parsed.status, { ok: false, error: parsed.error })
      const body = parsed.value
      const s = load()
      const action = String(body?.action ?? '')
      const id = body?.accountId != null && body.accountId !== ''
        ? String(body.accountId)
        : (body?.id != null && body.id !== '' ? String(body.id) : null)

      if (action === 'pause') {
        s.paused = true
        clearTimers()
        flush()
        return send(res, 200, { ok: true, paused: true })
      }
      if (action === 'unpause') {
        s.paused = false
        flush()
        resumeBlockedProbes()
        startUsageLoop()
        return send(res, 200, { ok: true, paused: false })
      }
      if (action === 'usage') {
        const a = id ? accounts(c.cfg).find((x) => x.id === id) : accounts(c.cfg)[0]
        if (!a) return send(res, 400, { ok: false, error: 'unknown account' })
        const u = await startRefresh(a)
        return send(res, 200, u.ok ? { ok: true, account: a.id, tiers: u.tiers } : { ok: false, account: a.id, error: u.error })
      }
      if (action === 'addAccount') {
        const name = String(body?.id || '').trim()
        const apiKey = String(body?.apiKey || '').trim()
        if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) return send(res, 400, { ok: false, error: '名称只能含字母数字下划线短横' })
        if (!apiKey) return send(res, 400, { ok: false, error: '缺少 key' })
        if (['tmp', '__proto__', 'constructor', 'prototype'].includes(name.toLowerCase())) return send(res, 400, { ok: false, error: '名称不可用' })
        const ref = 'OPENCODE_GO_KEY_' + name.toUpperCase()
        if (keyPool.activeCredentialRef && refKey(ref) === refKey(keyPool.activeCredentialRef)) {
          return send(res, 400, { ok: false, error: '该名称会与轮转槽冲突，请换一个' })
        }
        const isSameUiAccount = (a) => a.id === name && a.credentialRef === ref && !(c.cfg.accounts || []).some(x => x.id === name)
        const hasCollision = (list) => list.some(a => (a.id.toLowerCase() === name.toLowerCase() || refKey(a.credentialRef) === refKey(ref)) && !isSameUiAccount(a))
        if (hasCollision(accounts(c.cfg))) return send(res, 400, { ok: false, error: '账号名或凭据引用已存在；配置账号请在原配置中更新' })
        let release
        try {
          release = await acquireSlot()
        } catch {
          return send(res, alive ? 500 : 503, { ok: false, error: alive ? 'slot lock failed' : 'plugin not ready' })
        }
        try {
          if (!alive) return send(res, 503, { ok: false, error: 'plugin not ready' })
          // Another addAccount may have completed while this call waited.
          if (hasCollision(accounts(c.cfg))) return send(res, 400, { ok: false, error: '账号名或凭据引用已存在' })
          await c.ctx.credentials.set(ref, apiKey)
          if (!alive) return send(res, 503, { ok: false, error: 'plugin not ready' })
          const st0 = load()
          st0.extraAccounts = (st0.extraAccounts || []).filter(a => a.id !== name)
          st0.extraAccounts.push({ id: name, credentialRef: ref, addedAt: new Date().toISOString() })
          stopProbe(name)
          delete st0.accounts[name]
          flush()
        } catch {
          return send(res, 500, { ok: false, error: '写入凭据失败' })
        } finally { release() }
        // 若这是当前活动账号（或还没有活动账号），立即把它写进轮转槽，
        // 否则请求仍会带着旧 key 出去
        try {
          const synced = await syncActiveSlot()
          return send(res, 200, { ok: true, id: name, credentialRef: ref, slotSynced: synced.ok })
        } catch {
          return send(res, 200, { ok: true, id: name, credentialRef: ref, slotSynced: false })
        }
      }
      if (action === 'removeAccount') {
        const name = String(body?.id ?? body?.accountId ?? '')
        let release
        try {
          release = await acquireSlot()
        } catch {
          return send(res, alive ? 500 : 503, { ok: false, error: alive ? 'slot lock failed' : 'plugin not ready' })
        }
        let needResync = false
        let slotCleared = false
        try {
          if (!alive) return send(res, 503, { ok: false, error: 'plugin not ready' })
          const st0 = load()
          const target = (st0.extraAccounts || []).find((a) => a.id === name)
          st0.extraAccounts = (st0.extraAccounts || []).filter((a) => a.id !== name)
          stopProbe(name)
          const remaining = accounts(c.cfg)
          const stillExists = remaining.some((a) => a.id === name)
          if (!stillExists) {
            delete st0.accounts[name]
            const wasActive = st0.activeAccountId === name
            if (wasActive) st0.activeAccountId = null
            if (st0.rotation?.pin?.id === name) st0.rotation.pin = null
            if (st0.rotation?.activeId === name) {
              st0.rotation = { activeId: null, baselineRemain: null, baselineAt: null, lastReason: 'removed', pin: null }
            }
            if (wasActive && remaining.length > 0) {
              needResync = true
            } else if (wasActive && remaining.length === 0 && target?.credentialRef && !writeProblem() && keyPool.activeCredentialRef) {
              const removedKey = await resolveValue(c.ctx, target.credentialRef)
              const slotKey = await resolveValue(c.ctx, keyPool.activeCredentialRef)
              if (removedKey && slotKey === removedKey) {
                try {
                  await c.ctx.credentials.set(keyPool.activeCredentialRef, '')
                  slotCleared = true
                } catch {}
              }
            }
          }
          flush()
        } finally { release() }
        if (needResync && alive) {
          try {
            const synced = await syncActiveSlot()
            return send(res, 200, { ok: true, removed: name, slotSynced: synced.ok })
          } catch {
            return send(res, 200, { ok: true, removed: name, slotSynced: false })
          }
        }
        return send(res, 200, { ok: true, removed: name, ...(slotCleared ? { slotCleared: true } : {}) })
      }
      if (action === 'activate' || action === 'swap') {
        const a = id ? accounts(c.cfg).find((x) => x.id === id) : null
        if (!a) return send(res, 400, { ok: false, error: 'unknown account' })
        try {
          const r = await swapActiveKey(a, 'manual')
          return send(res, r.ok ? 200 : 400, { ok: r.ok, account: a.id, ...(r.error ? { error: r.error } : {}) })
        } catch {
          return send(res, alive ? 500 : 503, { ok: false, error: alive ? 'swap failed' : 'plugin not ready' })
        }
      }
      if (action === 'refresh') {
        const list = accounts(c.cfg)
        const out = await Promise.all(list.map(async a => ({ id: a.id, ...await startRefresh(a) })))
        flush()
        try {
          const slot = await syncActiveSlot()
          return send(res, 200, { ok: true, accounts: out, slot: { ok: slot.ok, ...(slot.inSync ? { inSync: true } : {}) } })
        } catch {
          return send(res, alive ? 200 : 503, alive ? { ok: true, accounts: out, slot: { ok: false } } : { ok: false, error: 'plugin not ready' })
        }
      }
      if (action === 'unblock') {
        if (!alive) return send(res, 503, { ok: false, error: 'plugin not ready' })
        if (id !== null && !Object.hasOwn(s.accounts, id)) {
          return send(res, 400, { ok: false, error: 'unknown account' })
        }
        const ids = id !== null ? [id] : Object.keys(s.accounts)
        let count = 0
        for (const k of ids) {
          if (!Object.hasOwn(s.accounts, k)) continue
          const acc = s.accounts[k]
          if (!acc || typeof acc !== 'object') continue
          const wasUnavailable = Boolean(acc.blocked || acc.expired)
          acc.blocked = false
          acc.blockedBy = null
          acc.blockedAt = null
          acc.blockingTiers = []
          acc.expired = false
          acc.expiredAt = null
          acc.expiredBy = null
          acc.probe = { nextAt: 0, backoffMs: null, lastAt: acc.probe?.lastAt ?? null, lastError: null }
          stopProbe(k)
          if (wasUnavailable) {
            logEvent('unblock', { account: k, by: 'manual' })
            count++
          }
        }
        flush()
        return send(res, 200, { ok: true, unblocked: id || 'all', count })
      }
      return send(res, 400, { ok: false, error: `unknown action: ${action}` })
    },
  })

  const dispose = () => {
    if (!alive) return
    alive = false
    cancel.abort(new Error('Go pool plugin disposed'))
    clearTimers()
    for (const d of disposers) {
      try { d() } catch {}
    }
    if (CURRENT?.ctx === ctx) CURRENT = null
    if (runtime.dispose === dispose) {
      runtime.dispose = null
      if (runtime.flushTimer) clearTimeout(runtime.flushTimer)
      runtime.flushTimer = null
      persist()
    }
  }
  runtime.dispose = dispose
  ctx.effect(() => dispose)

  try {
    const s0 = load()
    s0.bootAt = new Date().toISOString()
    s0.liveVersion = LIVE_VERSION
    s0.liveBootAt = s0.bootAt
    s0.staleRoute = false
    if (!s0.activeAccountId) {
      const first = accounts(cfg)[0]
      s0.activeAccountId = first ? first.id : null
    }
    const cur0 = accounts(cfg).find((a) => a.id === s0.activeAccountId)
    if (cur0 && (!s0.rotation || s0.rotation.activeId !== cur0.id)) markSegment(cur0, 'boot')
    flush()
  } catch {}

  try {
    resumeBlockedProbes()
  } catch {}

  try {
    startUsageLoop()
  } catch {}

  try {
    syncActiveSlot().catch(() => {})
  } catch {}
}

/* ---------------- helpers ---------------- */

function gate(ctx, req, res) {
  try {
    const conn = ctx.get('connection') || ctx.connection
    if (!conn || typeof conn.requestRejection !== 'function') {
      send(res, 503, { ok: false, error: 'trust fence unavailable' })
      return true
    }
    const r = conn.requestRejection(req)
    if (r === undefined || r === null || r === false) return false
    send(res, typeof r === 'number' ? r : (r?.status ?? 403), {
      ok: false,
      error: typeof r === 'string' ? r : (r?.message ?? 'rejected'),
    })
    return true
  } catch {
    send(res, 403, { ok: false, error: 'rejected' })
    return true
  }
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(obj))
}

function readJson(req, limit = 8192) {
  return new Promise((resolve) => {
    let n = 0
    let done = false
    const finish = (result) => {
      if (done) return
      done = true
      resolve(result)
    }
    const chunks = []
    req.on('data', (c) => {
      n += c.length
      if (n > limit) {
        req.destroy()
        finish({ ok: false, status: 413, error: 'request body too large' })
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          finish({ ok: false, status: 400, error: 'invalid json object' })
          return
        }
        finish({ ok: true, value })
      } catch {
        finish({ ok: false, status: 400, error: 'invalid json' })
      }
    })
    req.on('error', () => finish({ ok: false, status: 400, error: 'read error' }))
  })
}
