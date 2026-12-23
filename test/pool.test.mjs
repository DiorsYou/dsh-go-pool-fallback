/**
 * v0.14 分段轮转+ 池兜底 离线用例
 *
 * 分数 = min(周剩余, 月剩余)；段阈值 = min(rotateSegmentPercent=50, 进段时的分数)
 *  1  全部充足：不换 key，段基准 = 100
 *  2  段内消耗 40/50：不切
 *  3  段满 55/50：重选到余量最高的账号，记 reselect
 *  4  新段从"进入时的分数"起算：45/50 不切
 *  5  别人更优但在段内：不切
 *  6  段满且自己不是最优：切走
 *  7  进入时余量低（45）→ 基准就是 45，不是 100
 *  8  周重置把分数涨回来：重建基准，不切
 *  9  平局保留当前（b 与 a 同分，仍留在 a）
 * 10  当前账号被封：切到下一个
 * 11  全池封锁 → 官方
 * 12  反复刷新不重复记 block 事件
 * 13  重置后自动回池
 * 14  配置自检：多账号共用 activeCredentialRef 会被报告
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gofb-pool-'))
process.env.USERPROFILE = TMP
process.env.HOME = TMP
const STATE_PATH = path.join(TMP, '.dsh', 'dsh-go-pool-fallback', 'state.json')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function readState() {
  await sleep(150)
  for (let i = 0; i < 60; i++) {
    try {
      return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'))
    } catch {
      await sleep(20)
    }
  }
  throw new Error('state.json 未生成')
}

// 每个账号的用量档位（百分比）
const usage = {
  ka: { rolling: 0, weekly: 0, monthly: 0 },
  kb: { rolling: 0, weekly: 0, monthly: 0 },
  kc: { rolling: 0, weekly: 0, monthly: 0 },
}
const store = {
  OPENCODE_GO_KEY_A: 'ka',
  OPENCODE_GO_KEY_B: 'kb',
  OPENCODE_GO_KEY_C: 'kc',
  OPENCODE_GO_API_KEY: 'ka',
}

// resetsAt 落在过去：探针立刻重试，同时不会触发"重置边界保护"
const tier = (v, rst) => ({ percent: v, resetsAt: rst || '2020-01-01T00:00:00Z' })
const usage2 = {}
global.fetch = async (_url, opts) => {
  const key = String(opts?.headers?.Authorization || '').replace(/^Bearer\s+/, '')
  const u = usage[key] || usage2[key] || { rolling: 0, weekly: 0, monthly: 0 }
  await sleep(2)
  if (u === 'expired') return { ok: false, status: 401, json: async () => ({}) }
  return {
    ok: true,
    status: 200,
    json: async () => ({ usage: { rolling: tier(u.rolling), weekly: tier(u.weekly), monthly: tier(u.monthly, u.monthlyReset) } }),
  }
}

const mod = await import('../index.js')
const handlers = {}
const routes = {}
const fakeCtx = {
  on: (n, f) => (handlers[n] = f),
  effect: (f) => f(),
  get: () => undefined,
  credentials: {
    resolve: async (ref) => (store[ref] ? { value: store[ref], source: 'test' } : undefined),
    set: async (ref, value) => {
      store[ref] = value
    },
  },
  webServer: { register: (r) => { routes[r.path] = r.handler; return () => {} } },
}

mod.apply(fakeCtx, {
  enabled: true,
  dryRun: false,
  provider: 'opencode-go',
  model: 'deepseek-v4.1-flash',
  keyPool: { enabled: true, activeCredentialRef: 'OPENCODE_GO_API_KEY' },
  accounts: [
    { id: 'acct-a', credentialRef: 'OPENCODE_GO_KEY_A' },
    { id: 'acct-b', credentialRef: 'OPENCODE_GO_KEY_B' },
    { id: 'acct-c', credentialRef: 'OPENCODE_GO_KEY_C' },
  ],
  official: { provider: 'deepseek-official', model: 'deepseek-flash' },
  usageRefreshMinMs: 60,
  usageWarnPercent: 85,
  usageWarnRefreshMs: 10,
  usageWaitMs: 800,
  rotateSegmentPercent: 50,
  rebalanceMarginPercent: 100, // 本节只测分段节奏，关掉再平衡
  probeInitialMs: 15,
  probeMaxMs: 30,
  probeMinDelayMs: 10,
})

const pool = async () => ({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
const off = async () => ({ provider: 'deepseek-official', model: 'deepseek-flash' })
const req = (sid, base) => handlers['agent/request']({ agent: { id: sid } }, base)
const active = () => store.OPENCODE_GO_API_KEY

let fail = 0
const check = (n, c, e = '') => {
  console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? '  ' + e : ''}`)
  if (!c) fail++
}

/* 1 */
await req('s1', pool)
await sleep(200)
let st = await readState()
check('1 充足时不换 key', active() === 'ka', `active=${active()}`)
check('1 段基准 = 100', st.rotation?.activeId === 'acct-a' && st.rotation?.baselineRemain === 100, JSON.stringify(st.rotation))

