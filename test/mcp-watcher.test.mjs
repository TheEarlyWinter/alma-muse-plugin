import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { McpStateStore } from '../core/mcp-state.mjs'
import { createHerdrWatcherRunner, McpCompletionWatcher, parseHerdrChats, sanitizeSummary } from '../core/mcp-watcher.mjs'
import { MirrorCoordinator } from '../core/mirror.mjs'

async function makeWatcher(t, { runner, bridge, mirror, isMainChatBusy, nowFn, enabled = true, pollIntervalMs = 5000 } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-watcher-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const mcpStore = new McpStateStore(path.join(dir, 'mcp-state.json'), { now: nowFn })
  await mcpStore.init()
  const hooks = new Map()
  const context = {
    events: {
      on(name, fn) {
        if (!hooks.has(name)) hooks.set(name, new Set())
        hooks.get(name).add(fn)
        return () => hooks.get(name).delete(fn)
      },
    },
  }
  const emitHook = async (name, input, output = {}) => {
    for (const fn of hooks.get(name) ?? []) await fn(input, output)
  }
  const sent = []
  const resolvedBridge = bridge ?? Object.assign(new EventEmitter(), {
    connectionState: 'online',
    async send(payload) {
      sent.push(payload)
      return { baseline: 10 }
    },
  })
  const resolvedMirror = mirror ?? new MirrorCoordinator()
  const watcher = new McpCompletionWatcher({
    mcpStore,
    runner,
    bridge: resolvedBridge,
    mirror: resolvedMirror,
    context,
    enabled,
    isMainChatBusy,
    pollIntervalMs,
    retryBaseMs: 25,
    retryMaxMs: 100,
    now: nowFn ?? Date.now,
  })
  await watcher.start()
  t.after(() => {
    watcher.dispose()
    resolvedMirror.dispose()
  })
  return { mcpStore, watcher, bridge: resolvedBridge, mirror: resolvedMirror, sent, emitHook, hooks }
}

test('parseHerdrChats and sanitizeSummary parse Alma native/pipe/JSON outputs and redact secrets', () => {
  const native = [
    'hc:t55 agy idle Main workspace session',
    'hc:t57 codex working Fix MCP watcher',
    'hc:t58 claude waiting for input Allow Bash?',
    'hc:t59 opencode failed Build | crashed',
  ].join('\n')
  const rows = parseHerdrChats(native)
  assert.deepEqual(rows.map(r => [r.pane, r.status]), [
    ['hc:t55', 'idle'],
    ['hc:t57', 'working'],
    ['hc:t58', 'awaiting_input'],
    ['hc:t59', 'failed'],
  ])

  const jsonRows = parseHerdrChats(JSON.stringify([{ pane: 'hc:t60', state: 'done' }]))
  assert.deepEqual(jsonRows, [{
    pane: 'hc:t60', status: 'done', rawStatus: 'done',
    sessionId: null, tabId: null, sleeping: false, agent: null, title: null,
  }])

  const redacted = sanitizeSummary(
    'token=muse_mcp_abcdefghijklmnopqrstuvwxyz12345678901234567 Authorization: Bearer secret123 '
    + 'Authorization: Basic dXNlcjpwYXNz api_key=xyz access_token=tok999 '
    + 'jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123456789 '
    + 'aws=AKIAIOSFODNN7EXAMPLE https://x.test/cb?token=secretqs&ok=1',
  )
  assert.doesNotMatch(redacted, /muse_mcp_abc|secret123|dXNlcjpwYXNz|xyz|tok999|eyJhbGci|AKIAIOSFODNN7EXAMPLE|secretqs/)
  assert.match(redacted, /\[redacted-mcp-token\]/)
  assert.match(redacted, /Bearer \[redacted\]/)
  assert.match(redacted, /Basic \[redacted\]/)
  assert.match(redacted, /\[redacted-jwt\]/)
  assert.match(redacted, /\[redacted-aws-key\]/)
})

