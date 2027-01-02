import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { MuseBridgeClient, MuseBridgeError, resolveMusePython } from '../core/muse-bridge.mjs'
import { StateStore } from '../core/state.mjs'

// Executed with node -e in a separate process. No shell, Python, user config or network.
function fakeBridge() {
  const fs = require('node:fs')
  const readline = require('node:readline')
  const { FAKE_MODE: mode, PYTHONUTF8, PYTHONIOENCODING, MUSE_NO_UPDATE_CHECK } = process.env
  const write = value => process.stdout.write(JSON.stringify(value) + '\n')
  const event = (event, data) => write({ event, data })
  const connection = (state, detail = null) => event('connection', { state, detail })
  const requests = []
  const sends = []
  let generation = 1
  if (mode === 'recover' || mode === 'auth') {
    fs.appendFileSync('generations', process.pid + '\n')
    generation = fs.readFileSync('generations', 'utf8').trim().split('\n').length
  }
  if (mode === 'stuck') setInterval(() => {}, 60000)
  let chat
  if (mode !== 'silent') event('ready', { version: '0.3.41', demo: true })
  readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
    const { id, method, params } = JSON.parse(line)
    const reply = result => write({ id, result })
    const fail = error => write({ id, error })
    if (method === 'inspect') {
      return reply({ requests, sends, generation, cwd: process.cwd(), env: [PYTHONUTF8, PYTHONIOENCODING, MUSE_NO_UPDATE_CHECK] })
    }
    requests.push({ id, method, params })
    switch (method) {
      case 'connect':
        connection('connecting')
        if (mode === 'auth' && generation === 1) {
          connection('auth_needed', 'Sign in again')
          return fail({ kind: 'auth', message: 'Sign in again' })
        }
        if (mode === 'recover' && [2, 3].includes(generation)) return process.exit(12)
        connection('online')
        return reply({ vm_id: 'vm1', chat: { session_id: 'saved' }, identity: { name: 'Muse' } })
      case 'status':
        return reply({ vm_id: 'vm1', sessions: 2, unread: { total: 1 }, identity: { name: 'Muse 2' } })
      case 'ping': return reply({ pong: true })
      case 'sessions': return reply({ sessions: [{ session_id: null, title: 'main chat' }] })
      case 'open':
        if (params.session_id === 'missing') return fail({ kind: 'not_found', status: 404, message: 'Missing' })
        return setTimeout(() => {
          chat = { session_id: params.session_id, title: params.session_id ?? 'main chat' }
          const messages = mode === 'snapshot' ? (params.session_id ? [{ seq: 7, text: '已读' }] : null) : []
          reply({ chat, messages })
        }, params.session_id === 'late' ? 65 : 5)
      case 'new_chat':
        chat = { session_id: 'new-1', title: params.title }
        return reply({ chat })
      case 'history': return reply({ messages: [{ seq: 1, text: '你好' }] })
      case 'send':
        if (!chat) return fail({ kind: 'bad_request', message: 'no chat is open' })
        sends.push({ target: chat.session_id, params })
        reply({ sent: true, baseline: 42 })
        event('thinking', { session_id: chat.session_id, since_ms: 100 })
        return
      case 'download': return reply({ rows: [{ path: params.path }] })
      case 'approvals':
        event('approvals', { pending: [{ id: 'a', revision: 0 }] })
        return reply({ pending: [{ id: 'a', revision: 0 }] })
      case 'approval_decide': return reply({ ok: true })
      case 'events': {
        process.stdout.write('not-json\r\nnull\n\n')
        const draft = { session_id: null, message: { text: '测试🌧️', final: false, seq: 43 } }
        const bytes = Buffer.from(JSON.stringify({ event: 'draft', data: draft }) + '\r\n')
        const a = bytes.indexOf('清') + 1
        const b = bytes.indexOf('🌧') + 2
        process.stdout.write(bytes.subarray(0, a))
        setTimeout(() => process.stdout.write(bytes.subarray(a, b)), 15)
        return setTimeout(() => {
          process.stdout.write(bytes.subarray(b))
          event('message', { session_id: null, message: { ...draft.message, final: true, push: false } })
          event('idle', { session_id: null, replied: true })
          event('unread', { total: 3 })
          event('log', { level: 'warn', text: 'diagnostic' })
          reply({ ok: true })
        }, 35)
      }
      case 'diagnostics':
        for (let i = 0; i < 70; i++) process.stderr.write('line ' + i + '\n')
        process.stderr.write('Cookie: a=privateA; b=privateB\n{"access_token":"privateC"}\nAuthorization: Bearer privateD\n中间行\n')
        process.stderr.write('hatch_sess=privateG\ndatr =privateH\n最后一行\n')
        event('log', { level: 'warn', text: 'hatch_sess=privateI' })
        connection('offline', 'datr =privateJ')
        event('log', { level: 'warn', text: 'token=privateE' })
        process.stdout.write('malformed cookie=privateF\n')
        return reply({ ok: true })
      case 'echo': return setTimeout(() => reply({ id, index: params.index }), params.delay)
      case 'fail': return fail(params)
      case 'hang': return
      case 'crash': return process.exit(13)
      case 'authExit':
        connection('auth_needed', 'Please sign in')
        return setTimeout(() => process.exit(14), 15)
      case 'shutdown':
        if (mode === 'stuck') return
        return process.stdout.write(JSON.stringify({ id, result: {} }) + '\n', () => process.exit(0))
      default: return fail({ kind: 'bad_request', message: 'unknown method' })
    }
  })
}