/* 2 */
usage.ka.weekly = 40
await sleep(120)
let r = await req('s1', pool)
await sleep(80)
check('2 段内消耗 40/50 不切', active() === 'ka', `active=${active()}`)

/* 3 */
usage.ka.weekly = 55
await sleep(120)
r = await req('s1', pool)
await sleep(80)
st = await readState()
check('3 段满 → 切到余量最高的账号', active() === 'kb', `active=${active()}`)
check('3 记了 reselect', st.totals?.reselections === 1, `reselections=${st.totals?.reselections}`)
check('3 新段基准 = 进入时的分数', st.rotation?.activeId === 'acct-b' && st.rotation?.baselineRemain === 100, JSON.stringify(st.rotation))
check('3 provider 仍是池', r.provider === 'opencode-go', r.provider)

/* 4 */
usage.kb.weekly = 45
await sleep(120)
await req('s1', pool)
await sleep(80)
check('4 新段 45/50 不切', active() === 'kb', `active=${active()}`)

/* 5 */
check('5 别人更优但在段内仍不切（c 仍 100）', usage.kc.weekly === 0 && active() === 'kb', `active=${active()}`)

/* 6 */
usage.kb.weekly = 60
await sleep(120)
await req('s1', pool)
await sleep(80)
st = await readState()
check('6 段满且自己不是最优 → 切到 c', active() === 'kc', `active=${active()}`)
check('6 reselect 计数 +1', st.totals?.reselections === 2, `reselections=${st.totals?.reselections}`)

/* 7 */
usage.kc.weekly = 60
await sleep(120)
await req('s1', pool)
await sleep(80)
st = await readState()
check('7 进入时余量 45 → 基准就是 45', active() === 'ka' && st.rotation?.baselineRemain === 45, `active=${active()} rot=${JSON.stringify(st.rotation)}`)

/* 8 */
usage.ka.weekly = 0
await sleep(120)
await req('s1', pool)
await sleep(80)
st = await readState()
check('8 周重置 → 基准重建为 100，账号不动', st.rotation?.baselineRemain === 100 && active() === 'ka', `rot=${JSON.stringify(st.rotation)}`)

/* 9 */
usage.ka.weekly = 55
usage.kb.weekly = 55
await sleep(120)
const before9 = (await readState()).totals?.reselections
await req('s1', pool)
await sleep(80)
st = await readState()
check('9 与 b 同分（45）→ 平局保留当前 a', active() === 'ka' && st.totals?.reselections === before9, `active=${active()} ${before9}→${st.totals?.reselections}`)

/* 10 */
usage.ka.weekly = 100
await sleep(120)
await req('s1', pool)
await sleep(80)
st = await readState()
check('10 当前账号被封 → 切换', active() === 'kb', `active=${active()}`)
check('10 a 标记 blocked', st.accounts['acct-a']?.blocked === true, JSON.stringify(st.accounts['acct-a']))

/* 11 */
usage.kb.weekly = 100
usage.kc.weekly = 100
await sleep(120)
r = await req('s1', pool)
await sleep(80)
st = await readState()
check('11 全池封锁 → 切官方', r.provider === 'deepseek-official' && r.model === 'deepseek-flash', `${r.provider}/${r.model}`)
check('11 三个账号都 blocked', ['acct-a', 'acct-b', 'acct-c'].every((k) => st.accounts[k]?.blocked === true), JSON.stringify(Object.keys(st.accounts)))

