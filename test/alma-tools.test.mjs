import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ALMA_TOOL_DEFINITIONS,
  createAlmaDispatchTools,
  createDispatchRunner,
  guardPromptFlag,
  parsePaneId,
  parseThreadId,
  sliceUtf16,
  splitUtf16,
} from '../core/alma-tools.mjs'
import { McpStateStore } from '../core/mcp-state.mjs'
import { StateStore } from '../core/state.mjs'

async function makeStores(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-tools-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const mcpStore = new McpStateStore(path.join(dir, 'mcp-state.json'))
  const stateStore = new StateStore(path.join(dir, 'state.json'))
  await mcpStore.init()
  await stateStore.init()
  return { dir, mcpStore, stateStore }
}

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = str.charCodeAt(i + 1)
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return true
      i += 1
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return true
    }
  }
  return false
}

test('createDispatchRunner enforces shell:false, resolves Windows .cmd launcher statically, passes stdin and wraps timeouts', async () => {
  const calls = []
  const runner = createDispatchRunner({
    platform: 'win32',
    resolveCommand: () => ({ file: 'C:\\Alma\\bun.exe', prefix: ['C:\\Alma\\cli\\alma'], source: 'alma.cmd' }),
    execFileImpl: async (file, argv, opts) => {
      calls.push({ file, argv, opts })
      if (argv.includes('timeout-case')) {
        throw Object.assign(new Error('Process killed'), { killed: true, signal: 'SIGTERM' })
      }
      return { stdout: 'ok', stderr: '', code: 0, signal: null }
    },
    timeoutMs: 4321,
  })

  const res = await runner(['thread', 'send', 'abc12345', '--file', '-'], { stdin: 'hello via stdin' })
  assert.equal(res.stdout, 'ok')
  assert.equal(calls[0].file, 'C:\\Alma\\bun.exe')
  assert.deepEqual(calls[0].argv, ['C:\\Alma\\cli\\alma', 'thread', 'send', 'abc12345', '--file', '-'])
  assert.equal(calls[0].opts.shell, false)
  assert.equal(calls[0].opts.windowsHide, true)
  assert.equal(calls[0].opts.input, 'hello via stdin')
  assert.equal(calls[0].opts.timeout, 4321)

  await assert.rejects(
    () => runner(['timeout-case'], { timeoutMs: 1500 }),
    err => err.code === 'ALMA_CLI_TIMEOUT' && err.ambiguous === true && err.rpcCode === -32004,
  )
})

test('parameter validation and flag injection defenses reject all malformed inputs with rpcCode -32602', async t => {
  const { mcpStore, stateStore } = await makeStores(t)
  const { tools } = createAlmaDispatchTools({
    runner: async () => { throw new Error('runner should not be invoked for invalid params') },
    mcpStore,
    stateStore,
  })

  const expectInvalid = async fn => {
    await assert.rejects(fn, err => err.rpcCode === -32602)
  }

  await expectInvalid(() => tools.alma_list_threads({ query: '--all' }))
  await expectInvalid(() => tools.alma_list_threads({ project: '-bad' }))
  await expectInvalid(() => tools.alma_list_threads({ limit: 0 }))
  await expectInvalid(() => tools.alma_list_threads({ sort: 'random' }))
  await expectInvalid(() => tools.alma_usage_summary({ since: 'last week' }))
  await expectInvalid(() => tools.alma_usage_summary({ until: '2027/01/02' }))
  await expectInvalid(() => tools.alma_usage_summary({ by: 'user' }))
  await expectInvalid(() => tools.alma_herdr_dispatch({ agent: 'codex', task: 'hi' })) // missing workspace & cwd
  await expectInvalid(() => tools.alma_herdr_dispatch({ agent: '--evil', task: 'hi', workspace: 'muse-bot' }))
  await expectInvalid(() => tools.alma_herdr_dispatch({ agent: 'codex', task: 'hi', workspace: '-bad' }))
  await expectInvalid(() => tools.alma_herdr_dispatch({ agent: 'codex', task: 'hi', cwd: '-bad' }))
  await expectInvalid(() => tools.alma_herdr_dispatch({ agent: 'codex', task: 'hi', workspace: 'muse-bot', model: '--bad' }))
  await expectInvalid(() => tools.alma_herdr_dispatch({ agent: 'codex', task: 'hi', workspace: 'muse-bot', effort: 'turbo' }))
  await expectInvalid(() => tools.alma_herdr_send({ pane: '--pane', task: 'hi' }))
  await expectInvalid(() => tools.alma_herdr_read({ pane: '-bad' }))
  await expectInvalid(() => tools.alma_herdr_read({ pane: 'hc:t55', lines: 10, start_line: 8, end_line: 3 }))
  await expectInvalid(() => tools.alma_herdr_answer({ pane: 'hc:t55' }))
  await expectInvalid(() => tools.alma_herdr_answer({ pane: 'hc:t55', text: 'hello' }))
  await expectInvalid(() => tools.alma_thread_dispatch({ prompt: 'hi', thread_id: '--bad' }))
  await expectInvalid(() => tools.alma_thread_dispatch({ prompt: 'hi', thread_id: 'thread01', project: 'proj1' }))
  await expectInvalid(() => tools.alma_thread_read({ thread_id: '-bad' }))
  await expectInvalid(() => tools.alma_thread_search({ thread_id: 'thread01', query: '--json' }))
  await expectInvalid(() => tools.alma_thread_notify({ text: 'hi' })) // no thread_id & no resolver
  await expectInvalid(() => tools.alma_thread_notify({ text: 'hi', thread_id: 'thread01', idempotency_key: 'bad key with spaces' }))
  await expectInvalid(() => tools.alma_task_status({ task_id: '-bad' }))
  await expectInvalid(() => tools.alma_cancel_watch({ task_id: '' }))
})