function clientFor(t, mode = 'normal', options = {}) {
  const client = new MuseBridgeClient({
    command: process.execPath,
    args: ['--input-type=commonjs', '-e', `(${fakeBridge.toString()})()`, 'alma-muse-offline-fixture'],
    env: { FAKE_MODE: mode }, autoReconnect: false, readyTimeoutMs: 3000, rpcTimeoutMs: 3000,
    ...options,
  })
  const children = new Set()
  client.on('ready', () => children.add(client.child))
  t.after(async () => {
    await client.stop()
    assert.equal(client.child, null)
    assert.equal(client.pendingCount, 0)
    for (const child of children) {
      assert.ok(child.exitCode !== null || child.signalCode !== null, `Child ${child.pid} still running`)
    }
  })
  return client
}

async function isolatedClient(t, mode, options = {}) {
  const cwd = await fs.mkdtemp(fileURLToPath(new URL('../.muse-fake-', import.meta.url)))
  const client = clientFor(t, mode, { cwd, ...options })
  t.after(async () => {
    await client.stop()
    await fs.rm(cwd, { recursive: true, force: true })
  })
  return { client, cwd }
}

async function until(condition, label) {
  const deadline = Date.now() + 6000
  while (!condition()) {
    if (Date.now() >= deadline) assert.fail(`Timeout: ${label}`)
    await delay(10)
  }
}

const kind = expected => error => error instanceof MuseBridgeError && error.kind === expected

test('Python resolution: explicit, env, Windows roaming/local and POSIX home/XDG in order', () => {
  const win = { platform: 'win32', env: { APPDATA: 'C:\\Roam User', LOCALAPPDATA: 'D:\\Local' } }
  const any = () => true
  assert.equal(resolveMusePython({ ...win, pythonPath: 'override', env: { ALMA_MUSE_PYTHON: 'env' }, existsImpl: any }), 'override')
  assert.equal(resolveMusePython({ ...win, env: { ...win.env, ALMA_MUSE_PYTHON: 'env' }, existsImpl: any }), 'env')
  assert.equal(resolveMusePython({ ...win, existsImpl: any }), 'C:\\Roam User\\uv\\tools\\muse-cli\\Scripts\\python.exe')
  assert.equal(resolveMusePython({ ...win, existsImpl: file => file.startsWith('D:') }), 'D:\\Local\\uv\\tools\\muse-cli\\Scripts\\python.exe')
  const posix = { platform: 'linux', home: '/users/test', env: { XDG_DATA_HOME: '/data' } }
  assert.equal(resolveMusePython({ ...posix, existsImpl: any }), '/users/test/.local/share/uv/tools/muse-cli/bin/python')
  assert.equal(resolveMusePython({ ...posix, existsImpl: file => file.startsWith('/data') }), '/data/uv/tools/muse-cli/bin/python')
  assert.throws(() => resolveMusePython({ ...posix, existsImpl: () => false }), /uv tool install.*musePythonPath/)
})

test('one child for concurrent start; ready, gateway snapshots, env, cwd and optional initialization', async t => {
  const { client, cwd } = await isolatedClient(t, 'normal')
  const events = []
  client.on('ready', data => events.push(data))
  client.on('connection', data => events.push(data))
  assert.equal(client.connectionState, 'stopped')
  await assert.rejects(client.ping(), kind('stopped'))
  const first = client.start({ autoConnect: false, autoOpen: false })
  assert.equal(client.connectionState, 'starting')
  assert.equal(client.start(), first)
  await first
  const initial = await client.call('inspect')
  assert.deepEqual(initial.requests, [])
  assert.deepEqual(initial.env, ['1', 'utf-8', '1'])
  assert.equal(initial.cwd, cwd)
  assert.equal(client.bridgeVersion, '0.3.41')
  assert.deepEqual((await client.connect()).chat, { session_id: 'saved' })
  assert.equal(client.connectionState, 'online')
  assert.equal(client.vmId, 'vm1')
  assert.deepEqual(client.identity, { name: 'Muse' })
  assert.equal(client.currentSessionId, null)
  assert.deepEqual(events, [
    { version: '0.3.41', demo: true }, { state: 'connecting', detail: null }, { state: 'online', detail: null },
  ])
  assert.equal((await client.status()).sessions, 2)
  assert.equal(client.identity.name, 'Muse 2')
  assert.deepEqual(await client.ping(), { pong: true })
  const child = client.child
  await client.start()
  assert.equal(client.child, child)
  const results = await Promise.all(Array.from({ length: 8 }, () => client.ensureSessionOpen()))
  assert.equal(results.filter(Boolean).length, 1, 'saved chat is not an open main chat')
  await client.ensureSessionOpen(null, { force: true, limit: 7 })
  assert.deepEqual((await client.call('inspect')).requests.filter(r => r.method === 'open').map(r => r.params), [
    { session_id: null, limit: 40 }, { session_id: null, limit: 7 },
  ])
})

