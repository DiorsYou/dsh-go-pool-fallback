import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'

// Each harness owns an isolated module, credentials, HOME, and usage response.
// Tests run sequentially because fetch and process.env are process globals.
const POOL = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }
const OFFICIAL = { provider: 'deepseek-official', model: 'deepseek-flash' }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let instance = 0

async function until(predicate, message, timeout = 1000) {
  const deadline = Date.now() + timeout
  do {
    if (await predicate()) return
    await sleep(5)
  } while (Date.now() < deadline)
  assert.fail(message)
}

async function harness(options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pool-regression-'))
  const previous = { home: process.env.HOME, profile: process.env.USERPROFILE, fetch: globalThis.fetch }
  process.env.HOME = home
  process.env.USERPROFILE = home
  const store = { A: 'fake-a', B: 'fake-b', SLOT: 'fake-a', ...options.store }
  const writes = []
  const handlers = new Map(), routes = new Map(), cleanups = []
  const usage = { status: 200, percent: 0, tierStatus: 'ok', ...options.usage }
  let fetches = 0
  globalThis.fetch = async () => {
    fetches++
    return {
      ok: usage.status === 200,
      status: usage.status,
      json: async () => ({ usage: {
        rolling: { percent: usage.percent, status: usage.tierStatus, resetsAt: new Date(Date.now() + 60000).toISOString() },
        weekly: { percent: usage.percent, status: usage.tierStatus, resetsAt: new Date(Date.now() + 60000).toISOString() },
        monthly: { percent: usage.percent, status: usage.tierStatus, resetsAt: new Date(Date.now() + 60000).toISOString() },
      } }),
    }
  }
  const ctx = {
    on(name, handler) {
      const list = handlers.get(name) || []
      list.push(handler)
      handlers.set(name, list)
      return () => { const i = list.indexOf(handler); if (i >= 0) list.splice(i, 1) }
    },
    effect(factory) { const cleanup = factory(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    get(name) { return name === 'connection' ? { requestRejection: () => false } : ctx[name] },
    credentials: {
      resolve: async ref => store[ref] ? { value: store[ref], source: 'test' } : undefined,
      set: async (ref, value) => { writes.push({ ref, value }); store[ref] = value },
    },
    webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
  }
  const mod = await import(new URL(`../index.js?regression=${++instance}`, import.meta.url))
  mod.apply(ctx, {
    enabled: true,
    keyPool: { enabled: true, activeCredentialRef: 'SLOT' },
    accounts: [{ id: 'a', credentialRef: 'A' }],
    official: { ...OFFICIAL },
    adoptOfficial: { enabled: true, providers: ['deepseek-account', 'deepseek-official'], models: ['deepseek-flash'] },
    usageRefreshMinMs: 60000,
    usageWaitMs: 100,
    probeInitialMs: 12,
    probeMaxMs: 40,
    probeMinDelayMs: 1,
    expiredProbeMs: 12,
    expiredProbeMaxMs: 40,
    ...options.config,
  })
  await sleep(5)
  async function dispatch(name, payload, terminal) {
    const list = handlers.get(name) || []
    const next = i => i >= list.length ? terminal() : list[i](payload, () => next(i + 1))
    return next(0)
  }
  async function state() {
    let output
    await routes.get('/dsh-go-pool-fallback/api/v2/state')({}, {
      writeHead() {}, end(value) { output = JSON.parse(value) },
    })
    return output
  }
  async function action(body) {
    const req = new EventEmitter()
    req.method = 'POST'
    let output, status
    const pending = routes.get('/dsh-go-pool-fallback/api/v2/action')(req, {
      writeHead(code) { status = code }, end(value) { output = JSON.parse(value) },
    })
    queueMicrotask(() => { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end') })
    await pending
    return { status, ...output }
  }
  async function actionRaw(raw) {
    const req = new EventEmitter()
    req.method = 'POST'
    req.destroy = () => {}
    let output, status
    const pending = routes.get('/dsh-go-pool-fallback/api/v2/action')(req, {
      writeHead(code) { status = code }, end(value) { output = JSON.parse(value) },
    })
    queueMicrotask(() => { req.emit('data', Buffer.from(raw)); req.emit('end') })
    await pending
    return { status, ...output }
  }
  return {
    home, store, writes, usage, ctx, state, action, actionRaw, fetches: () => fetches,
    request: (base = POOL, sid = 'regression-session') => dispatch('agent/request', { agent: { id: sid } }, async () => ({ ...base })),
    async close() {
      for (const cleanup of cleanups.reverse()) await cleanup()
      // Allow the old debounced state writer to settle before removing this HOME.
      await sleep(75)
      if (previous.home === undefined) delete process.env.HOME; else process.env.HOME = previous.home
      if (previous.profile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previous.profile
      globalThis.fetch = previous.fetch
      const resolved = path.resolve(home)
      assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()))
      assert.ok(path.basename(resolved).startsWith('dsh-pool-regression-'))
      fs.rmSync(resolved, { recursive: true, force: true })
    },
  }
}

async function withHarness(options, run) {
  const h = await harness(options)
  try { await run(h) } finally { await h.close() }
}

test('continuous 403 probes keep running and recover after renewal', { concurrency: false }, async () => {
  await withHarness({ usage: { status: 403 } }, async h => {
    await h.request()
    await until(() => h.fetches() >= 3, 'a second 403 stopped future probes')
    assert.equal((await h.state()).accounts[0].expired, true)
    const before = h.fetches()
    h.usage.status = 200
    await until(async () => !(await h.state()).accounts[0].expired, 'renewed account never recovered')
    assert.ok(h.fetches() > before)
    assert.equal((await h.state()).accounts[0].blocked, false)
    assert.equal((await h.request()).provider, POOL.provider)
  })
})

test('repeated expired tier statuses keep probing until the subscription recovers', async () => {
  await withHarness({ usage: { tierStatus: 'inactive' } }, async h => {
    await h.request()
    await until(() => h.fetches() >= 3, 'a repeated expired tier status stopped future probes')
    assert.equal((await h.state()).accounts[0].expired, true)
    h.usage.tierStatus = 'ok'
    await until(async () => !(await h.state()).accounts[0].expired, 'normal tier status did not recover the subscription')
    assert.equal((await h.state()).accounts[0].blocked, false)
  })
})

test('renewal clears expiry but preserves exhausted quota and its recovery probe', async () => {
  await withHarness({ usage: { status: 403 } }, async h => {
    await h.request()
    assert.equal((await h.state()).accounts[0].expired, true)
    h.usage.status = 200
    h.usage.percent = 100
    h.usage.tierStatus = 'rate-limited'
    await until(async () => !(await h.state()).accounts[0].expired, 'renewal did not clear expiry')
    const account = (await h.state()).accounts[0]
    assert.equal(account.blocked, true)
    assert.equal(account.blockedBy, 'usage')
    assert.ok(account.probe.nextAt > Date.now())
    assert.equal((await h.request()).provider, OFFICIAL.provider)
  })
})

test('panel refresh schedules exhaustion probes and clears recovered quota', async () => {
  await withHarness({}, async h => {
    h.usage.percent = 100
    h.usage.tierStatus = 'rate-limited'
    await h.action({ action: 'refresh' })
    let account = (await h.state()).accounts[0]
    assert.equal(account.blocked, true)
    assert.equal(account.expired, false, 'rate-limited means exhausted quota, not an expired subscription')
    assert.ok(account.probe.nextAt > 0, 'panel exhaustion must schedule a recovery probe')
    h.usage.percent = 0
    h.usage.tierStatus = 'ok'
    await h.action({ action: 'refresh' })
    account = (await h.state()).accounts[0]
    assert.equal(account.blocked, false)
    assert.equal((await h.request()).provider, POOL.provider)
  })
})

for (const flags of [{ dryRun: true }, { enabled: false }]) {
  test(`${JSON.stringify(flags)} prevents automatic credential writes at startup, refresh and request`, async () => {
    await withHarness({ config: flags, store: { SLOT: 'fake-original' } }, async h => {
      await h.action({ action: 'refresh' })
      await h.request()
      assert.equal(h.store.SLOT, 'fake-original')
      assert.equal(h.writes.length, 0)
    })
  })
}

test('paused refresh does not rewrite the active slot', async () => {
  await withHarness({}, async h => {
    await h.action({ action: 'pause' })
    const before = h.writes.length
    h.store.A = 'fake-new-a'
    await h.action({ action: 'refresh' })
    await h.request()
    assert.equal(h.store.SLOT, 'fake-a')
    assert.equal(h.writes.length, before)
  })
})

for (const [name, accounts] of [
  ['source credential equals slot', [{ id: 'a', credentialRef: 'SLOT' }, { id: 'b', credentialRef: 'B' }]],
  ['single source credential equals slot', [{ id: 'a', credentialRef: 'SLOT' }]],
  ['duplicate account id', [{ id: 'a', credentialRef: 'A' }, { id: 'a', credentialRef: 'B' }]],
  ['duplicate source credential', [{ id: 'a', credentialRef: 'A' }, { id: 'b', credentialRef: 'A' }]],
]) {
  test(`invalid configuration refuses credential writes: ${name}`, async () => {
    await withHarness({ config: { accounts }, store: { SLOT: 'fake-original' } }, async h => {
      assert.ok((await h.state()).poolProblems.length)
      const result = await h.action({ action: 'activate', id: accounts.at(-1).id })
      assert.equal(result.ok, false)
      assert.equal(h.store.SLOT, 'fake-original')
      assert.equal(h.writes.length, 0)
    })
  })
}

test('daily official cap applies after refreshing the pool and to an existing official route', async () => {
  await withHarness({ config: { maxOfficialCallsPerDay: 1 } }, async h => {
    delete h.store.A
    assert.equal((await h.request(OFFICIAL)).provider, OFFICIAL.provider)
    assert.equal((await h.state()).totals.officialCallsToday, 1)
    h.store.A = 'fake-a'
    h.usage.percent = 100
    await assert.rejects(h.request(), 'refresh fallback must reject after the daily budget is used')
    await assert.rejects(h.request(OFFICIAL), 'already-official calls must not bypass the daily cap')
    assert.equal((await h.state()).totals.officialCallsToday, 1)
  })
})

test('ordinary pool requests repair slot drift and preserve the request fields', async () => {
  await withHarness({}, async h => {
    h.store.A = 'fake-renewed'
    const base = { ...POOL, reasoningEffort: 'high', maxTokens: 123, temperature: 0.3 }
    assert.deepEqual(await h.request(base), base)
    assert.equal(h.store.SLOT, 'fake-renewed')
  })
})

test('source key changes synchronize immediately despite a recent write', async () => {
  await withHarness({ store: { SLOT: 'fake-original' } }, async h => {
    assert.equal(h.store.SLOT, 'fake-a')
    h.store.A = 'fake-renewed'
    await h.action({ action: 'refresh' })
    assert.equal(h.store.SLOT, 'fake-renewed')
  })
})

test('adoption requires an exact configured model and preserves reasoning controls', async () => {
  await withHarness({}, async h => {
    const other = { provider: OFFICIAL.provider, model: 'some-other-model', reasoningEffort: 'high' }
    assert.deepEqual(await h.request(other), other)
    const eligible = { ...OFFICIAL, reasoningEffort: 'high', maxTokens: 123 }
    assert.deepEqual(await h.request(eligible), { ...eligible, ...POOL })
  })
})

test('adopted noop calls keep consumed quota and a manual pin', async () => {
  await withHarness({}, async h => {
    await h.action({ action: 'refresh' })
    await h.request(OFFICIAL)
    h.usage.percent = 30
    await h.action({ action: 'refresh' })
    assert.equal((await h.state()).rotation.consumed, 30)
    await h.request(OFFICIAL)
    assert.equal((await h.state()).rotation.consumed, 30)
    const activated = await h.action({ action: 'activate', id: 'a' })
    assert.equal(activated.ok, true)
    assert.equal((await h.state()).rotation.reason, 'pinned')
    await h.request(OFFICIAL)
    assert.equal((await h.state()).rotation.reason, 'pinned')
  })
})

test('reading the settings state does not rebuild the persisted segment baseline', async () => {
  await withHarness({ usage: { percent: 40 } }, async h => {
    await h.action({ action: 'refresh' })
    await h.request()
    const file = path.join(h.home, '.dsh', 'dsh-go-pool-fallback', 'state.json')
    await sleep(75)
    const before = JSON.parse(fs.readFileSync(file, 'utf8')).rotation
    assert.equal(before.baselineRemain, 60)
    h.usage.percent = 0
    await h.action({ action: 'refresh' })
    await h.state()
    await h.state()
    await sleep(75)
    const after = JSON.parse(fs.readFileSync(file, 'utf8')).rotation
    assert.deepEqual(after, before, 'viewing settings must not count as a new segment or quota reset')
    await h.request()
    await sleep(75)
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).rotation.baselineRemain, 100)
  })
})

test('case aliases cannot silently overwrite an existing account key', async () => {
  await withHarness({}, async h => {
    assert.equal((await h.action({ action: 'addAccount', id: 'b', apiKey: 'fake-added-b' })).ok, true)
    const before = h.writes.length
    const result = await h.action({ action: 'addAccount', id: 'B', apiKey: 'fake-replacement-b' })
    assert.equal(result.ok, false)
    assert.equal(h.store.OPENCODE_GO_KEY_B, 'fake-added-b')
    assert.equal(h.writes.length, before)
  })
})

test('UI account refs cannot overwrite configured account refs', async () => {
  await withHarness({
    config: { accounts: [{ id: 'configured', credentialRef: 'OPENCODE_GO_KEY_B' }] },
    store: { OPENCODE_GO_KEY_B: 'fake-configured' },
  }, async h => {
    const before = h.writes.length
    const result = await h.action({ action: 'addAccount', id: 'b', apiKey: 'fake-new-b' })
    assert.equal(result.ok, false)
    assert.equal(h.store.OPENCODE_GO_KEY_B, 'fake-configured')
    assert.equal(h.writes.length, before)
  })
})

test('unpause reinstates the background usage timer', async () => {
  const nativeSet = globalThis.setTimeout, nativeClear = globalThis.clearTimeout
  const pending = new Set()
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 15000) { const timer = { run: () => fn(...args), unref() {} }; pending.add(timer); return timer }
    return nativeSet(fn, ms, ...args)
  }
  globalThis.clearTimeout = timer => {
    if (pending.has(timer)) pending.delete(timer)
    else nativeClear(timer)
  }
  try {
    await withHarness({ config: { usageRefreshMinMs: 15000 } }, async h => {
      assert.equal(pending.size, 1)
      await h.action({ action: 'pause' })
      assert.equal(pending.size, 0)
      await h.action({ action: 'unpause' })
      assert.equal(pending.size, 1)
      const before = h.fetches()
      const timer = [...pending][0]
      pending.delete(timer)
      await timer.run()
      assert.ok(h.fetches() > before, 'resumed loop must actually refresh usage')
    })
    assert.equal(pending.size, 0)
  } finally {
    globalThis.setTimeout = nativeSet
    globalThis.clearTimeout = nativeClear
  }
})