test('guardPromptFlag and alma_thread_dispatch route long or flag-like prompts via --file - stdin', async t => {
  const { mcpStore, stateStore } = await makeStores(t)
  const calls = []
  const { tools } = createAlmaDispatchTools({
    runner: async (args, opts) => {
      calls.push({ args, opts })
      return { stdout: 'thread_id: myd1234567\n', stderr: '', code: 0, signal: null }
    },
    mcpStore,
    stateStore,
  })

  assert.equal(guardPromptFlag('--model'), ' --model')
  assert.equal(guardPromptFlag('-v'), ' -v')
  assert.equal(guardPromptFlag('normal text'), 'normal text')

  // Short normal prompt -> positional argv
  const shortRes = await tools.alma_thread_dispatch({ prompt: '总结一下状态', title: '状态检查', model: 'gpt-6.3' })
  assert.equal(shortRes.thread_id, 'myd1234567')
  assert.equal(shortRes.watched, true)
  assert.deepEqual(calls[0].args, ['thread', 'spawn', '--model', 'gpt-6.3', '状态检查', '总结一下状态'])
  assert.equal(calls[0].opts.stdin, undefined)

  // Flag-like prompt -> --file - + verbatim stdin, guarded auto-title
  await tools.alma_thread_dispatch({ prompt: '--model=evil' })
  assert.deepEqual(calls[1].args, ['thread', 'spawn', ' --model=evil', '--file', '-'])
  assert.equal(calls[1].opts.stdin, '--model=evil')

  // Long prompt (> 4000 chars) on existing thread -> thread send ... --file - + stdin
  const longPrompt = '长'.repeat(4005)
  const contRes = await tools.alma_thread_dispatch({ thread_id: 'myd1234567', prompt: longPrompt, effort: 'high' })
  assert.equal(contRes.thread_id, 'myd1234567')
  assert.deepEqual(calls[2].args, ['thread', 'send', 'myd1234567', '--effort', 'high', '--file', '-'])
  assert.equal(calls[2].opts.stdin, longPrompt)

  // Watched tasks recorded and cancelable
  const status = await tools.alma_task_status()
  assert.equal(status.tasks.length, 3)
  const single = await tools.alma_task_status({ task_id: contRes.task_id })
  assert.equal(single.tasks.length, 1)
  assert.equal(single.tasks[0].status, 'watching')

  const cancel = await tools.alma_cancel_watch({ task_id: contRes.task_id })
  assert.equal(cancel.cancelled, true)
  assert.equal((await tools.alma_task_status({ task_id: contRes.task_id })).tasks[0].status, 'cancelled')
})