/* 12 */
await sleep(200)
st = await readState()
const blockEvents = (st.events || []).filter((e) => e.type === 'block' && e.account === 'acct-a').length
check('12 反复刷新不重复记 block', blockEvents === 1, `count=${blockEvents}`)

/* 13 */
usage.ka.weekly = 0
await sleep(300)
r = await req('s1', off)
await sleep(120)
st = await readState()
check('13 重置后 owned 会话自动回池', r.provider === 'opencode-go', r.provider)
check('13 active 切回 a', active() === 'ka', `active=${active()}`)
check('13 a 已解封', st.accounts['acct-a']?.blocked === false, JSON.stringify(st.accounts['acct-a']))

/* 14 */
const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
check('14 配置自检存在', src.includes('poolProblems') && src.includes('activeCredentialRef 为空'))

/* 状态接口至少注册上了 */
check('14 路由已注册', !!routes['/dsh-go-pool-fallback/api/v2/state'] && !!routes['/dsh-go-pool-fallback/api/v2/action'])

/* 15 再平衡：别的账号领先超过 margin 就立刻换，不等段走完（独立实例 + 独立 state 目录） */
const TMP2 = fs.mkdtempSync(path.join(os.tmpdir(), 'gofb-rebal-'))
process.env.USERPROFILE = TMP2
process.env.HOME = TMP2
const store2 = { OPENCODE_GO_KEY_D: 'kd', OPENCODE_GO_KEY_E: 'ke', OPENCODE_GO_API_KEY: 'kd' }
usage2.kd = { rolling: 0, weekly: 0, monthly: 0 }
usage2.ke = { rolling: 0, weekly: 0, monthly: 0 }
const h2 = {}
const mod2 = await import('../index.js?rebal')
mod2.apply(
  {
    on: (n, f) => (h2[n] = f),
    effect: (f) => f(),
    get: () => undefined,
    credentials: {
      resolve: async (ref) => (store2[ref] ? { value: store2[ref], source: 'test' } : undefined),
      set: async (ref, value) => {
        store2[ref] = value
      },
    },
    webServer: { register: () => () => {} },
  },
  {
    enabled: true,
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    keyPool: { enabled: true, activeCredentialRef: 'OPENCODE_GO_API_KEY' },
    accounts: [
      { id: 'd', credentialRef: 'OPENCODE_GO_KEY_D' },
      { id: 'e', credentialRef: 'OPENCODE_GO_KEY_E' },
    ],
    official: { provider: 'deepseek-official', model: 'deepseek-flash' },
    usageRefreshMinMs: 60,
    usageWarnPercent: 85,
    usageWarnRefreshMs: 10,
    usageWaitMs: 800,
    rotateSegmentPercent: 50,
    rebalanceMarginPercent: 20,
    probeInitialMs: 15,
    probeMaxMs: 30,
    probeMinDelayMs: 10,
  },
)
const req2 = (sid) => h2['agent/request']({ agent: { id: sid } }, pool)
await req2('r1')
await sleep(120)
check('15 起步两个号都满，不切', store2.OPENCODE_GO_API_KEY === 'kd', `active=${store2.OPENCODE_GO_API_KEY}`)
// d 消耗 25 点（远小于段阈值 50），但 e 领先 25 > margin 20 → 应立刻切
usage2.kd.weekly = 25
await sleep(120)
await req2('r1')
await sleep(80)
check('15 领先 25 > 20 → 立刻再平衡', store2.OPENCODE_GO_API_KEY === 'ke', `active=${store2.OPENCODE_GO_API_KEY}`)
const st2 = JSON.parse(fs.readFileSync(path.join(TMP2, '.dsh', 'dsh-go-pool-fallback', 'state.json'), 'utf8'))
const reb = (st2.events || []).filter((e) => e.type === 'reselect' && e.to === 'e')
check('15 记了 reselect', reb.length === 1, JSON.stringify(st2.events?.slice(-3)))
check('15 新段基准 = 100', st2.rotation?.activeId === 'e' && st2.rotation?.baselineRemain === 100, JSON.stringify(st2.rotation))

