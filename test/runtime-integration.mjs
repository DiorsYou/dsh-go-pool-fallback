// Optional offline integration against an installed DSH runtime. No real
// credentials, model endpoints, or host processes are used.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { EventEmitter } from 'node:events'

const modules = process.env.DSH_TEST_NODE_MODULES
if (!modules) throw new Error('Set DSH_TEST_NODE_MODULES to an installed DSH node_modules directory.')
const library = name => pathToFileURL(path.join(modules, '@deepseek-ai', name, 'lib', 'index.js')).href
const { Context } = await import(library('cordis'))
const { default: LlmRuntime, LlmAdapter, BlockAssembler } = await import(library('dsh-llm'))
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pool-integration-'))
const previous = { home: process.env.HOME, profile: process.env.USERPROFILE, fetch: globalThis.fetch }
process.env.HOME = process.env.USERPROFILE = home
globalThis.fetch = async () => ({ ok: true, json: async () => ({ usage: { weekly: { percent: 0 }, monthly: { percent: 0 } } }) })
const ctx = new Context()
const store = { A: 'fake-a', B: 'fake-b', SLOT: 'fake-a' }
const routes = new Map(), captured = []
ctx.provide('credentials', { resolve: async ref => ({ value: store[ref] }), set: async (ref, value) => { store[ref] = value } })
ctx.provide('connection', { requestRejection: () => false })
ctx.provide('webServer', { register: route => { routes.set(route.path, route.handler); return () => routes.delete(route.path) } })
const llm = new LlmRuntime(ctx)
const failure = { code: 'AUTH', message: '403 subscription inactive' }
class FakeAdapter extends LlmAdapter {
  async *stream() {
    captured.push((await ctx.get('credentials').resolve('SLOT')).value)
    yield { type: 'finish', reason: { kind: 'error', failure } }
  }
}
const unregister = llm.registerAdapter(['opencode-go'], new FakeAdapter())
const plugin = await import('../index.js')
let fiber
try {
  fiber = ctx.plugin(plugin, {
    keyPool: { enabled: true, activeCredentialRef: 'SLOT' },
    accounts: [{ id: 'a', credentialRef: 'A' }, { id: 'b', credentialRef: 'B' }],
    expiredProbeMs: 60000,
  })
  await fiber.await()
  const assembler = new BlockAssembler()
  const options = Object.freeze({ provider: 'opencode-go', model: 'deepseek-v4.1-flash', messages: Object.freeze([]), sessionId: 'integration' })
  for await (const chunk of llm.stream(options)) assembler.push(chunk)
  assert.deepEqual(captured, ['fake-a'])
  assert.equal(assembler.finish.kind, 'error')
  assert.equal(assembler.finish.failure, failure, 'real runtime and assembler must retain failure identity')
  const request = new EventEmitter(); request.method = 'POST'
  let activation
  const pending = routes.get('/dsh-go-pool-fallback/api/v2/action')(request, { writeHead() {}, end(value) { activation = JSON.parse(value) } })
  queueMicrotask(() => { request.emit('data', Buffer.from(JSON.stringify({ action: 'activate', id: 'b' }))); request.emit('end') })
  await pending
  assert.equal(activation.ok, true)
  await ctx.waterfall({ id: 'integration-agent' }, 'agent/request-error', { agent: { id: 'integration-agent' }, provider: 'opencode-go', failure: assembler.finish.failure }, async () => {})
  let state
  await routes.get('/dsh-go-pool-fallback/api/v2/state')({}, { writeHead() {}, end(value) { state = JSON.parse(value) } })
  assert.equal(state.accounts.find(a => a.id === 'a').expired, true)
  assert.equal(state.accounts.find(a => a.id === 'b').expired, false)
  assert.equal(store.SLOT, 'fake-b')
  await fiber.restart()
  assert.ok(routes.has('/dsh-go-pool-fallback/api/v2/state'))
  assert.equal(store.SLOT, 'fake-b', 'restart must preserve active pin and credentials')
  console.log('PASS real Cordis registration, LlmRuntime stream middleware, frozen request, BlockAssembler failure identity, correct late-error account, and fiber restart (offline fake adapter)')
} finally {
  await fiber?.dispose()
  unregister()
  for (const [name, value] of [['HOME', previous.home], ['USERPROFILE', previous.profile]]) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value
  }
  globalThis.fetch = previous.fetch
  assert.equal(path.dirname(path.resolve(home)), path.resolve(os.tmpdir()))
  assert.ok(path.basename(home).startsWith('dsh-pool-integration-'))
  fs.rmSync(home, { recursive: true, force: true })
}