test('Alma thread completion hook wakes Muse immediately, deduplicates (task_id, round), suppresses local echo and ignores Muse own threads', async t => {
  let now = 1_700_000_000_000
  const { mcpStore, watcher, mirror, sent, emitHook } = await makeWatcher(t, { nowFn: () => now })

  await watcher.reserveTask({ task_id: 'thread_1', kind: 'thread', round: 1 })
  await watcher.bindTask('thread_1', { thread_id: 'targetThread01' })

  // Muse's own provider thread must be ignored completely (no recursive wake loop)
  await emitHook('chat.message.didReceive', {
    threadId: 'targetThread01',
    providerId: 'muse-ai',
    message: { id: 'm0', role: 'assistant', text: 'Muse self reply' },
  })
  assert.equal(sent.length, 0)

  // Historical event before min_event_time_ms is ignored
  await emitHook('chat.message.didReceive', {
    threadId: 'targetThread01',
    timestamp: now - 5000,
    message: { id: 'm_old', role: 'assistant', text: 'old message' },
  })
  assert.equal(sent.length, 0)

  // Valid completion arrives
  now += 500
  await emitHook('chat.message.didReceive', {
    threadId: 'targetThread01',
    timestamp: now,
    message: { id: 'm1', role: 'assistant', text: '全部测试通过，共 154 项。' },
  })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].sessionId, null)
  assert.match(sent[0].text, /task_id: thread_1/)
  assert.match(sent[0].text, /targetThread01/)
  assert.match(sent[0].text, /全部测试通过/)

  // Synthetic wake message was registered in mirror so cloud echo won't pollute Alma user bubbles
  assert.equal(mirror.isLocalEcho(null, { role: 'user', text: sent[0].text }), true)

  // Duplicate event for same task/round never wakes Muse twice
  await emitHook('chat.message.didReceive', {
    threadId: 'targetThread01',
    timestamp: now + 100,
    message: { id: 'm2', role: 'assistant', text: '重复事件' },
  })
  assert.equal(sent.length, 1)

  const record = await mcpStore.getTask('thread_1')
  assert.equal(record.status, 'completed')
  assert.equal(record.wake_status, 'sent')
  assert.equal(record.last_notified_round, 1)
})

test('early thread completion during reserved phase replays cleanly upon bindTask', async t => {
  let now = 1_700_000_000_000
  const { watcher, sent, emitHook } = await makeWatcher(t, { nowFn: () => now })

  await watcher.reserveTask({ task_id: 'thread_fast', kind: 'thread', round: 1 })
  now += 100
  // Completion hook fires BEFORE CLI stdout finishes returning thread_id
  await emitHook('chat.subagent.didComplete', {
    threadId: 'fastThread99',
    status: 'completed',
    text: '极速完成',
  })
  assert.equal(sent.length, 0)

  await watcher.bindTask('thread_fast', { thread_id: 'fastThread99' })
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /task_id: thread_fast/)
  assert.match(sent[0].text, /极速完成/)
})

test('Herdr on-demand poller detects working->idle, awaiting_input and fast hash-change turns with zero idle polling', async t => {
  let pollCalls = 0
  let paneState = 'idle'
  let paneOutput = 'initial prompt\n'
  const runner = async args => {
    if (args[0] === 'herdr' && args[1] === 'chats') {
      pollCalls += 1
      return { stdout: `hc:t77 codex ${paneState} Fix bug\n`, stderr: '', code: 0 }
    }
    if (args[0] === 'herdr' && args[1] === 'read') {
      return { stdout: paneOutput, stderr: '', code: 0 }
    }
    throw new Error(`unexpected ${args.join(' ')}`)
  }

  const { watcher, sent } = await makeWatcher(t, { runner, pollIntervalMs: 60_000 })

  // Zero polling when no watches active
  await watcher.pollHerdrOnce()
  assert.equal(pollCalls, 0)

  // New spawn: bare 'idle' before ever working does NOT falsely trigger completion
  await watcher.reserveTask({ task_id: 'herdr_new', kind: 'herdr' })
  await watcher.bindTask('herdr_new', { pane: 'hc:t77' })
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 0)

  // Transitions to working, then awaiting_input -> triggers wake with awaiting_input guidance
  paneState = 'working'
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 0)

  paneState = 'waiting for input'
  paneOutput = 'Allow running npm test? (1: Yes, 2: No)\n'
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /状态: awaiting_input/)
  assert.match(sent[0].text, /alma_herdr_answer/)

  // Existing pane follow-up (fast turn completing between polls): baseline output hash detects completion
  paneState = 'idle'
  paneOutput = 'before follow-up\n'
  await watcher.reserveTask({ task_id: 'herdr_fast', kind: 'herdr', pane: 'hc:t77' })
  await watcher.bindTask('herdr_fast', { pane: 'hc:t77' })
  // Unchanged output -> no wake
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 1)

  // Output changed while idle -> triggers wake!
  paneOutput = 'before follow-up\nDONE: all tests green\n'
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 2)
  assert.match(sent[1].text, /task_id: herdr_fast/)
  assert.match(sent[1].text, /DONE: all tests green/)
})