test('0.3.41 wrapper names, snake_case fields, return values and new_chat Tracker selection', async t => {
  const client = clientFor(t)
  const events = []
  for (const name of ['thinking', 'approvals']) client.on(name, data => events.push([name, data]))
  await client.start({ initialSessionId: 'one', initialLimit: 13 })
  assert.equal(client.currentSessionId, 'one')
  assert.deepEqual((await client.history({ beforeSeq: 19 })).messages, [{ seq: 1, text: '你好' }])
  assert.equal((await client.sessions({ archived: true })).sessions[0].session_id, null)
  assert.equal((await client.newChat('新会话')).chat.session_id, 'new-1')
  assert.equal(client.currentSessionId, 'new-1')
  assert.deepEqual(await client.send({ text: 'hello', inReplyTo: 'msg1' }), { sent: true, baseline: 42 })
  assert.deepEqual(await client.download({ path: 'sandbox://a', dir: 'media', byteLen: 0 }), { rows: [{ path: 'sandbox://a' }] })
  assert.deepEqual(await client.approvals(), { pending: [{ id: 'a', revision: 0 }] })
  const decision = { id: 'a', decision: 'allow_always', revision: 0, scope: 'site' }
  assert.deepEqual(await client.approvalDecide(decision), { ok: true })
  await client.open()
  assert.equal(client.currentSessionId, null)
  const { requests, sends } = await client.call('inspect')
  assert.deepEqual(requests.map(r => [r.method, r.params]), [
    ['connect', {}], ['open', { session_id: 'one', limit: 13 }], ['history', { limit: 40, before_seq: 19 }],
    ['sessions', { archived: true }], ['new_chat', { title: '新会话' }], ['send', { text: 'hello', in_reply_to: 'msg1' }],
    ['download', { path: 'sandbox://a', dir: 'media', byte_len: 0 }], ['approvals', {}],
    ['approval_decide', decision], ['open', { session_id: null, limit: 40 }],
  ])
  assert.equal(sends[0].target, 'new-1')
  assert.deepEqual(events, [
    ['thinking', { session_id: 'new-1', since_ms: 100 }], ['approvals', { pending: [{ id: 'a', revision: 0 }] }],
  ])
})

test('UTF-8 split inside Chinese and emoji, CRLF, bad JSON, and event data envelopes', async t => {
  const warnings = []
  const client = clientFor(t, 'normal', { logger: { warn: msg => warnings.push(msg) } })
  const events = []
  for (const name of ['draft', 'message', 'idle', 'unread', 'log']) client.on(name, data => events.push([name, data]))
  await client.start()
  await client.call('events')
  assert.deepEqual(events, [
    ['draft', { session_id: null, message: { text: '测试🌧️', final: false, seq: 43 } }],
    ['message', { session_id: null, message: { text: '测试🌧️', final: true, seq: 43, push: false } }],
    ['idle', { session_id: null, replied: true }], ['unread', { total: 3 }], ['log', { level: 'warn', text: 'diagnostic' }],
  ])
  assert.equal(warnings.length, 1)
  assert.equal((await client.ping()).pong, true)
})

test('only the latest 64 stderr lines survive; malformed lines and log events never expose sensitive values', async t => {
  const logs = []
  const client = clientFor(t, 'normal', { logger: { warn: msg => logs.push(msg) } })
  client.on('log', data => logs.push(data))
  await client.start()
  await client.call('diagnostics')
  await until(() => client.stderrTail.at(-1) === '最后一行', 'stderr flush')
  const tail = client.stderrTail
  assert.equal(tail.length, 64)
  assert.equal(tail[0], 'line 13')
  assert.equal(tail.filter(item => item === '[redacted]').length, 5)
  assert.equal(client.connectionDetail, '[redacted]')
  assert.doesNotMatch(JSON.stringify([logs, tail]), /private[A-J]/)
  tail.length = 0
  assert.equal(client.stderrTail.length, 64)
})

test('concurrent RPC responses resolve by increasing integer id, not arrival order; timeout ignores late reply', async t => {
  const client = clientFor(t)
  await client.start({ autoConnect: false, autoOpen: false })
  const requests = Array.from({ length: 12 }, (_, index) => client.call('echo', { index, delay: (12 - index) * 5 }))
  assert.equal(client.pendingCount, requests.length)
  const answers = await Promise.all(requests)
  assert.deepEqual(answers, requests.map((_, index) => ({ id: index + 1, index })))
  await assert.rejects(client.call('echo', { index: 99, delay: 50 }, { timeoutMs: 10 }), kind('timeout'))
  assert.equal(client.pendingCount, 0)
  await delay(80)
  assert.deepEqual(await client.ping(), { pong: true })
  assert.equal(client.pendingCount, 0)
})

test('a timed-out open invalidates the Tracker before sending to the last confirmed session', async t => {
  const client = clientFor(t)
  await client.start({ initialSessionId: 'original' })
  await assert.rejects(client.call('open', { session_id: 'late', limit: 40 }, { timeoutMs: 10 }), kind('timeout'))
  await delay(100)
  assert.equal(client.pendingCount, 0)
  await client.send({ text: 'only for original' })
  const { requests, sends } = await client.call('inspect')
  assert.deepEqual(requests.filter(r => r.method === 'open').map(r => r.params.session_id), ['original', 'late', 'original'])
  assert.equal(sends[0].target, 'original')
})

test('bridge error_of preserves kind, message, status and code', async t => {
  const client = clientFor(t)
  await client.start()
  for (const error of [
    { kind: 'bad_request', message: 'invalid' }, { kind: 'not_found', message: 'gone', status: 404 },
    { kind: 'gateway', message: 'changed', status: 409, code: 'conflict' },
    { kind: 'timeout', message: 'timed out' }, { kind: 'internal', message: 'failure' },
    { kind: 'auth', message: 'sign in' },
  ]) {
    await assert.rejects(client.call('fail', error), actual => {
      assert.ok(actual instanceof MuseBridgeError)
      for (const field of ['message', 'kind', 'status', 'code']) assert.equal(actual[field], error[field])
      return true
    })
  }
  assert.equal(client.connectionState, 'auth_needed')
})