test('unblock ignores prototype keys and clears real account blockedAt/probe', async () => {
  await withHarness({ usage: { percent: 100 } }, async h => {
    await h.action({ action: 'refresh' })
    assert.equal((await h.state()).accounts[0].blocked, true)
    for (const key of ['__proto__', 'constructor', 'toString']) {
      const res = await h.action({ action: 'unblock', accountId: key })
      assert.equal(res.status, 400)
      assert.equal(res.ok, false)
      assert.equal(Object.prototype.blocked, undefined)
      assert.equal(Object.prototype.expired, undefined)
    }
    const ok = await h.action({ action: 'unblock', id: 'a' })
    assert.equal(ok.status, 200)
    assert.equal(ok.count, 1)
    const acc = (await h.state()).accounts[0]
    assert.equal(acc.blocked, false)
    assert.equal(acc.probe.nextAt, 0)
  })
})

test('scheduleProbe clamps delays past 32-bit setTimeout limit and does not fetch early', async () => {
  const nativeSet = globalThis.setTimeout, nativeClear = globalThis.clearTimeout
  const nativeFetch = globalThis.fetch
  const captured = []
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms >= 86400000) {
      const timer = { ms, run: () => fn(...args), unref() {} }
      captured.push(timer)
      return timer
    }
    return nativeSet(fn, ms, ...args)
  }
  globalThis.clearTimeout = timer => {
    const i = captured.indexOf(timer)
    if (i >= 0) captured.splice(i, 1)
    else nativeClear(timer)
  }
  try {
    await withHarness({}, async h => {
      const farReset = new Date(Date.now() + 30 * 86400000).toISOString()
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({ usage: { monthly: { percent: 100, status: 'rate-limited', resetsAt: farReset } } }),
      })
      await h.action({ action: 'refresh' })
      const fetchesBefore = h.fetches()
      assert.equal(captured.length, 1)
      assert.ok(captured[0].ms <= 2147483647, `delay overflowed: ${captured[0].ms}`)
      const first = captured.shift()
      await first.run()
      assert.equal(h.fetches(), fetchesBefore, 'must not call /usage before resetsAt arrives')
      assert.equal(captured.length, 1, 'must re-arm probe when resetsAt is still in the future')
      assert.ok(captured[0].ms <= 2147483647)
    })
  } finally {
    globalThis.fetch = nativeFetch
    globalThis.setTimeout = nativeSet
    globalThis.clearTimeout = nativeClear
  }
})