/* 16 接管官方通道：程序化入口钉在 deepseek-account 的会话，自动改走订阅池 */
const officialBase = async () => ({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' })
const r16 = await h2['agent/request']({ agent: { id: 'claude-driven' } }, officialBase)
await sleep(120)
check('16 官方通道被接管进池', r16.provider === 'opencode-go' && r16.model === 'deepseek-v4.1-flash', `${r16.provider}/${r16.model}`)
check('16 推理档位保留', r16.reasoningEffort === 'high', String(r16.reasoningEffort))
const st16 = JSON.parse(fs.readFileSync(path.join(TMP2, '.dsh', 'dsh-go-pool-fallback', 'state.json'), 'utf8'))
check('16 记了 adopt 事件', (st16.events || []).filter((e) => e.type === 'adopt').length === 1, JSON.stringify(st16.events?.slice(-2)))
check('16 adopted 计数 = 1', st16.totals?.adopted === 1, String(st16.totals?.adopted))

/* 17 全池封锁时接管失效：留在官方，不硬切 */
usage2.kd.weekly = 100
usage2.ke.weekly = 100
await sleep(120)
await req2('r1')
await sleep(80)
const r17 = await h2['agent/request']({ agent: { id: 'claude-driven' } }, officialBase)
await sleep(80)
check('17 池子耗尽时留在官方', r17.provider === 'deepseek-account', r17.provider)

/* 18 手动锁定：手动设为当前的账号，不会被再平衡改回去；只有它被封才换 */
const TMP3 = fs.mkdtempSync(path.join(os.tmpdir(), 'gofb-pin-'))
process.env.USERPROFILE = TMP3
process.env.HOME = TMP3
const dir3 = path.join(TMP3, '.dsh', 'dsh-go-pool-fallback')
fs.mkdirSync(dir3, { recursive: true })
const nowIso = new Date().toISOString()
fs.writeFileSync(
  path.join(dir3, 'state.json'),
  JSON.stringify({
    version: 16,
    paused: false,
    activeAccountId: 'd',
    rotation: { activeId: 'd', baselineRemain: 40, baselineAt: nowIso, lastReason: 'manual', pin: { id: 'd', at: nowIso } },
    extraAccounts: [],
    events: [],
    accounts: {},
    sessions: {},
    totals: { switches: 0, keySwaps: 0, reselections: 0, officialCalls: 0, officialCallsToday: 0, usageFetches: 0, day: '2026-11-26' },
  }),
  'utf8',
)
// d 只剩 40，e 满额 100：差 60 远超再平衡门槛 20，正常情况下会被切走
usage2.kd = { rolling: 0, weekly: 60, monthly: 0 }
usage2.ke = { rolling: 0, weekly: 0, monthly: 0 }
const store3 = { OPENCODE_GO_KEY_D: 'kd', OPENCODE_GO_KEY_E: 'ke', OPENCODE_GO_API_KEY: 'kd' }
const h3 = {}
const mod3 = await import('../index.js?pin')
mod3.apply(
  {
    on: (n, f) => (h3[n] = f),
    effect: (f) => f(),
    get: () => undefined,
    credentials: {
      resolve: async (ref) => (store3[ref] ? { value: store3[ref], source: 'test' } : undefined),
      set: async (ref, value) => {
        store3[ref] = value
      },
    },
    webServer: { register: () => () => {} },
  },
  {
    enabled: true,
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    keyPool: { enabled: true, activeCredentialRef: 'OPENCODE_GO_API_KEY' },
    accounts: [
      { id: 'd', credentialRef: 'OPENCODE_GO_KEY_D' },
      { id: 'e', credentialRef: 'OPENCODE_GO_KEY_E' },
    ],
    official: { provider: 'deepseek-official', model: 'deepseek-flash' },
    usageRefreshMinMs: 60,
    usageWarnPercent: 85,
    usageWarnRefreshMs: 10,
    usageWaitMs: 800,
    rotateSegmentPercent: 50,
    rebalanceMarginPercent: 20,
    probeInitialMs: 15,
    probeMaxMs: 30,
    probeMinDelayMs: 10,
  },
)
await sleep(150)
await h3['agent/request']({ agent: { id: 'p1' } }, pool)
await sleep(100)
check('18 手动锁定的号不被再平衡改回去', store3.OPENCODE_GO_API_KEY === 'kd', `active=${store3.OPENCODE_GO_API_KEY}`)
let st3 = JSON.parse(fs.readFileSync(path.join(dir3, 'state.json'), 'utf8'))
check('18 pin 还在', st3.rotation?.pin?.id === 'd', JSON.stringify(st3.rotation))
// 锁定的号撞满 → 必须换走，并且解钉
usage2.kd.weekly = 100
await sleep(120)
await h3['agent/request']({ agent: { id: 'p1' } }, pool)
await sleep(100)
st3 = JSON.parse(fs.readFileSync(path.join(dir3, 'state.json'), 'utf8'))
check('18 锁定的号被封时才切换', store3.OPENCODE_GO_API_KEY === 'ke', `active=${store3.OPENCODE_GO_API_KEY}`)
check('18 自动切换后解钉', st3.rotation?.pin == null && st3.activeAccountId === 'e', JSON.stringify(st3.rotation))

/* 19 订阅到期（usage 401）→ 标记已过期 + 自动换到最优账号 */
usage2.kd = { rolling: 0, weekly: 0, monthly: 0 }
usage2.ke = 'expired'
await sleep(150)
await h3['agent/request']({ agent: { id: 'p1' } }, pool)
await sleep(200)
st3 = JSON.parse(fs.readFileSync(path.join(dir3, 'state.json'), 'utf8'))
check('19 到期的号标记为已过期', st3.accounts.e?.expired === true, String(st3.accounts.e?.expiredBy))
check('19 自动切到可用账号', store3.OPENCODE_GO_API_KEY === 'kd', `active=${store3.OPENCODE_GO_API_KEY}`)
check('19 记了 expire 事件', (st3.events || []).some((e) => e.type === 'expire' && e.account === 'e'), JSON.stringify(st3.events?.slice(-2)))

/* 20 请求侧 401 → 同样标记（不靠用量轮询） */
const failure20 = { code: 'AUTH', message: '401 invalid credential', status: 401 }
for await (const _chunk of h3['llm/stream'](
  { provider: 'opencode-go', model: 'deepseek-v4.1-flash', sessionId: 'p1' },
  async function* () { yield { type: 'finish', reason: { kind: 'error', failure: failure20 } } },
)) {}
await h3['agent/request-error']({ agent: { id: 'p1' }, provider: 'opencode-go', failure: failure20 }, async () => undefined)
await sleep(150)
st3 = JSON.parse(fs.readFileSync(path.join(dir3, 'state.json'), 'utf8'))
check('20 请求 401 也标记已过期', st3.accounts.d?.expired === true, String(st3.accounts.d?.expiredBy))
check('20 需要续话', st3.sessions?.p1?.needsContinuation === true, JSON.stringify(st3.sessions?.p1))

/* 21 全部到期 → 官方兜底，不硬切 */
const r21 = await h3['agent/request']({ agent: { id: 'p1' } }, pool)
check('21 全部到期 → 切官方', r21.provider === 'deepseek-official', r21.provider)

/* 22 策略可替换：sequential = 当前号还能用就不换，哪怕别的号余量多得多 */
const TMP4 = fs.mkdtempSync(path.join(os.tmpdir(), 'gofb-seq-'))
process.env.USERPROFILE = TMP4
process.env.HOME = TMP4
usage2.kd = { rolling: 0, weekly: 60, monthly: 0 }
usage2.ke = { rolling: 0, weekly: 0, monthly: 0 }
const store4 = { OPENCODE_GO_KEY_D: 'kd', OPENCODE_GO_KEY_E: 'ke', OPENCODE_GO_API_KEY: 'kd' }
const h4 = {}
const mod4 = await import('../index.js?seq')
mod4.apply(
  {
    on: (n, f) => (h4[n] = f),
    effect: (f) => f(),
    get: () => undefined,
    credentials: {
      resolve: async (ref) => (store4[ref] ? { value: store4[ref], source: 'test' } : undefined),
      set: async (ref, value) => {
        store4[ref] = value
      },
    },
    webServer: { register: () => () => {} },
  },
  {
    enabled: true,
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    keyPool: { enabled: true, activeCredentialRef: 'OPENCODE_GO_API_KEY' },
    accounts: [
      { id: 'd', credentialRef: 'OPENCODE_GO_KEY_D' },
      { id: 'e', credentialRef: 'OPENCODE_GO_KEY_E' },
    ],
    official: { provider: 'deepseek-official', model: 'deepseek-flash' },
    usageRefreshMinMs: 60,
    usageWarnPercent: 85,
    usageWarnRefreshMs: 10,
    usageWaitMs: 800,
    strategy: 'sequential',
    rebalanceMarginPercent: 20,
    probeInitialMs: 15,
    probeMaxMs: 30,
    probeMinDelayMs: 10,
  },
)
await sleep(150)
await h4['agent/request']({ agent: { id: 'q1' } }, pool)
await sleep(100)
check('22 sequential：余量差 60 也不换', store4.OPENCODE_GO_API_KEY === 'kd', `active=${store4.OPENCODE_GO_API_KEY}`)
usage2.kd.weekly = 100
await sleep(120)
await h4['agent/request']({ agent: { id: 'q1' } }, pool)
await sleep(100)
check('22 sequential：撞满才换下一个', store4.OPENCODE_GO_API_KEY === 'ke', `active=${store4.OPENCODE_GO_API_KEY}`)

/* 23 策略 resetFirst：用"月度额度最早重置"的那个号 */
const TMP5 = fs.mkdtempSync(path.join(os.tmpdir(), 'gofb-reset-'))
process.env.USERPROFILE = TMP5
process.env.HOME = TMP5
const day = 24 * 3600 * 1000
usage2.kd = { rolling: 0, weekly: 0, monthly: 0, monthlyReset: new Date(Date.now() + 20 * day).toISOString() }
usage2.ke = { rolling: 0, weekly: 0, monthly: 0, monthlyReset: new Date(Date.now() + 2 * day).toISOString() }
const store5 = { OPENCODE_GO_KEY_D: 'kd', OPENCODE_GO_KEY_E: 'ke', OPENCODE_GO_API_KEY: 'kd' }
const h5 = {}
const mod5 = await import('../index.js?reset')
mod5.apply(
  {
    on: (n, f) => (h5[n] = f),
    effect: (f) => f(),
    get: () => undefined,
    credentials: {
      resolve: async (ref) => (store5[ref] ? { value: store5[ref], source: 'test' } : undefined),
      set: async (ref, value) => {
        store5[ref] = value
      },
    },
    webServer: { register: () => () => {} },
  },
  {
    enabled: true,
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    keyPool: { enabled: true, activeCredentialRef: 'OPENCODE_GO_API_KEY' },
    accounts: [
      { id: 'd', credentialRef: 'OPENCODE_GO_KEY_D' },
      { id: 'e', credentialRef: 'OPENCODE_GO_KEY_E' },
    ],
    official: { provider: 'deepseek-official', model: 'deepseek-flash' },
    usageRefreshMinMs: 60,
    usageWarnPercent: 85,
    usageWarnRefreshMs: 10,
    usageWaitMs: 800,
    strategy: 'resetFirst',
    resetAdvanceHours: 12,
    probeInitialMs: 15,
    probeMaxMs: 30,
    probeMinDelayMs: 10,
  },
)
await sleep(150)
await h5['agent/request']({ agent: { id: 'z1' } }, pool)
await sleep(120)
check('23 resetFirst：切到 2 天后重置的号', store5.OPENCODE_GO_API_KEY === 'ke', `active=${store5.OPENCODE_GO_API_KEY}`)
usage2.kd.monthlyReset = new Date(Date.now() + 1 * day).toISOString()
await sleep(150)
await h5['agent/request']({ agent: { id: 'z1' } }, pool)
await sleep(120)
check('23 resetFirst：谁先重置就切回谁', store5.OPENCODE_GO_API_KEY === 'kd', `active=${store5.OPENCODE_GO_API_KEY}`)

console.log(fail === 0 ? '\nALL PASS' : `\n${fail} FAILED`)
fs.rmSync(TMP, { recursive: true, force: true })
fs.rmSync(TMP2, { recursive: true, force: true })
fs.rmSync(TMP3, { recursive: true, force: true })
fs.rmSync(TMP4, { recursive: true, force: true })
fs.rmSync(TMP5, { recursive: true, force: true })
process.exit(fail === 0 ? 0 : 1)