test('side_chat looks up existing mappings only; serialized switch + send cannot cross threads', async t => {
  const { client, cwd } = await isolatedClient(t, 'normal')
  const store = client.stateStore = new StateStore(path.join(cwd, 'state.json'))
  await store.setMappedSession('thread1', 'side1', '标题')
  await store.setMappedSession('thread2', null)
  assert.equal(await client.resolveSessionForThread('thread1'), null)
  client.sessionRoutingMode = 'side_chat'
  assert.equal(await client.resolveSessionForThread('thread1'), 'side1')
  assert.equal(await client.resolveSessionForThread('thread2'), null)
  assert.equal(await client.resolveSessionForThread('thread3'), null)
  await client.start()
  await assert.rejects(client.ensureSessionOpen('missing'), kind('not_found'))
  assert.equal(client.currentSessionId, null)
  await Promise.all([
    client.ensureSessionOpen('side1'), client.ensureSessionOpen('side1'),
    client.send({ text: 'one', sessionId: 'side1' }), client.send({ text: 'two', sessionId: 'side2' }),
    client.send({ text: 'main', sessionId: null }), client.ensureSessionOpen(null),
  ])
  const { requests, sends } = await client.call('inspect')
  assert.deepEqual(requests.filter(r => r.method === 'open').map(r => r.params.session_id), [null, 'missing', 'side1', 'side2', null])
  assert.deepEqual(sends, [
    { target: 'side1', params: { text: 'one' } }, { target: 'side2', params: { text: 'two' } },
    { target: null, params: { text: 'main' } },
  ])
})

test('main, empty and DM threads bypass even a stale mapping; auto creation requires explicit true', async t => {
  const lookups = []
  const stateStore = { getMappedSession(id) { lookups.push(id); return id === 'missing' ? null : { sessionId: 'saved' } } }
  const client = clientFor(t, 'normal', { stateStore })
  const options = { dmThreadId: 'dm', autoCreate: true }
  assert.equal(await client.resolveSessionForThread('regular', options), null)
  client.sessionRoutingMode = 'side_chat'
  for (const id of [null, '', 'dm']) assert.equal(await client.resolveSessionForThread(id, options), null)
  assert.deepEqual(lookups, [])
  assert.equal(await client.resolveSessionForThread('regular', options), 'saved')
  assert.equal(await client.resolveSessionForThread('missing'), null)
  assert.equal(await client.resolveSessionForThread('missing', { autoCreate: 'true' }), null)
  assert.deepEqual(lookups, ['regular', 'missing', 'missing'])
})

test('concurrent first turns share one new_chat and the saved mapping survives a new StateStore', async t => {
  const { client, cwd } = await isolatedClient(t, 'normal', { sessionRoutingMode: 'side_chat' })
  const file = path.join(cwd, 'state.json')
  client.stateStore = new StateStore(file)
  const id = 'thread-87654321'
  const create = () => client.resolveSessionForThread(id, { dmThreadId: 'dm', autoCreate: true })
  await client.start()
  assert.deepEqual(await Promise.all(Array.from({ length: 16 }, create)), Array(16).fill('new-1'))
  assert.equal(client.currentSessionId, 'new-1')
  client.stateStore = new StateStore(file)
  assert.equal(await client.resolveSessionForThread(id), 'new-1')
  assert.equal(await create(), 'new-1')
  const { requests } = await client.call('inspect')
  assert.deepEqual(requests.filter(r => r.method === 'new_chat').map(r => r.params), [{ title: 'Alma 87654321' }])
})

test('different threads resolve independently; same thread waits through persistence and uses the returned title', async t => {
  const writes = []
  let release, signal
  const gate = new Promise(resolve => { release = resolve })
  const writing = new Promise(resolve => { signal = resolve })
  const stateStore = {
    getMappedSession: async () => null,
    async setMappedSession(...args) {
      writes.push(args)
      if (args[0] === 'a') { signal(); await gate }
    },
  }
  const client = clientFor(t, 'normal', { sessionRoutingMode: 'side_chat', stateStore })
  const create = t.mock.method(client, 'newChat', async title => ({
    chat: { session_id: `sid-${title}`, title: title === 'A' ? '服务端标题' : '' },
  }))
  const first = client.resolveSessionForThread('a', { autoCreate: true, title: 'A' })
  await writing
  const racing = client.resolveSessionForThread('a', { autoCreate: true, title: 'late' })
  const other = await client.resolveSessionForThread('b', { autoCreate: true, title: 'B' })
  assert.equal(other, 'sid-B')
  assert.equal(create.mock.callCount(), 2)
  assert.deepEqual(writes, [['a', 'sid-A', '服务端标题'], ['b', 'sid-B', 'B']])
  release()
  assert.deepEqual(await Promise.all([first, racing]), ['sid-A', 'sid-A'])
})

test('creation and persistence failures release the in-flight entry; missing IDs never map to main', async t => {
  let calls = 0, saves = 0
  const stateStore = {
    getMappedSession: async () => null,
    async setMappedSession() { if (++saves === 1) throw new Error('write failed') },
  }
  const client = clientFor(t, 'normal', { sessionRoutingMode: 'side_chat', stateStore })
  t.mock.method(client, 'newChat', async () => {
    if (++calls === 1) throw new Error('create failed')
    if (calls === 2) return { chat: { session_id: null } }
    return { chat: { session_id: 'sid' } }
  })
  const resolve = () => client.resolveSessionForThread('thread', { autoCreate: true })
  await Promise.all([assert.rejects(resolve(), /create failed/), assert.rejects(resolve(), /create failed/)])
  assert.equal(calls, 1)
  await assert.rejects(resolve(), kind('gateway'))
  assert.equal(saves, 0)
  await assert.rejects(resolve(), /write failed/)
  assert.equal(await resolve(), 'sid')
  assert.equal(saves, 2)
  client.stateStore = undefined
  assert.equal(await client.resolveSessionForThread('thread'), null)
  assert.equal(await resolve(), 'sid')
})