test('removeAccount cleans state/pin and clears or resyncs the active slot', async () => {
  await withHarness({ config: { accounts: [] }, store: { SLOT: '' } }, async h => {
    assert.equal((await h.action({ action: 'addAccount', id: 'u1', apiKey: 'fake-u1' })).ok, true)
    await h.action({ action: 'refresh' })
    assert.equal((await h.action({ action: 'activate', id: 'u1' })).ok, true)
    assert.equal(h.store.SLOT, 'fake-u1')
    assert.equal((await h.state()).rotation.reason, 'pinned')
    const removedLast = await h.action({ action: 'removeAccount', id: 'u1' })
    assert.equal(removedLast.ok, true)
    assert.equal(removedLast.slotCleared, true)
    assert.equal(h.store.SLOT, '')
    assert.equal((await h.state()).activeAccountId, null)
    // Re-adding the same id must not resurrect the old pin.
    assert.equal((await h.action({ action: 'addAccount', id: 'u1', apiKey: 'fake-u1-new' })).ok, true)
    await h.action({ action: 'refresh' })
    assert.notEqual((await h.state()).rotation.reason, 'pinned')
    // Removing active u1 while u2 remains must resync the slot to u2.
    assert.equal((await h.action({ action: 'addAccount', id: 'u2', apiKey: 'fake-u2' })).ok, true)
    assert.equal((await h.action({ action: 'activate', id: 'u1' })).ok, true)
    const removedWithFallback = await h.action({ action: 'removeAccount', id: 'u1' })
    assert.equal(removedWithFallback.ok, true)
    assert.equal(removedWithFallback.slotSynced, true)
    assert.equal(h.store.SLOT, 'fake-u2')
  })
})