test('deferred wake-up waits for busy main chat or offline bridge, then delivers immediately upon idle/online', async t => {
  let busy = true
  const bridge = Object.assign(new EventEmitter(), {
    connectionState: 'offline',
    sent: [],
    async send(payload) {
      this.sent.push(payload)
      return { baseline: 1 }
    },
  })

  const { watcher, emitHook } = await makeWatcher(t, {
    bridge,
    isMainChatBusy: () => busy,
  })

  await watcher.reserveTask({ task_id: 'thread_defer', kind: 'thread' })
  await watcher.bindTask('thread_defer', { thread_id: 'deferThread01' })

  await emitHook('chat.message.didReceive', {
    threadId: 'deferThread01',
    message: { id: 'm1', role: 'assistant', text: '延迟唤醒测试' },
  })
  assert.equal(bridge.sent.length, 0)

  // Main chat goes idle, but bridge still offline -> still queued
  busy = false
  watcher.onMainChatIdle()
  await new Promise(r => setTimeout(r, 10))
  assert.equal(bridge.sent.length, 0)

  // Bridge reconnects online -> delivers immediately on connection event!
  bridge.connectionState = 'online'
  bridge.emit('connection', { state: 'online' })
  await new Promise(r => setTimeout(r, 40))
  assert.equal(bridge.sent.length, 1)
  assert.match(bridge.sent[0].text, /task_id: thread_defer/)
})

test('superseded tasks cannot resurrect on late bindTask, pending wakes on same target supersede cleanly, and ambiguous timeout never duplicates send', async t => {
  const sendErrors = [Object.assign(new Error('bridge timed out'), { code: 'timeout' })]
  const bridge = Object.assign(new EventEmitter(), {
    connectionState: 'online',
    sent: [],
    async send(payload) {
      this.sent.push(payload)
      if (sendErrors.length) throw sendErrors.shift()
      return { baseline: 1 }
    },
  })
  const { mcpStore, watcher, emitHook } = await makeWatcher(t, { bridge })

  // 1. Superseded reserved task must NOT resurrect on late bindTask
  await watcher.reserveTask({ task_id: 'thread_old', kind: 'thread', thread_id: 'sameThread01' })
  await watcher.reserveTask({ task_id: 'thread_new', kind: 'thread', thread_id: 'sameThread01' })
  const lateBind = await watcher.bindTask('thread_old', { thread_id: 'sameThread01' })
  assert.equal(lateBind.status, 'superseded')
  await watcher.bindTask('thread_new', { thread_id: 'sameThread01' })

  // 2. Ambiguous timeout on bridge.send marks wake_status=uncertain and NEVER retries blindly
  await emitHook('chat.message.didReceive', {
    threadId: 'sameThread01',
    message: { id: 'm1', role: 'assistant', text: '完成' },
  })
  assert.equal(bridge.sent.length, 1)
  const afterTimeout = await mcpStore.getTask('thread_new')
  assert.equal(afterTimeout.wake_status, 'uncertain')
  assert.equal(afterTimeout.last_notified_round, 1)
  watcher.onMainChatIdle()
  await new Promise(r => setTimeout(r, 40))
  assert.equal(bridge.sent.length, 1)

  // 3. New round for same target supersedes an older unsent pending wake
  bridge.connectionState = 'offline'
  await watcher.reserveTask({ task_id: 'thread_r2', kind: 'thread', thread_id: 'sameThread02' })
  await watcher.bindTask('thread_r2', { thread_id: 'sameThread02' })
  await emitHook('chat.message.didReceive', {
    threadId: 'sameThread02',
    message: { id: 'm2', role: 'assistant', text: '旧轮结果' },
  })
  assert.equal((await mcpStore.getTask('thread_r2')).wake_status, 'pending')

  await watcher.reserveTask({ task_id: 'thread_r3', kind: 'thread', thread_id: 'sameThread02' })
  assert.equal((await mcpStore.getTask('thread_r2')).wake_status, 'superseded')
  bridge.connectionState = 'online'
  bridge.emit('connection', { state: 'online' })
  await new Promise(r => setTimeout(r, 40))
  assert.equal(bridge.sent.length, 1) // superseded old pending wake was NOT sent!
})

