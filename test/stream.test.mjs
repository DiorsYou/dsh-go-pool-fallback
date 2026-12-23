import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'

const POOL = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
let seq = 0

async function harness() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pool-stream-'))
  const previous = { home: process.env.HOME, profile: process.env.USERPROFILE, fetch: globalThis.fetch }
  process.env.HOME = process.env.USERPROFILE = home
  const store = { A: 'fake-a', B: 'fake-b', SLOT: 'fake-a' }
  const usage = { 'fake-a': 0, 'fake-b': 0 }
  globalThis.fetch = async (_url, options) => {
    const key = options.headers.Authorization.slice(7)
    const percent = usage[key] || 0
    return { ok: true, json: async () => ({ usage: { weekly: { percent }, monthly: { percent } } }) }
  }
  let handlers, routes, cleanups
  const config = {
    keyPool: { enabled: true, activeCredentialRef: 'SLOT' },
    accounts: [{ id: 'a', credentialRef: 'A' }, { id: 'b', credentialRef: 'B' }],
    official: { provider: 'official', model: 'flash' },
    expiredProbeMs: 60000, probeInitialMs: 60000, usageWaitMs: 100,
  }
  async function install() {
    handlers = new Map(); routes = new Map(); cleanups = []
    const mod = await import(new URL(`../index.js?stream=${++seq}`, import.meta.url))
    const ctx = {
      on(name, handler) { handlers.set(name, handler); return () => {} },
      effect(factory) { cleanups.push(factory()) },
      get: () => ({ requestRejection: () => false }),
      credentials: { resolve: async ref => ({ value: store[ref] }), set: async (ref, value) => { store[ref] = value } },
      webServer: { register(route) { routes.set(route.path, route.handler); return () => {} } },
    }
    mod.apply(ctx, config)
    await sleep(5)
  }
  await install()
  const state = async () => {
    let out
    await routes.get('/dsh-go-pool-fallback/api/v2/state')({}, { writeHead() {}, end(value) { out = JSON.parse(value) } })
    return out
  }
  const action = async body => {
    const req = new EventEmitter(); req.method = 'POST'
    let out, status
    const p = routes.get('/dsh-go-pool-fallback/api/v2/action')(req, { writeHead(code) { status = code }, end(value) { out = JSON.parse(value) } })
    queueMicrotask(() => { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end') })
    await p
    return { status, ...out }
  }
  return {
    home, store, usage, state, action, install,
    stream: (next, options = POOL) => handlers.get('llm/stream')(Object.freeze({ ...options }), next),
    request: () => handlers.get('agent/request')({ agent: { id: 's' } }, async () => ({ ...POOL })),
    error: failure => handlers.get('agent/request-error')({ agent: { id: 's' }, provider: POOL.provider, failure }, async () => {}),
    dispose: () => cleanups.forEach(fn => fn()),
    async close() {
      cleanups.forEach(fn => fn())
      await sleep(65)
      for (const [name, value] of [['HOME', previous.home], ['USERPROFILE', previous.profile]]) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value
      }
      globalThis.fetch = previous.fetch
      assert.equal(path.dirname(path.resolve(home)), path.resolve(os.tmpdir()))
      assert.ok(path.basename(home).startsWith('dsh-pool-stream-'))
      fs.rmSync(home, { recursive: true, force: true })
    },
  }
}

async function withHarness(run) { const h = await harness(); try { await run(h) } finally { await h.close() } }
async function collect(stream) { const chunks = []; for await (const chunk of stream) chunks.push(chunk); return chunks }
const failed = failure => async function* () { yield { type: 'finish', reason: { kind: 'error', failure } } }