test('auth_needed does not respawn; explicit reconnect replaces the child and opens the requested chat', async t => {
  const { client } = await isolatedClient(t, 'auth', { autoReconnect: true, reconnectBaseMs: 20 })
  const states = []
  client.on('connection', data => states.push(data.state))
  await assert.rejects(client.start({ initialSessionId: 'private-side' }), kind('auth'))
  const first = client.child
  await delay(100)
  assert.equal(client.child, first)
  assert.equal(client.connectionState, 'auth_needed')
  assert.equal(client.connectionDetail, 'Sign in again')
  assert.deepEqual(states, ['connecting', 'auth_needed'])
  await client.reconnect()
  assert.notEqual(client.child, first)
  assert.equal(first.exitCode, 0)
  assert.equal(client.connectionState, 'online')
  assert.equal(client.currentSessionId, 'private-side')
  assert.equal((await client.call('inspect')).generation, 2)
})

test('exit after auth_needed does not schedule a retry', async t => {
  const client = clientFor(t, 'normal', { autoReconnect: true, reconnectBaseMs: 15 })
  await client.start()
  const states = []
  client.on('connection', ({ state }) => states.push(state))
  await assert.rejects(client.call('authExit'), kind('exit'))
  await delay(100)
  assert.equal(client.child, null)
  assert.deepEqual(states, ['auth_needed'])
  assert.equal(client.connectionState, 'auth_needed')
  assert.match(client.connectionDetail, /Please sign in/)
  await client.reconnect()
  assert.equal(client.connectionState, 'online')
})

test('crash rejects every pending call, backs off exponentially with a cap, restores the last open and resets', async t => {
  const { client } = await isolatedClient(t, 'recover', { autoReconnect: true, reconnectBaseMs: 73, reconnectMaxMs: 217 })
  const timers = t.mock.method(globalThis, 'setTimeout')
  const retries = () => timers.mock.calls.map(call => call.arguments[1]).filter(ms => [73, 146, 217].includes(ms))
  const states = []
  client.on('connection', ({ state }) => states.push(state))
  await client.start()
  await client.open('side-last', 17)
  const pending = [client.call('hang'), client.call('hang'), client.call('crash')]
  await Promise.all(pending.map(p => assert.rejects(p, kind('exit'))))
  assert.equal(client.pendingCount, 0)
  assert.equal(client.connectionState, 'offline')
  await until(() => client.currentSessionId === 'side-last', 'automatic recovery')
  assert.equal(states.filter(s => s === 'offline').length, 3)
  const { generation, requests } = await client.call('inspect')
  assert.equal(generation, 4)
  assert.deepEqual(requests.map(r => [r.method, r.params]), [['connect', {}], ['open', { session_id: 'side-last', limit: 17 }]])
  assert.deepEqual(retries(), [73, 146, 217])
  await assert.rejects(client.call('crash'), kind('exit'))
  assert.deepEqual(retries(), [73, 146, 217, 73])
  await client.stop()
  await delay(120)
  assert.equal(client.child, null)
  assert.equal(client.connectionState, 'stopped')
})

test('ready timeout and missing executable both reject, without orphan children', async t => {
  const silent = clientFor(t, 'silent', { readyTimeoutMs: 100 })
  const start = silent.start()
  const child = silent.child
  await assert.rejects(start, kind('timeout'))
  assert.equal(silent.child, null)
  assert.ok(child.exitCode !== null || child.signalCode !== null)
  const missing = clientFor(t, 'normal', { command: path.resolve('nonexistent-muse-offline-fixture.exe') })
  await assert.rejects(missing.start(), error => kind('spawn')(error) && error.code === 'ENOENT')
  assert.equal(missing.child, null)
})

test('stop cancels startup, settles pending RPCs, waits for graceful exit and is idempotent', async t => {
  const beforeReady = clientFor(t, 'silent', { autoReconnect: true })
  const startup = assert.rejects(beforeReady.start(), kind('stopped'))
  await Promise.all([startup, beforeReady.stop()])
  assert.equal(beforeReady.child, null)
  const client = clientFor(t, 'normal', { autoReconnect: true })
  await client.start()
  const child = client.child
  const hang = assert.rejects(client.call('hang'), kind('stopped'))
  const stopping = client.stop()
  assert.equal(stopping, client.stop())
  await Promise.all([hang, stopping])
  assert.equal(child.exitCode, 0)
  assert.equal(child.killed, false)
  assert.equal(client.connectionState, 'stopped')
  await client.stop()
  await client.start()
  assert.equal(client.connectionState, 'online')
})

test('shutdown timeout escalates to SIGTERM and then SIGKILL, even on Windows', async t => {
  const client = clientFor(t, 'stuck')
  await client.start()
  const child = client.child
  const signals = []
  const kill = child.kill.bind(child)
  // Windows terminates immediately on SIGTERM. Suppress only that call to exercise the real final kill.
  child.kill = signal => {
    signals.push({ signal, at: performance.now() })
    return signal === 'SIGTERM' ? true : kill(signal)
  }
  const start = performance.now()
  await client.stop()
  assert.deepEqual(signals.map(s => s.signal), ['SIGTERM', 'SIGKILL'])
  assert.ok(signals[0].at - start >= 1950)
  assert.ok(signals[1].at - signals[0].at >= 950)
  assert.equal(client.child, null)
  assert.ok(child.exitCode !== null || child.signalCode !== null)
})