test('parseHerdrChats preserves tab_id/sessionId/sleeping from JSON and strips [sleeping] from native text', () => {
  const jsonRows = parseHerdrChats(JSON.stringify([
    { pane_id: 'hc:t70', status: 'idle', agent: 'codex', title: 'Tab 1 — hi', sleeping: true, tab_id: 'hc:tb70', workspace_id: 'hc:ws70' },
    { pane: 'hc:t71', status: 'asleep', agent: 'claude', title: 'resting', tabId: 'hc:tb71', workspace_id: 'hc:ws70' },
    { pane: 'hc:t72', status: 'working', agent: null, title: null, sleeping: false, sessionId: 'explicit-session', tab_id: 'hc:tb72' },
  ]))
  assert.deepEqual(jsonRows[0], {
    pane: 'hc:t70', status: 'idle', rawStatus: 'idle',
    sessionId: 'hc:ws70/hc:tb70/codex', tabId: 'hc:tb70', sleeping: true, agent: 'codex', title: 'Tab 1 — hi',
  })
  assert.equal(jsonRows[1].status, 'idle')
  assert.equal(jsonRows[1].sleeping, true)
  assert.equal(jsonRows[1].sessionId, 'hc:ws70/hc:tb71/claude')
  assert.equal(jsonRows[1].tabId, 'hc:tb71')
  assert.equal(jsonRows[2].sessionId, 'explicit-session')
  assert.equal(jsonRows[2].sleeping, false)

  const native = parseHerdrChats([
    'hc:t5b     codex  idle          Tab 1 — okok，那就这样？  [sleeping]',
    'hc:t73 claude asleep Quiet title',
    'hc:t74 codex sleeping Also quiet',
  ].join('\n'))
  assert.equal(native[0].status, 'idle')
  assert.equal(native[0].sleeping, true)
  assert.equal(native[0].title, 'Tab 1 — okok，那就这样？')
  assert.equal(native[0].sessionId, null)
  assert.equal(native[0].tabId, null)
  assert.deepEqual(native.slice(1).map(r => [r.pane, r.status, r.sleeping]), [
    ['hc:t73', 'idle', true],
    ['hc:t74', 'idle', true],
  ])
})

test('createHerdrWatcherRunner maps /api/herdr/workspaces loopback JSON and passes other commands through', async () => {
  const fetchCalls = []
  const fetchImpl = async (url, options) => {
    fetchCalls.push({ url: String(url), options })
    return {
      ok: true,
      json: async () => ({
        workspaces: [
          {
            workspace_id: 'hc:ws1',
            chats: [
              { pane_id: 'hc:t5h', tab_id: 'hc:tb1', agent: 'codex', status: 'idle', title: 'Tab 1', sleeping: true },
              { pane_id: 'hc:tShell', tab_id: null, agent: null, status: 'unknown', title: null, sleeping: false },
              { status: 'idle' },
            ],
          },
          { workspace_id: 'hc:ws2', chats: [] },
        ],
      }),
    }
  }
  const runnerCalls = []
  const runner = async (args, options) => {
    runnerCalls.push({ args, options })
    return { stdout: 'cli-output', code: 0 }
  }
  const wrapped = createHerdrWatcherRunner(runner, { almaApiBase: 'http://127.0.0.1:23001', fetchImpl })
  const controller = new AbortController()
  const res = await wrapped(['herdr', 'chats'], { timeoutMs: 1234, signal: controller.signal })
  assert.equal(res.code, 0)
  assert.equal(runnerCalls.length, 0)
  assert.equal(fetchCalls.length, 1)
  assert.equal(fetchCalls[0].url, 'http://127.0.0.1:23001/api/herdr/workspaces')
  assert.equal(fetchCalls[0].options.method, 'GET')
  assert.equal(fetchCalls[0].options.redirect, 'error')
  assert.ok(fetchCalls[0].options.signal instanceof AbortSignal)
  assert.deepEqual(JSON.parse(res.stdout), [
    {
      pane: 'hc:t5h', status: 'idle', agent: 'codex', title: 'Tab 1', sleeping: true,
      tab_id: 'hc:tb1', workspace_id: 'hc:ws1', sessionId: 'hc:ws1/hc:tb1/codex',
    },
    {
      pane: 'hc:tShell', status: 'unknown', agent: null, title: null, sleeping: false,
      tab_id: null, workspace_id: 'hc:ws1', sessionId: null,
    },
  ])
  const parsed = parseHerdrChats(res.stdout)
  assert.equal(parsed[0].sessionId, 'hc:ws1/hc:tb1/codex')
  assert.equal(parsed[0].tabId, 'hc:tb1')
  assert.equal(parsed[0].sleeping, true)

  const readRes = await wrapped(['herdr', 'read', '--pane', 'hc:t5h'], { timeoutMs: 9 })
  assert.equal(readRes.stdout, 'cli-output')
  assert.equal(fetchCalls.length, 1)
  assert.deepEqual(runnerCalls.at(-1).args, ['herdr', 'read', '--pane', 'hc:t5h'])
  await wrapped(['herdr', 'new', 'task'], {})
  assert.equal(fetchCalls.length, 1)
})