test('herdr dispatch, send, answer and timeout ambiguity tracking work end-to-end', async t => {
  const { mcpStore, stateStore } = await makeStores(t)
  const calls = []
  const { tools } = createAlmaDispatchTools({
    runner: async (args, opts) => {
      calls.push({ args, opts })
      if (args.includes('timeout-send')) {
        throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' })
      }
      if (args[0] === 'herdr' && args[1] === 'new') {
        return { stdout: 'Opened pane hc:t99\n', stderr: '', code: 0, signal: null }
      }
      return { stdout: 'ok\n', stderr: '', code: 0, signal: null }
    },
    mcpStore,
    stateStore,
  })

  const dispatched = await tools.alma_herdr_dispatch({
    agent: 'codex',
    workspace: 'muse-bot',
    title: '--title',
    task: '--cwd',
    effort: 'medium',
  })
  assert.equal(dispatched.pane, 'hc:t99')
  assert.deepEqual(calls[0].args, [
    'herdr', 'new', '--workspace', 'muse-bot', '--agent', 'codex', '--effort', 'medium', '--title', ' --title', ' --cwd',
  ])

  const answered = await tools.alma_herdr_answer({ pane: 'hc:t99', option: 2, text: '--submit', submit: true })
  assert.equal(answered.ok, true)
  assert.deepEqual(calls[1].args, ['herdr', 'answer', '--pane', 'hc:t99', '--option', '2', '--text', ' --submit', '--submit'])

  // Ambiguous timeout on existing pane keeps watch marked dispatch_uncertain
  await assert.rejects(
    () => tools.alma_herdr_send({ pane: 'hc:t99', task: 'timeout-send' }),
    err => err.code === 'ALMA_CLI_TIMEOUT' && err.ambiguous === true && /Check task /.test(err.message),
  )
  const tasks = (await tools.alma_task_status()).tasks
  const uncertain = tasks.find(task => task.dispatch_uncertain === true)
  assert.ok(uncertain)
  assert.equal(uncertain.pane, 'hc:t99')
  assert.equal(uncertain.status, 'watching')
})

test('UTF-16 surrogate-safe slicing in alma_herdr_read and alma_thread_read never produces lone surrogates', async t => {
  const { mcpStore, stateStore } = await makeStores(t)
  const sample = '你好🚀测试🧪完成🎉!\n第二行🔥数据\n'
  const { tools } = createAlmaDispatchTools({
    runner: async args => {
      if (args[0] === 'herdr' && args[1] === 'read') return { stdout: sample, stderr: '', code: 0, signal: null }
      if (args[0] === 'thread' && args[1] === 'messages') {
        const offset = Number(args[args.indexOf('--offset') + 1])
        return { stdout: `Scope: thread\nPage offset=${offset}, total=25\n\n${sample}`, stderr: '', code: 0, signal: null }
      }
      throw new Error(`unexpected ${args.join(' ')}`)
    },
    mcpStore,
    stateStore,
  })

  // Page through herdr_read with max_chars=3 (splits right across emoji surrogate pairs)
  let offset = 0
  let rebuilt = ''
  let snapshot
  while (offset !== null) {
    const page = await tools.alma_herdr_read({ pane: 'hc:t55', char_offset: offset, max_chars: 3, snapshot })
    assert.equal(hasLoneSurrogate(page.text), false)
    snapshot ??= page.snapshot
    rebuilt += page.text
    offset = page.next_char_offset
  }
  assert.equal(rebuilt, sample)

  // Snapshot mismatch fails cleanly
  await assert.rejects(
    () => tools.alma_herdr_read({ pane: 'hc:t55', snapshot: '0'.repeat(64) }),
    err => err.code === 'PANE_SNAPSHOT_CHANGED',
  )

  // Thread read auto-jumps to latest page (total=25, limit=10 -> offset=15) and pages safely
  const tPage1 = await tools.alma_thread_read({ thread_id: 'thread01', limit: 10, max_chars: 3 })
  assert.equal(tPage1.offset, 15)
  assert.equal(tPage1.next_offset, null)
  assert.equal(hasLoneSurrogate(tPage1.text), false)
  assert.ok(tPage1.next_char_offset !== null)

  // Direct helper checks
  assert.equal(sliceUtf16('A🚀B', 2, 2).text, '🚀')
  assert.equal(splitUtf16('🚀'.repeat(5), 3).every(part => !hasLoneSurrogate(part)), true)
})