test('synthetic early chunks do not release the slot; pool calls and manual writes wait', async () => {
  await withHarness(async h => {
    const gate = deferred(), entered = []
    const first = h.stream(async function* () {
      yield { type: 'synthetic' }
      await gate.promise
      entered.push(h.store.SLOT)
      yield { type: 'captured' }
    })[Symbol.asyncIterator]()
    await first.next()
    let swapped = false
    const swap = h.action({ action: 'activate', id: 'b' }).then(r => { swapped = true; return r })
    await sleep(1) // Let the HTTP body reach the queued credential operation.
    const second = collect(h.stream(async function* () { entered.push(h.store.SLOT); yield { type: 'second' } }))
    try {
      await sleep(15)
      assert.equal(swapped, false)
      assert.deepEqual(entered, [])
      gate.resolve()
      await first.next()
      assert.deepEqual(entered, ['fake-a'])
    } finally { gate.resolve(); await first.return() }
    assert.equal((await swap).ok, true)
    await second
    assert.deepEqual(entered, ['fake-a', 'fake-b'])
  })
})

test('a queued aborted stream never reaches the adapter or leaves the mutex locked', async () => {
  await withHarness(async h => {
    const first = h.stream(async function* () { yield { type: 'held' } })[Symbol.asyncIterator]()
    await first.next()
    const controller = new AbortController()
    let entered = false
    const waiting = collect(h.stream(async function* () { entered = true }, { ...POOL, signal: controller.signal }))
    controller.abort(new Error('cancelled queued request'))
    await assert.rejects(waiting, /cancelled/)
    assert.equal(entered, false)
    await first.return()
    assert.equal((await h.action({ action: 'activate', id: 'b' })).ok, true)
  })
})

test('late AUTH without HTTP status expires the actual account, not the current one', async () => {
  await withHarness(async h => {
    const failure = { code: 'AUTH', message: '403 invalid subscription' }
    await collect(h.stream(failed(failure)))
    await h.action({ action: 'activate', id: 'b' })
    await h.error(failure)
    const st = await h.state()
    assert.equal(st.accounts.find(a => a.id === 'a').expired, true)
    assert.equal(st.accounts.find(a => a.id === 'b').expired, false)
    assert.equal(h.store.SLOT, 'fake-b')
    assert.equal(st.sessions.s.needsContinuation, true)
  })
})

test('QUOTA_EXCEEDED uses the actual account and requires usage evidence', async () => {
  await withHarness(async h => {
    const failure = { code: 'QUOTA_EXCEEDED', message: 'quota exceeded' }
    await collect(h.stream(failed(failure)))
    await h.action({ action: 'activate', id: 'b' })
    h.usage['fake-a'] = 100
    await h.error(failure)
    const st = await h.state()
    assert.equal(st.accounts.find(a => a.id === 'a').blocked, true)
    assert.equal(st.accounts.find(a => a.id === 'a').expired, false)
    assert.equal(st.accounts.find(a => a.id === 'b').blocked, false)
  })
})

test('unproven quota errors and failures without stream identity cannot expire an account', async () => {
  await withHarness(async h => {
    const failure = { code: 'QUOTA_EXCEEDED', message: 'quota exceeded' }
    await collect(h.stream(failed(failure)))
    await h.error(failure)
    await h.error({ code: 'AUTH', status: 401, message: 'unattributed' })
    assert.ok((await h.state()).accounts.every(a => !a.blocked && !a.expired))
  })
})

test('a previous-key failure cannot expire a replacement credential', async () => {
  await withHarness(async h => {
    const failure = { code: 'AUTH', status: 401, message: 'old key failed' }
    await collect(h.stream(failed(failure)))
    h.store.A = 'fake-renewed-a'
    await h.error(failure)
    assert.equal((await h.state()).accounts.find(a => a.id === 'a').expired, false)
  })
})