test('poolProblems reports conflicts while keyPool.enabled is false including ref case collisions', async () => {
  await withHarness({
    config: {
      keyPool: { enabled: false, activeCredentialRef: 'SLOT' },
      accounts: [{ id: 'a', credentialRef: 'slot' }],
    },
  }, async h => {
    const problems = (await h.state()).poolProblems
    assert.ok(problems.length > 0, 'conflicts should be visible before enabling rotation')
  })
  await withHarness({
    config: {
      keyPool: { enabled: true, activeCredentialRef: 'SLOT' },
      accounts: [{ id: 'a', credentialRef: 'KEY_A' }, { id: 'b', credentialRef: 'key_a' }],
    },
  }, async h => {
    const problems = (await h.state()).poolProblems
    assert.ok(problems.some(p => p.includes('credentialRef 重复')))
  })
})

test('invalid JSON, non-object JSON and oversized bodies return explicit 4xx errors', async () => {
  await withHarness({}, async h => {
    const badJson = await h.actionRaw('{oops')
    assert.equal(badJson.status, 400)
    assert.equal(badJson.error, 'invalid json')
    const arrJson = await h.actionRaw('[]')
    assert.equal(arrJson.status, 400)
    assert.equal(arrJson.error, 'invalid json object')
    const huge = await h.actionRaw(JSON.stringify({ action: 'pause', pad: 'x'.repeat(9000) }))
    assert.equal(huge.status, 413)
    assert.equal(huge.error, 'request body too large')
  })
})