test('opened fires after pending cleanup, with the new session snapshot, only on successful open', async t => {
  const client = clientFor(t, 'snapshot')
  const events = []
  client.on('opened', event => events.push([client.pendingCount, client.currentSessionId, event]))
  await client.start()
  await client.ensureSessionOpen()
  await client.open('side')
  await assert.rejects(client.open('missing'), kind('not_found'))
  await client.newChat('new')
  assert.deepEqual(events, [
    [0, null, { session_id: null, messages: [] }],
    [0, 'side', { session_id: 'side', messages: [{ seq: 7, text: '已读' }] }],
  ])
})

function fakeHelper() {
  const assert = require('node:assert/strict')
  const mode = process.env.FAKE_MODE
  const reply = data => process.stdout.write(JSON.stringify(data))
  let input = ''
  process.stdin.setEncoding('utf8').on('data', text => { input += text }).on('end', () => {
    const request = JSON.parse(input)
    assert.equal(process.argv.length, 2, 'no upload bytes in arguments')
    if (mode === 'hang') return setInterval(() => {}, 60000)
    if (mode === 'broken') return process.stdout.write('invalid private-diagnostic')
    if (mode === 'auth') {
      process.stderr.write('private-diagnostic')
      return reply({ ok: false, error: { kind: 'auth', message: 'Cookie: private-diagnostic' } })
    }
    if (request.op === 'upload') {
      assert.deepEqual(Object.keys(request).sort(), ['data_base64', 'op', 'path'])
      const bytes = Buffer.from(request.data_base64, 'base64')
      assert.ok(bytes.every(b => b === 42))
      return reply({ ok: true, path: '/' + request.path, bytes_written: bytes.length })
    }
    if (request.session_id) {
      assert.deepEqual(request, { op: 'cancel', session_id: 'side 甲' })
      return reply({ ok: true, cancelled: true, message_id: 'msg-7' })
    }
    assert.deepEqual(request, { op: 'cancel' })
    reply({ ok: true, cancelled: false })
  })
}

function withHelper(t, mode = 'normal') {
  return clientFor(t, mode, {
    helperCommand: process.execPath,
    helperArgs: ['--input-type=commonjs', '-e', `(${fakeHelper.toString()})()`, 'muse-gateway-offline-fixture'],
  })
}

const uploadRoot = 'workspace/your_files/alma_uploads/'

test('uploads via stdin beyond Windows argv limits; safe generated name, explicit path and strict root', async t => {
  const client = withHelper(t)
  const dataBase64 = Buffer.alloc(512 * 1024 + 1, 42).toString('base64')
  const result = await client.uploadFile({ filename: '../unsafe/..\\报告 & $(x)..pdf', mimeType: 'application/pdf', dataBase64 })
  assert.ok(result.path.startsWith(uploadRoot))
  assert.match(result.path.slice(uploadRoot.length), /^\d+-[\w-]{6}-[\p{L}\p{N}_.-]+\.pdf$/u)
  assert.ok(!result.path.includes('..'))
  assert.equal(result.bytesWritten, 512 * 1024 + 1)
  const remotePath = uploadRoot + 'explicit.png'
  assert.deepEqual(await client.uploadFile({ remotePath, dataBase64: 'Kg==' }), { path: remotePath, bytesWritten: 1 })
  assert.match((await client.uploadFile({ dataBase64: '' })).path, /-attachment\.bin$/)
  for (const remotePath of ['workspace/elsewhere/x', uploadRoot, uploadRoot + '../x', uploadRoot + 'a\\b']) {
    await assert.rejects(client.uploadFile({ remotePath, dataBase64 }), kind('bad_request'))
  }
  assert.equal(client.child, null)
})

test('concurrent cancel helpers omit empty session_id and never change the active Tracker', async t => {
  const client = withHelper(t)
  await client.start({ initialSessionId: 'other' })
  assert.deepEqual(await Promise.all([client.cancelChat(), client.cancelChat({ sessionId: 'side 甲' })]), [
    { cancelled: false, message_id: null }, { cancelled: true, message_id: 'msg-7' },
  ])
  assert.equal(client.currentSessionId, 'other')
  assert.deepEqual((await client.call('inspect')).requests.map(r => r.method), ['connect', 'open'])
})

test('helper auth, broken replies and spawn failures surface typed errors without raw diagnostics', async t => {
  for (const mode of ['auth', 'broken']) {
    const client = withHelper(t, mode)
    const expected = mode === 'auth' ? 'auth' : 'internal'
    for (const run of [() => client.uploadFile({ dataBase64: 'Kg==' }), () => client.cancelChat()]) {
      await assert.rejects(run(), error => kind(expected)(error) && !error.message.includes('private-diagnostic'))
    }
    assert.deepEqual(client.stderrTail, [])
  }
  const missing = clientFor(t, 'normal', { helperCommand: path.resolve('missing-offline-helper.exe') })
  await assert.rejects(missing.cancelChat(), kind('spawn'))
})

test('helper timeout and stop terminate even standalone helpers and settle pending requests', async t => {
  const client = withHelper(t, 'hang')
  await assert.rejects(client.cancelChat({ timeoutMs: 100 }), kind('timeout'))
  const upload = assert.rejects(client.uploadFile({ dataBase64: 'Kg==' }), kind('stopped'))
  const cancel = assert.rejects(client.cancelChat(), kind('stopped'))
  await Promise.all([upload, cancel, client.stop()])
})