test('downstream exceptions release the slot; unrelated providers do not wait', async () => {
  await withHarness(async h => {
    await assert.rejects(collect(h.stream(async function* () { throw new Error('adapter failed') })), /adapter failed/)
    const held = h.stream(async function* () { yield { type: 'held' } })[Symbol.asyncIterator]()
    await held.next()
    try {
      const chunks = await collect(h.stream(async function* () { yield { type: 'unrelated' } }, { provider: 'other', model: 'other' }))
      assert.equal(chunks[0].type, 'unrelated')
    } finally { await held.return() }
    assert.equal((await h.action({ action: 'activate', id: 'b' })).ok, true)
  })
})

test('new module instances share the stream mutex and state across disposal', async () => {
  await withHarness(async h => {
    const held = h.stream(async function* () { yield { type: 'held' } })[Symbol.asyncIterator]()
    await held.next()
    await h.install()
    let completed = false
    const swap = h.action({ action: 'activate', id: 'b' }).then(r => { completed = true; return r })
    try {
      await sleep(10)
      assert.equal(completed, false, 'new instance must not get its own independent mutex')
    } finally { await held.return() }
    assert.equal((await swap).ok, true)
    assert.equal((await h.state()).activeAccountId, 'b')
    assert.equal(h.store.SLOT, 'fake-b')
    await sleep(60)
    const persisted = JSON.parse(fs.readFileSync(path.join(h.home, '.dsh', 'dsh-go-pool-fallback', 'state.json'), 'utf8'))
    assert.equal(persisted.activeAccountId, 'b')
  })
})

test('an automatic request queued behind a manual activation respects the new pin', async () => {
  await withHarness(async h => {
    const held = h.stream(async function* () { yield { type: 'held' } })[Symbol.asyncIterator]()
    await held.next()
    const manual = h.action({ action: 'activate', id: 'b' })
    await sleep(1)
    const request = h.request()
    await sleep(5)
    await held.return()
    assert.equal((await manual).ok, true)
    await request
    assert.equal(h.store.SLOT, 'fake-b')
    assert.equal((await h.state()).rotation.reason, 'pinned')
  })
})

test('an old lazy stream refuses to start after reload, while an active stream completes', async () => {
  await withHarness(async h => {
    let lazyEntered = false
    const lazy = h.stream(async function* () { lazyEntered = true; yield { type: 'finish', reason: { kind: 'stop' } } })
    const active = h.stream(async function* () {
      yield { type: 'partial' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })[Symbol.asyncIterator]()
    await active.next()
    await h.install()
    await assert.rejects(collect(lazy), /重新加载/)
    assert.equal(lazyEntered, false)
    const finish = await active.next()
    assert.equal(finish.value.type, 'finish')
    assert.equal(finish.value.reason.kind, 'stop')
    await active.return()
  })
})

test('a nested pool call fails explicitly instead of waiting on its own stream lock', async () => {
  await withHarness(async h => {
    const outer = h.stream(async function* () {
      await collect(h.stream(async function* () { yield { type: 'should-not-start' } }))
      yield { type: 'should-not-reach' }
    })
    await assert.rejects(collect(outer), error => error.code === 'GO_POOL_NESTED_CALL')
    assert.equal((await h.action({ action: 'activate', id: 'b' })).ok, true)
  })
})

test('HTTP mutations waiting for the slot lock return 503 when disposed', async () => {
  await withHarness(async h => {
    const held = h.stream(async function* () { yield { type: 'held' } })[Symbol.asyncIterator]()
    await held.next()
    const pendingAdd = h.action({ action: 'addAccount', id: 'c', apiKey: 'fake-c' })
    const pendingRemove = h.action({ action: 'removeAccount', id: 'c' })
    const pendingActivate = h.action({ action: 'activate', id: 'b' })
    await sleep(5)
    h.dispose()
    for (const pending of [pendingAdd, pendingRemove, pendingActivate]) {
      const res = await pending
      assert.equal(res.status, 503)
      assert.equal(res.ok, false)
    }
    await held.return()
  })
})

test('state exposes package version from package.json', async () => {
  await withHarness(async h => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    assert.equal((await h.state()).version, pkg.version)
  })
})