test('alma_thread_notify defaults no_context:true, chunks safely, deduplicates idempotency_key and supports all 14 tool schemas', async t => {
  const { mcpStore, stateStore } = await makeStores(t)
  const sent = []
  const { tools, toolDefs } = createAlmaDispatchTools({
    runner: async args => {
      sent.push(args)
      return { stdout: `Notice added to thread thread01 (message msg_${sent.length})`, stderr: '', code: 0, signal: null }
    },
    mcpStore,
    stateStore,
    resolveAuthorizedNotifyThread: async requested => requested ?? 'thread01',
  })

  assert.equal(toolDefs.length, 14)
  assert.deepEqual(Object.keys(tools).sort(), ALMA_TOOL_DEFINITIONS.map(d => d.name).sort())

  // Default no_context: true + idempotency dedupe
  const r1 = await tools.alma_thread_notify({ text: '任务已完成', idempotency_key: 'job:1' })
  assert.equal(r1.ok, true)
  assert.equal(r1.no_context, true)
  assert.equal(r1.deduplicated, false)
  assert.equal(r1.message_id, 'msg_1')
  assert.deepEqual(sent[0], ['thread', 'notify', 'thread01', '--no-context', '任务已完成'])

  const r2 = await tools.alma_thread_notify({ text: '任务已完成', idempotency_key: 'job:1' })
  assert.equal(r2.deduplicated, true)
  assert.equal(r2.message_id, 'msg_1')
  assert.equal(sent.length, 1)

  // Multi-part UTF-16 chunking (>8000 chars)
  const big = '🚀'.repeat(4500) // 9000 UTF-16 code units
  const multi = await tools.alma_thread_notify({ text: big, no_context: false, idempotency_key: 'big:1' })
  assert.equal(multi.part_count, 2)
  assert.equal(multi.no_context, false)
  assert.equal(sent.length, 3)
  assert.equal(hasLoneSurrogate(sent[1].at(-1)), false)
  assert.equal(hasLoneSurrogate(sent[2].at(-1)), false)

  // ID parsers sanity & notify annotation honesty (A-09)
  assert.equal(parseThreadId('Created thread\nmyd1234567\n'), 'myd1234567')
  assert.equal(parsePaneId('pane: hc:t42 ready'), 'hc:t42')
  const notifyDef = toolDefs.find(def => def.name === 'alma_thread_notify')
  assert.equal(notifyDef.annotations.idempotentHint, false)

  // A-06: if idempotency persistence fails AFTER Alma CLI already delivered, still report delivered receipt
  const { tools: flakyTools } = createAlmaDispatchTools({
    runner: async () => ({ stdout: 'Notice added to thread thread01 (message msg_delivered)', stderr: '', code: 0, signal: null }),
    mcpStore,
    stateStore: {
      findNotifyIdempotency: async () => undefined,
      recordNotifyIdempotency: async () => { throw new Error('disk full') },
    },
    resolveAuthorizedNotifyThread: async requested => requested ?? 'thread01',
  })
  const delivered = await flakyTools.alma_thread_notify({ text: '已送达', idempotency_key: 'disk:1' })
  assert.equal(delivered.ok, true)
  assert.equal(delivered.message_id, 'msg_delivered')
  assert.equal(delivered.idempotency_recorded, false)
})

test('read tools: alma_list_workspaces, alma_list_models, alma_list_threads, alma_usage_summary, alma_thread_search', async t => {
  const { mcpStore, stateStore } = await makeStores(t)
  const { tools } = createAlmaDispatchTools({
    runner: async args => {
      if (args[0] === 'herdr' && args[1] === 'workspaces') return { stdout: 'ws1 muse-bot', stderr: '', code: 0 }
      if (args[0] === 'herdr' && args[1] === 'chats') return { stdout: 'hc:t55 agy', stderr: '', code: 0 }
      if (args[0] === 'providers') return { stdout: 'openai', stderr: '', code: 0 }
      if (args[0] === 'models') return { stdout: 'gpt-6.3', stderr: '', code: 0 }
      if (args[0] === 'threads') return { stdout: JSON.stringify([{ id: 'thread01', title: 'Main' }]), stderr: '', code: 0 }
      if (args[0] === 'thread' && args[1] === 'search') return { stdout: JSON.stringify([{ id: 'thread02' }]), stderr: '', code: 0 }
      if (args[0] === 'usage') return { stdout: JSON.stringify({ totalTokens: 42, activityData: [1, 2, 3] }), stderr: '', code: 0 }
      if (args[0] === 'messages' && args[1] === 'search') return { stdout: JSON.stringify([{ snippet: 'hit' }]), stderr: '', code: 0 }
      throw new Error(`unexpected ${args.join(' ')}`)
    },
    mcpStore,
    stateStore,
  })

  assert.deepEqual(await tools.alma_list_workspaces(), { workspaces: 'ws1 muse-bot', chats: 'hc:t55 agy' })
  assert.deepEqual(await tools.alma_list_models(), { providers: 'openai', models: 'gpt-6.3' })
  const listed = await tools.alma_list_threads({ limit: 10, include_cron: true })
  assert.equal(listed.mode, 'list')
  assert.equal(listed.count, 1)
  const searched = await tools.alma_list_threads({ query: 'muse', sort: 'time' })
  assert.equal(searched.mode, 'search')
  assert.equal(searched.count, 1)
  const usageDefault = await tools.alma_usage_summary({ since: '7d' })
  assert.equal(usageDefault.activity_omitted, true)
  assert.equal(usageDefault.usage.activityData, undefined)
  const usageFull = await tools.alma_usage_summary({ since: '7d', include_activity: true })
  assert.deepEqual(usageFull.usage.activityData, [1, 2, 3])
  const msgSearch = await tools.alma_thread_search({ thread_id: 'thread01', query: 'hello', role: 'assistant', limit: 5 })
  assert.deepEqual(msgSearch.results, [{ snippet: 'hit' }])
})