// -I -S excludes user/site packages. Inject both modules in memory before executing the actual script.
const fakeGateway = `
import base64, contextlib, io, json, runpy, sys, types
cli = types.ModuleType('muse_cli.cli')
sys.modules['muse_cli'] = types.ModuleType('muse_cli')
sys.modules['muse_cli'].cli = sys.modules['muse_cli.cli'] = cli
cli.AuthError = type('AuthError', (Exception,), {})
cli.GatewayError = type('GatewayError', (Exception,), {})
cli.is_timeout = lambda exc: isinstance(exc, TimeoutError)
mode = sys.argv[2]
calls = []
class Gateway:
    def call_json(self, method, *, body):
        calls.append([method, body])
        if method == 'fs.delete':
            return {'path': '/' + body['path']}
        if mode == 'timeout': raise TimeoutError('hidden-diagnostic')
        if mode == 'gateway': raise cli.GatewayError('hidden-diagnostic')
        if mode == 'gateway_second' and len(calls) >= 3: raise cli.GatewayError('hidden-diagnostic')
        if method == 'chat.cancel':
            return {'cancelled': bool(body), 'message_id': 'msg' if body else None}
        size = len(base64.b64decode(body['data_base64'], validate=True))
        short = mode == 'short' or (mode == 'short_second' and len(calls) >= 3)
        result = {'path': '/' + body['path'], 'bytes_written': size - int(short), 'append': body['append']}
        return result if len(calls) % 2 == 0 else {'ok': True, 'result': result}
    def close(self): calls.append('close')
def config():
    calls.append('config')
    print('hidden-diagnostic', file=sys.stderr)
    if mode == 'auth': raise cli.AuthError('hidden-diagnostic')
    return {'fake': True}
cli.load_config = config
cli.connect = lambda cfg: Gateway() if cfg == {'fake': True} else None
out = io.StringIO()
with contextlib.redirect_stdout(out):
    runpy.run_path(sys.argv[1], run_name='__main__')
print(json.dumps({'reply': json.loads(out.getvalue()), 'calls': calls}))
`

test('actual Python helper: exact chunk flags, empty file, both response envelopes, cancel and sanitized failures', async t => {
  let python
  try { python = resolveMusePython() } catch { return t.skip('No Muse Python interpreter available') }
  const script = fileURLToPath(new URL('../core/muse-gateway-helper.py', import.meta.url))
  function run(request, mode = 'normal') {
    return new Promise((resolve, reject) => {
      const child = execFile(python, ['-I', '-B', '-S', '-X', 'utf8', '-c', fakeGateway, script, mode], {
        shell: false, windowsHide: true, timeout: 5000,
      }, (error, stdout, stderr) => {
        if (error) return reject(error)
        try {
          assert.equal(stderr, '')
          assert.doesNotMatch(stdout, /hidden-diagnostic/)
          resolve(JSON.parse(stdout))
        } catch (err) { reject(err) }
      })
      child.stdin.on('error', reject)
      child.stdin.end(JSON.stringify(request))
    })
  }
  const target = uploadRoot + '报告.pdf'
  const upload = { op: 'upload', path: target, data_base64: Buffer.from('abcde').toString('base64'), chunk_bytes: 2 }
  const written = await run(upload)
  assert.deepEqual(written.reply, { ok: true, path: target, bytes_written: 5 })
  assert.deepEqual(written.calls, ['config', ...['ab', 'cd', 'e'].map((text, i) => ['fs.write', {
    path: target, overwrite: i === 0, append: i > 0, create_parent: i === 0, data_base64: Buffer.from(text).toString('base64'),
  }]), 'close'])
  const multi = await run({ ...upload, data_base64: Buffer.alloc(46081).toString('base64'), chunk_bytes: undefined })
  assert.deepEqual(multi.calls.slice(1, -1).map(([, b]) => Buffer.from(b.data_base64, 'base64').length), [46080, 1])
  assert.equal(multi.reply.bytes_written, 46081)
  const photo = await run({ ...upload, data_base64: Buffer.alloc(275127).toString('base64'), chunk_bytes: undefined })
  assert.deepEqual(photo.calls.slice(1, -1).map(([, b]) => Buffer.from(b.data_base64, 'base64').length),
    [46080, 46080, 46080, 46080, 46080, 44727])
  assert.equal(photo.reply.bytes_written, 275127)
  const empty = await run({ ...upload, data_base64: '' })
  assert.equal(empty.reply.bytes_written, 0)
  assert.equal(empty.calls[1][1].data_base64, '')
  for (const session_id of [undefined, 'side']) {
    const cancel = await run({ op: 'cancel', session_id })
    assert.deepEqual(cancel.calls, ['config', ['chat.cancel', session_id ? { session_id } : {}], 'close'])
    assert.deepEqual(cancel.reply, { ok: true, cancelled: Boolean(session_id), message_id: session_id ? 'msg' : null })
  }
  for (const invalid of [{ path: 'outside' }, { path: uploadRoot + '../other' }, { data_base64: '!' }, { chunk_bytes: 0 }, { chunk_bytes: 46081 }]) {
    const result = await run({ ...upload, ...invalid })
    assert.deepEqual(result.calls, [], 'reject invalid uploads before loading config')
    assert.equal(result.reply.error.kind, 'internal')
  }
  for (const mode of ['auth', 'gateway', 'timeout', 'short']) {
    const result = await run(upload, mode)
    assert.equal(result.reply.ok, false)
    assert.equal(result.reply.error.kind, mode === 'short' ? 'gateway' : mode)
    if (mode !== 'auth') assert.equal(result.calls.at(-1), 'close')
  }
  for (const mode of ['short_second', 'gateway_second']) {
    const result = await run(upload, mode)
    assert.equal(result.reply.ok, false)
    assert.equal(result.reply.error.kind, 'gateway')
    assert.deepEqual(result.calls.slice(-2), [['fs.delete', { path: target, recursive: false }], 'close'])
  }
})