test('createHerdrWatcherRunner returns [] for empty workspaces and falls back on non-loopback, HTTP 500, network and malformed responses', async () => {
  let runnerCalls = 0
  const runner = async () => {
    runnerCalls += 1
    return { stdout: 'fallback-cli', code: 0 }
  }
  const empty = createHerdrWatcherRunner(runner, {
    almaApiBase: 'http://localhost:23001',
    fetchImpl: async () => ({ ok: true, json: async () => ({ workspaces: [] }) }),
  })
  assert.deepEqual(await empty(['herdr', 'chats'], {}), { stdout: '[]', code: 0 })
  const emptyChats = createHerdrWatcherRunner(runner, {
    almaApiBase: 'http://127.0.0.1:23001',
    fetchImpl: async () => ({ ok: true, json: async () => ({ workspaces: [{ workspace_id: 'hc:ws', chats: [] }] }) }),
  })
  assert.deepEqual(await emptyChats(['herdr', 'chats'], {}), { stdout: '[]', code: 0 })
  assert.equal(runnerCalls, 0)

  let fetchCalled = false
  const trackingFetch = async () => { fetchCalled = true; return { ok: true, json: async () => ({ workspaces: [] }) } }
  for (const almaApiBase of ['https://example.com:23001', 'http://user:pass@127.0.0.1:23001', 'ftp://127.0.0.1:23001', 'not a url']) {
    fetchCalled = false
    const wrapped = createHerdrWatcherRunner(runner, { almaApiBase, fetchImpl: trackingFetch })
    assert.equal((await wrapped(['herdr', 'chats'], {})).stdout, 'fallback-cli')
    assert.equal(fetchCalled, false)
  }

  const fallbacks = [
    async () => ({ ok: false, status: 500, json: async () => ({}) }),
    async () => { throw new Error('ECONNREFUSED') },
    async () => ({ ok: true, json: async () => ({ nope: 1 }) }),
    async () => ({ ok: true, json: async () => { throw new Error('bad json') } }),
  ]
  for (const fetchImpl of fallbacks) {
    const wrapped = createHerdrWatcherRunner(runner, { almaApiBase: 'http://127.0.0.1:23001', fetchImpl })
    assert.equal((await wrapped(['herdr', 'chats'], {})).stdout, 'fallback-cli')
  }
  assert.ok(runnerCalls >= 8)
})

