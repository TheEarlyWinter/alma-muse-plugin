import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { McpStateStore } from '../core/mcp-state.mjs'
import { McpCompletionWatcher, parseHerdrChats, sanitizeSummary } from '../core/mcp-watcher.mjs'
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
  assert.deepEqual(jsonRows, [{ pane: 'hc:t60', status: 'done', rawStatus: 'done' }])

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