test('default upload chunk stays safely inside muse-cli single-frame Noise 65535-byte ceiling', async t => {
  let python
  try { python = resolveMusePython() } catch { return t.skip('No Muse Python interpreter available') }
  const script = fileURLToPath(new URL('../core/muse-gateway-helper.py', import.meta.url))
  const check = `
import base64, importlib.util, json, os, struct, sys, uuid
from noise.connection import NoiseConnection, Keypair
from muse_cli.gateway import ApplicationRequest, ServiceFrame, ServiceRequest, NoiseTransportFrame, SERVICE_IDS
spec = importlib.util.spec_from_file_location('helper', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
worst_path = mod.ROOT + '1798906117840-11620Q-' + ('\\U0001f600' * 56)
body = {'path': worst_path, 'overwrite': True, 'append': False, 'create_parent': True,
        'data_base64': base64.b64encode(os.urandom(mod.CHUNK_BYTES)).decode('ascii')}
req = ApplicationRequest(verb='POST', path='/fs/write', body=json.dumps(body).encode(), end_body=True)
h1 = req.headers.add(); h1.key = 'x-request-id'; h1.value = str(uuid.uuid4())
h2 = req.headers.add(); h2.key = 'content-type'; h2.value = 'application/json'
sf = ServiceFrame(stream_id=999999); sf.request.CopyFrom(req)
outer = ServiceRequest(service=SERVICE_IDS['daemon'], payload=sf.SerializeToString())
fr = NoiseTransportFrame(chunk_id=struct.unpack('<q', os.urandom(8))[0], chunk_index=0, total_chunks=1, payload=outer.SerializeToString())
pt = fr.SerializeToString()
a = NoiseConnection.from_name(b'Noise_XX_25519_AESGCM_SHA256')
b = NoiseConnection.from_name(b'Noise_XX_25519_AESGCM_SHA256')
a.set_as_initiator(); b.set_as_responder()
a.set_keypair_from_private_bytes(Keypair.STATIC, os.urandom(32))
b.set_keypair_from_private_bytes(Keypair.STATIC, os.urandom(32))
a.start_handshake(); b.start_handshake()
b.read_message(a.write_message(b'')); a.read_message(b.write_message(b'')); b.read_message(a.write_message(b''))
ct = bytes(a.encrypt(pt))
assert b.decrypt(ct) == pt
print(json.dumps({'chunk_bytes': mod.CHUNK_BYTES, 'pt_len': len(pt), 'ct_len': len(ct)}))
`
  const out = await new Promise((resolve, reject) => {
    execFile(python, ['-B', '-X', 'utf8', '-c', check, script], {
      shell: false, windowsHide: true, timeout: 10000,
    }, (error, stdout, stderr) => {
      if (error) return reject(error)
      try { resolve({ stdout: JSON.parse(stdout), stderr }) } catch (err) { reject(err) }
    })
  })
  assert.equal(out.stderr, '')
  assert.equal(out.stdout.chunk_bytes, 46080)
  assert.ok(out.stdout.pt_len <= 65519, `plaintext ${out.stdout.pt_len} exceeds Noise 65519 ceiling`)
  assert.ok(out.stdout.ct_len <= 65535, `ciphertext ${out.stdout.ct_len} exceeds Noise 65535 ceiling`)
})

test('embedded watch helper isolates session, skips partial starts and appends ordered Unicode', async t => {
  let python
  try { python = resolveMusePython() } catch { return t.skip('No Muse Python interpreter available') }
  const { MUSE_GATEWAY_HELPER_PY } = await import('../core/muse-gateway-helper.mjs')
  const source = await fs.readFile(new URL('../core/muse-gateway-helper.py', import.meta.url), 'utf8')
  assert.equal(MUSE_GATEWAY_HELPER_PY, source.replaceAll('\r\n', '\n'))
  const fake = `
import sys, types, json
class G:
 def close(self): pass
 def subscribe_raw(self, name, body, on_record, **kw):
  assert name == 'chat.subscribe' and body['session_id'] == 'side'
  on_record(json.dumps(dict(type='res',payload=dict(session_id='side',is_thread=True,subscribed=True))))
  for k,s,v in [('text_append','side','missed'),('message_start','side',''),('text_append','main','bad'),('text_append','side','你'),('text_append','side','好🐟'),('message_done','side',''),('text_append','side','late')]:
   on_record(json.dumps(dict(event='delta.'+k,payload=dict(session_id=s,message_id='m',text=v))))
sys.modules['muse_cli']=types.SimpleNamespace(cli=types.SimpleNamespace(connect=lambda c:G(),load_config=lambda:{}))
`
  const bridge = new MuseBridgeClient({ helperCommand: python, helperArgs: ['-B', '-c', fake + MUSE_GATEWAY_HELPER_PY] })
  const received = []
  await bridge.watchReply('side', new AbortController().signal, row => received.push(row.text))
  assert.deepEqual(received, ['你', '你好🐟'])
})

test('warm subscription reuses its process without carrying text across turns', async t => {
  const helper = `
    let n = 0
    setInterval(() => console.log(JSON.stringify({event:'append',session_id:null,id:'m',text:String(++n)})), 30)
  `
  const bridge = new MuseBridgeClient({ helperCommand: process.execPath, helperArgs: ['-e', helper] })
  t.after(() => bridge.stop())
  bridge.warmMain()
  const next = () => new Promise(resolve => {
    const turn = new AbortController()
    bridge.watchReply(null, turn.signal, row => { turn.abort(); resolve(row.text) })
  })
  assert.equal(await next(), '1')
  assert.equal(await next(), '2')
})