test('watched pane_id reuse cancels without reading the reused pane', async t => {
  let sessionId = 'S_OLD'
  let paneStatus = 'idle'
  let paneOutput = 'original output\n'
  let readCalls = 0
  const runner = async args => {
    if (args[0] === 'herdr' && args[1] === 'chats') {
      return {
        stdout: JSON.stringify([{
          pane: 'hc:tReuse', status: paneStatus, agent: 'codex', title: 't', sleeping: false,
          tabId: `tab-${sessionId}`, sessionId,
        }]),
        code: 0,
      }
    }
    if (args[0] === 'herdr' && args[1] === 'read') {
      readCalls += 1
      return { stdout: paneOutput, stderr: '', code: 0 }
    }
    throw new Error(`unexpected ${args.join(' ')}`)
  }
  const { mcpStore, watcher, sent } = await makeWatcher(t, { runner, pollIntervalMs: 60_000 })

  await watcher.reserveTask({ task_id: 'herdr_reuse', kind: 'herdr', pane: 'hc:tReuse' })
  const reserved = await mcpStore.getTask('herdr_reuse')
  assert.equal(reserved.pane_session_id, 'S_OLD')
  assert.equal(reserved.baseline.sessionId, 'S_OLD')
  assert.equal(reserved.baseline.sleeping, false)
  await watcher.bindTask('herdr_reuse', { pane: 'hc:tReuse' })

  paneStatus = 'working'
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 0)
  const readsBeforeReuse = readCalls

  // Original pane closed and its pane_id was reused by another session/project.
  sessionId = 'S_NEW'
  paneStatus = 'idle'
  paneOutput = 'OTHER PROJECT SECRET\n'
  await watcher.pollHerdrOnce()

  assert.equal(readCalls, readsBeforeReuse)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /状态: cancelled/)
  assert.match(sent[0].text, /已被其他会话复用/)
  assert.doesNotMatch(sent[0].text, /OTHER PROJECT SECRET/)
  const record = await mcpStore.getTask('herdr_reuse')
  assert.equal(record.status, 'cancelled')
  assert.doesNotMatch(record.summary || '', /OTHER PROJECT SECRET/)
  assert.equal(record.last_pane_session_id, 'S_OLD')

  const reopened = new McpStateStore(mcpStore.path)
  await reopened.init()
  const persisted = await reopened.getTask('herdr_reuse')
  assert.equal(persisted.pane_session_id, 'S_OLD')
  assert.equal(persisted.last_pane_session_id, 'S_OLD')
  assert.equal(persisted.baseline.sessionId, 'S_OLD')
})

test('herdr new ignores stale pre-dispatch sessionId until new session appears and then locks it', async t => {
  let sessionId = 'S_OLD'
  let paneStatus = 'idle'
  let paneOutput = 'new pane output\n'
  const runner = async args => {
    if (args[0] === 'herdr' && args[1] === 'chats') {
      return {
        stdout: JSON.stringify([{
          pane: 'hc:tStale', status: paneStatus, agent: 'codex', title: 't', sleeping: false,
          tabId: `tab-${sessionId}`, sessionId,
        }]),
        code: 0,
      }
    }
    if (args[0] === 'herdr' && args[1] === 'read') return { stdout: paneOutput, stderr: '', code: 0 }
    throw new Error(`unexpected ${args.join(' ')}`)
  }
  const { mcpStore, watcher, sent } = await makeWatcher(t, { runner, pollIntervalMs: 60_000 })

  // Pre-dispatch capture sees the old session currently occupying the pane_id.
  await watcher.reserveTask({ task_id: 'herdr_stale_new', kind: 'herdr' })
  const reserved = await mcpStore.getTask('herdr_stale_new')
  assert.equal(reserved.existedBeforeDispatch, false)
  assert.equal(reserved.baseline.paneSessions['hc:tStale'], 'S_OLD')
  assert.deepEqual(reserved.baseline.paneIds, ['hc:tStale'])
  await watcher.bindTask('herdr_stale_new', { pane: 'hc:tStale' })

  // Stale old session, idle and then working: neither locks nor counts as ours.
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 0)
  assert.equal((await mcpStore.getTask('herdr_stale_new')).pane_session_id, null)
  paneStatus = 'working'
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 0)
  const staleRecord = await mcpStore.getTask('herdr_stale_new')
  assert.equal(staleRecord.pane_session_id, null)
  assert.equal(staleRecord.seen_working, false)

  // The genuinely new session appears (still idle while initializing): lock it, do not complete.
  sessionId = 'S_NEW'
  paneStatus = 'idle'
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 0)
  const lockedRecord = await mcpStore.getTask('herdr_stale_new')
  assert.equal(lockedRecord.pane_session_id, 'S_NEW')
  assert.equal(lockedRecord.seen_working, false)

  paneStatus = 'working'
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 0)
  paneStatus = 'idle'
  paneOutput = 'brand new done\n'
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /brand new done/)
  const completed = await mcpStore.getTask('herdr_stale_new')
  assert.equal(completed.status, 'completed')
  assert.equal(completed.last_pane_session_id, 'S_NEW')
})

test('herdr new ignores sessionId left by previous terminal task on reused pane id', async t => {
  let sessionId = 'S_OLD'
  let paneStatus = 'idle'
  let paneOutput = 'A output\n'
  let chatsVisible = true
  const runner = async args => {
    if (args[0] === 'herdr' && args[1] === 'chats') {
      if (!chatsVisible) return { stdout: '[]', code: 0 }
      return {
        stdout: JSON.stringify([{
          pane: 'hc:tPrev', status: paneStatus, agent: 'codex', title: 't', sleeping: false,
          tabId: `tab-${sessionId}`, sessionId,
        }]),
        code: 0,
      }
    }
    if (args[0] === 'herdr' && args[1] === 'read') return { stdout: paneOutput, stderr: '', code: 0 }
    throw new Error(`unexpected ${args.join(' ')}`)
  }
  const { mcpStore, watcher, sent } = await makeWatcher(t, { runner, pollIntervalMs: 60_000 })

  await watcher.reserveTask({ task_id: 'herdr_prev_a', kind: 'herdr', pane: 'hc:tPrev' })
  await watcher.bindTask('herdr_prev_a', { pane: 'hc:tPrev' })
  paneStatus = 'working'
  await watcher.pollHerdrOnce()
  paneStatus = 'idle'
  paneOutput = 'A done\n'
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /A done/)
  assert.equal((await mcpStore.getTask('herdr_prev_a')).last_pane_session_id, 'S_OLD')

  // Pane closed before the next dispatch; pre-dispatch capture sees no row for it.
  chatsVisible = false
  await watcher.reserveTask({ task_id: 'herdr_prev_b', kind: 'herdr' })
  const reservedB = await mcpStore.getTask('herdr_prev_b')
  assert.deepEqual(reservedB.baseline.paneSessions, {})
  await watcher.bindTask('herdr_prev_b', { pane: 'hc:tPrev' })

  // A stale row carrying the previous terminal session must be ignored.
  chatsVisible = true
  sessionId = 'S_OLD'
  paneStatus = 'idle'
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 1)
  assert.equal((await mcpStore.getTask('herdr_prev_b')).pane_session_id, null)

  sessionId = 'S_NEW'
  paneStatus = 'idle'
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 1)
  assert.equal((await mcpStore.getTask('herdr_prev_b')).pane_session_id, 'S_NEW')

  paneStatus = 'working'
  await watcher.pollHerdrOnce()
  paneStatus = 'idle'
  paneOutput = 'B done\n'
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 2)
  assert.match(sent[1].text, /B done/)
  assert.equal((await mcpStore.getTask('herdr_prev_b')).status, 'completed')
})

test('sleeping herdr send stays watching while asleep unchanged, then completes after wake working->idle sleeping', async t => {
  let paneStatus = 'idle'
  let sleeping = true
  let paneOutput = 'sleeping baseline\n'
  const runner = async args => {
    if (args[0] === 'herdr' && args[1] === 'chats') {
      return {
        stdout: JSON.stringify([{
          pane: 'hc:tSleep', status: paneStatus, agent: 'codex', title: 'sleepy', sleeping,
          tabId: 'tab-S_SLEEP', sessionId: 'S_SLEEP',
        }]),
        code: 0,
      }
    }
    if (args[0] === 'herdr' && args[1] === 'read') return { stdout: paneOutput, stderr: '', code: 0 }
    throw new Error(`unexpected ${args.join(' ')}`)
  }
  const { mcpStore, watcher, sent } = await makeWatcher(t, { runner, pollIntervalMs: 60_000 })

  await watcher.reserveTask({ task_id: 'herdr_sleep', kind: 'herdr', pane: 'hc:tSleep' })
  const reserved = await mcpStore.getTask('herdr_sleep')
  assert.equal(reserved.baseline.sleeping, true)
  assert.equal(reserved.baseline.status, 'idle')
  assert.equal(reserved.pane_session_id, 'S_SLEEP')
  await watcher.bindTask('herdr_sleep', { pane: 'hc:tSleep' })

  // Still sleeping with unchanged output before seen_working: keep watching.
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 0)
  assert.equal((await mcpStore.getTask('herdr_sleep')).status, 'watching')
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 0)

  // Wakes up and works.
  sleeping = false
  paneStatus = 'working'
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 0)
  assert.equal((await mcpStore.getTask('herdr_sleep')).seen_working, true)

  // Goes idle again and already back to sleeping between ticks: still completed.
  paneStatus = 'idle'
  sleeping = true
  paneOutput = 'woken and done\n'
  await watcher.pollHerdrOnce()
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /woken and done/)
  const completed = await mcpStore.getTask('herdr_sleep')
  assert.equal(completed.status, 'completed')
  assert.equal(completed.seen_working, true)
  assert.equal(completed.last_pane_session_id, 'S_SLEEP')
})
