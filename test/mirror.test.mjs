import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { getThreadRunStatus, sendThreadMessage } from '../core/alma-cli.mjs'
import { MirrorCoordinator } from '../core/mirror.mjs'
import { OpenAICompatServer } from '../core/openai-compat.mjs'
import { OriginBinder } from '../core/origin.mjs'
import { ProactiveSync } from '../core/proactive.mjs'
import { MuseServer } from '../core/server.mjs'
import { StateStore } from '../core/state.mjs'

const almaEnvelope = text =>
  `[Context: <reminder>Authoritative Local DateTime: 2027-01-02 05:10:00 (Saturday, UTC+8).</reminder>\nTHREAD ID - thread01.]\n\n` +
  `[Message sent-at: 2027-01-01 21:10:00 Fri (UTC, UTC+00:00) sender local time (= 2027-01-01T21:10:00.000Z).]\n${text}`

function callCompat(server, { messages, stream = true, tools } = {}) {
  const payload = { messages, stream, model: 'muse', ...(tools ? { tools } : {}) }
  const req = Object.assign(new EventEmitter(), {
    url: '/v1/chat/completions', method: 'POST',
    headers: { authorization: `Bearer ${server.localApiKey}` },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(payload))
      this.complete = true
      this.emit('close')
    },
  })
  const res = Object.assign(new EventEmitter(), {
    body: '', writeHead(status, headers) { this.status = status; this.headers = headers },
    write(data) { this.body += data; return true },
    end(data = '') { this.body += data; this.writableEnded = true },
    frames() {
      return this.body.split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6)).choices[0])
    },
    streamText() { return this.frames().map(f => f.delta.content).filter(Boolean).join('') },
    json() { return JSON.parse(this.body) },
  })
  return server.handle(req, res).then(() => res)
}

async function createMirrorRig(t, {
  busy = false, forceMirrorClaimFail = false, downloadExternalUserMedia = false,
  mirrorUnpairedTimeoutMs = 30 * 60 * 1000, mirrorClaimTimeoutMs = 2000,
  dropTicketOnSend = false, tools = null,
} = {}) {
  const dir = await fs.mkdtemp(fileURLToPath(new URL('../.muse-mirror-', import.meta.url)))
  const stateStore = await new StateStore(path.join(dir, 'state.json')).init()
  const events = new EventEmitter()
  const origins = new OriginBinder({ events: { on(name, fn) { events.on(name, fn); return () => events.off(name, fn) } } })
  const mirror = new MirrorCoordinator()
  const bridge = Object.assign(new EventEmitter(), {
    connectionState: 'online', vmId: 'vm1', sent: [], downloads: [],
    resolveSessionForThread: async () => null,
    async send(input) { this.sent.push(input); this.emit('sent', input); return { baseline: 10 } },
    async download({ path: p, dir: d }) {
      this.downloads.push(p)
      return { rows: [{ path: p, file: path.join(d, path.posix.basename(p)) }] }
    },
  })
  const state = { busy }
  const timeline = []
  const mediaRelays = []
  const mirrorResponses = []
  let proactive

  const compat = new OpenAICompatServer({
    bridge, stateStore, origins, mirror, downloadDir: dir, settleMs: 15, replyTimeoutSec: 2,
    runner: async argv => { mediaRelays.push(argv); return { stdout: '', stderr: '' } },
    onTurnStart: sid => proactive.beginTurn(sid),
    onConsumedSeq: (sid, seq) => proactive.markConsumed(sid, seq),
    onTurnComplete: tid => { if (tid) return proactive.onThreadIdle(tid) },
  })
  const server = new MuseServer({ compat, port: 0 })

  const issueTicket = threadId => {
    const out = {}
    events.emit('chat.system.transform', { providerId: 'muse-ai', threadId, systemPrompt: 'system' }, out)
    return out.systemPrompt
  }

  proactive = new ProactiveSync({
    bridge, stateStore, mirror, downloadDir: dir, defaultNotifyThreadId: 'thread01',
    syncExternalUserMessages: true, downloadExternalUserMedia,
    mirrorUnpairedTimeoutMs, mirrorClaimTimeoutMs, forceMirrorClaimFail,
    discover: async () => null,
    runner: async argv => { mediaRelays.push(argv); return { stdout: '', stderr: '' } },
    getRunStatus: async () => ({ activity: { generating: state.busy, sending: 0, queuedSteers: 0 } }),
    notify: async ({ threadId, text, alert, noContext }) => {
      if (state.busy) throw Object.assign(new Error('Busy'), { status: 409 })
      timeline.push({ kind: 'notify', threadId, text, alert, noContext })
    },
    sendThread: async ({ threadId, text }) => {
      if (state.busy) throw Object.assign(new Error('Busy'), { status: 409 })
      timeline.push({ kind: 'send', threadId, text })
      // Simulate Alma's POST /api/threads/:id/send asynchronously triggering /v1/chat/completions
      const sys = dropTicketOnSend ? 'system-without-ticket' : issueTicket(threadId)
      const p = callCompat(server, {
        stream: true,
        tools,
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: almaEnvelope(text) },
        ],
      }).then(res => {
        mirrorResponses.push(res)
        timeline.push({ kind: 'reply', threadId, text: res.streamText(), finish: res.frames().at(-1)?.finish_reason })
      })
      mirrorResponses.pending ??= []
      mirrorResponses.pending.push(p)
      return { ok: true, threadId, started: true }
    },
  })

  t.after(async () => {
    await Promise.allSettled(mirrorResponses.pending ?? [])
    await proactive.dispose()
    await server.close()
    origins.dispose()
    mirror.dispose()
    await fs.rm(dir, { recursive: true, force: true })
  })

  return { bridge, stateStore, origins, mirror, compat, server, proactive, state, timeline, mediaRelays, mirrorResponses, issueTicket, dir }
}

test('sendThreadMessage and getThreadRunStatus enforce loopback-only origins and proper bodies', async () => {
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url, options })
    return { ok: true, status: 202, json: async () => ({ ok: true }) }
  }
  await assert.rejects(async () => sendThreadMessage({ threadId: 'thread01', text: 'hi', almaApiBase: 'https://evil.test', fetchImpl }), /loopback/)
  await assert.rejects(async () => getThreadRunStatus({ threadId: 'thread01', almaApiBase: 'http://evil.test', fetchImpl }), /loopback/)
  await assert.rejects(async () => sendThreadMessage({ threadId: 'thread01', text: '   ', almaApiBase: 'http://127.0.0.1:23001', fetchImpl }), /Text/)
  await getThreadRunStatus({ threadId: 'thread01', almaApiBase: 'http://127.0.0.1:23001', fetchImpl })
  await sendThreadMessage({ threadId: 'thread01', text: '你好', almaApiBase: 'http://127.0.0.1:23001', fetchImpl })
  assert.equal(calls[0].url, 'http://127.0.0.1:23001/api/threads/thread01/run-status')
  assert.equal(calls[0].options.method, 'GET')
  assert.equal(calls[1].url, 'http://127.0.0.1:23001/api/threads/thread01/send')
  assert.deepEqual(JSON.parse(calls[1].options.body), { text: '你好', model: 'plugin:alma-muse-plugin:muse-ai:muse' })
})

test('验收①：官方端连发三条、Muse 回一条，严格按 seq 合并进右侧气泡并接流回复，零重发、重载零重复', async t => {
  const { bridge, proactive, stateStore, timeline, mirrorResponses } = await createMirrorRig(t)
  await stateStore.advanceLastSeenSeq(null, 10)

  bridge.emit('message', { session_id: null, message: { seq: 11, role: 'user', final: true, text: '第一句' } })
  bridge.emit('message', { session_id: null, message: { seq: 12, role: 'user', final: true, text: '第二句' } })
  bridge.emit('message', { session_id: null, message: { seq: 13, role: 'user', final: true, text: '第三句' } })
  await proactive.drain()
  assert.equal(timeline.length, 0, 'waiting for Muse reply before pairing')
  assert.equal(proactive.pendingUserCount(), 3)

  bridge.emit('message', { session_id: null, message: { seq: 14, role: 'assistant', final: true, push: false, text: '收到，三条都看了' } })
  await proactive.drain()
  await Promise.all(mirrorResponses.pending ?? [])

  assert.equal(bridge.sent.length, 0, 'MUST NEVER resend mirrored text to cloud')
  assert.deepEqual(timeline, [
    { kind: 'send', threadId: 'thread01', text: '第一句\n\n第二句\n\n第三句' },
    { kind: 'reply', threadId: 'thread01', text: '收到，三条都看了', finish: 'stop' },
  ])
  assert.equal(await stateStore.getLastSeenSeq(null), 14)
  assert.equal(proactive.pendingUserCount(), 0)
  const disk = await new StateStore(stateStore.path).read()
  assert.equal(disk.recentProactive[0].status, 'mirrored')

  // Replay via opened after restart must produce zero duplicate sends.
  bridge.emit('opened', { session_id: null, messages: [
    { seq: 11, role: 'user', final: true, text: '第一句' },
    { seq: 12, role: 'user', final: true, text: '第二句' },
    { seq: 13, role: 'user', final: true, text: '第三句' },
    { seq: 14, role: 'assistant', final: true, push: false, text: '收到，三条都看了' },
  ] })
  await proactive.drain()
  assert.equal(timeline.length, 2)
})

test('验收②：官方端发图含文件名/类型/大小占位，原图回传默认关，热切换开启后才回传', async t => {
  const { bridge, proactive, stateStore, timeline, mediaRelays, mirrorResponses } = await createMirrorRig(t)
  await stateStore.advanceLastSeenSeq(null, 20)

  bridge.emit('message', { session_id: null, message: {
    seq: 21, role: 'user', final: true, text: '这样？',
    files: [{ path: 'workspace/user/media/截图.png', kind: 'image', mime: 'image/png', byte_len: 1258291 }],
  } })
  bridge.emit('message', { session_id: null, message: { seq: 22, role: 'assistant', final: true, push: false, text: '看清楚了' } })
  await proactive.drain()
  await Promise.all(mirrorResponses.pending ?? [])

  assert.equal(bridge.sent.length, 0)
  assert.equal(bridge.downloads.length, 0, 'downloadExternalUserMedia defaults to false')
  assert.equal(mediaRelays.length, 0)
  assert.equal(
    timeline[0].text,
    '这样？\n[附件：截图.png · image/png · 1.2 MB，在 Muse 端查看](https://muse.ai)',
  )
  assert.equal(timeline[1].text, '看清楚了')

  // Hot-enable downloadExternalUserMedia and send an attachment-only message.
  proactive.setDownloadExternalUserMedia(true)
  bridge.emit('message', { session_id: null, message: {
    seq: 23, role: 'user', final: true, text: '',
    files: [{ path: 'workspace/user/media/report.pdf', kind: 'file', mime: 'application/pdf', byte_len: 2048 }],
  } })
  bridge.emit('message', { session_id: null, message: { seq: 24, role: 'assistant', final: true, push: false, text: '文档已读' } })
  await proactive.drain()
  await Promise.all(mirrorResponses.pending ?? [])

  assert.equal(timeline[2].text, '[附件：report.pdf · application/pdf · 2.0 KB，在 Muse 端查看](https://muse.ai)')
  assert.deepEqual(bridge.downloads, ['workspace/user/media/report.pdf'])
  assert.equal(mediaRelays.length, 1)
  assert.equal(mediaRelays[0][1], 'file')
})

test('验收③（红线1）：镜像认领故意失败（甚至无票据）时，严禁重发云端，降级侧栏记录，不误杀后续手发', async t => {
  const { bridge, proactive, stateStore, server, timeline, mirrorResponses, issueTicket } = await createMirrorRig(t, {
    forceMirrorClaimFail: true,
    mirrorClaimTimeoutMs: 40,
    dropTicketOnSend: true,
  })
  await stateStore.advanceLastSeenSeq(null, 30)

  bridge.emit('message', { session_id: null, message: { seq: 31, role: 'user', final: true, text: '给老板发一封催款邮件' } })
  bridge.emit('message', { session_id: null, message: { seq: 32, role: 'assistant', final: true, push: false, text: '已发送' } })
  await proactive.drain()
  await Promise.all(mirrorResponses.pending ?? [])

  assert.equal(bridge.sent.length, 0, 'CRITICAL RED LINE: failed claim must NEVER resend to cloud!')
  assert.match(timeline.find(x => x.kind === 'reply').text, /镜像认领未完成，已拦截以防重复发送至云端/)
  const disk = await stateStore.read()
  assert.equal(disk.recentProactive[0].status, 'mirror_fallback')

  // Guard was consumed once by the blocked callback; a later genuine manual send in Alma works normally.
  bridge.once('sent', () => bridge.emit('message', { session_id: null, message: { seq: 33, role: 'assistant', final: true, text: '手动回复' } }))
  const manual = await callCompat(server, {
    stream: false,
    messages: [
      { role: 'system', content: issueTicket('thread01') },
      { role: 'user', content: almaEnvelope('给老板发一封催款邮件') },
    ],
  })
  assert.equal(bridge.sent.length, 1)
  assert.equal(manual.json().choices[0].message.content, '手动回复')
})

test('验收④：Alma 忙时官方端消息与定时推送交错到达，严格按云端 seq 排队保序补齐，不插队不乱序', async t => {
  const { bridge, proactive, stateStore, state, timeline, mirrorResponses } = await createMirrorRig(t, { busy: true })
  await stateStore.advanceLastSeenSeq(null, 40)

  // Mirror pair A (orderSeq 41) arrives while Alma is busy
  bridge.emit('message', { session_id: null, message: { seq: 41, role: 'user', final: true, text: '官方端提问A' } })
  bridge.emit('message', { session_id: null, message: { seq: 42, role: 'assistant', final: true, push: false, text: '回复A' } })
  // Scheduled proactive push (orderSeq 43) arrives while Alma is busy
  bridge.emit('message', { session_id: null, message: { seq: 43, role: 'assistant', final: true, push: true, text: '定时盯梢汇报' } })
  // Mirror pair B (orderSeq 44) arrives while Alma is busy
  bridge.emit('message', { session_id: null, message: { seq: 44, role: 'user', final: true, text: '官方端提问B' } })
  bridge.emit('message', { session_id: null, message: { seq: 45, role: 'assistant', final: true, push: false, text: '回复B' } })
  await proactive.drain()
  assert.equal(timeline.length, 0)
  assert.equal(proactive.queuedCount(), 3)

  // Thread turns idle: even if a newer push arrives simultaneously, queue drains strictly in cloud seq order!
  state.busy = false
  bridge.emit('message', { session_id: null, message: { seq: 46, role: 'assistant', final: true, push: true, text: '较晚的汇报' } })
  await proactive.drain()
  await proactive.onThreadIdle('thread01')
  await Promise.all(mirrorResponses.pending ?? [])
  await proactive.drain()

  assert.equal(bridge.sent.length, 0)
  assert.equal(proactive.queuedCount(), 0)
  assert.deepEqual(
    timeline.map(e => `${e.kind}:${e.text}`),
    [
      'send:官方端提问A',
      'reply:回复A',
      'notify:定时盯梢汇报',
      'send:官方端提问B',
      'reply:回复B',
      'notify:较晚的汇报',
    ],
  )
  assert.equal(await stateStore.getLastSeenSeq(null), 46)
})

test('红线2（回声防自激）：Alma 自发文字与上传图片回声绝不循环镜像', async t => {
  const { bridge, proactive, stateStore, server, timeline, issueTicket } = await createMirrorRig(t)
  await stateStore.advanceLastSeenSeq(null, 50)
  bridge.uploadFile = async () => ({ path: 'workspace/your_files/alma_uploads/pic.png', bytesWritten: 3 })
  bridge.send = async input => {
    bridge.sent.push(input)
    // Cloud emits the echoed user message (with upload marker stripped by bridge.py) and assistant reply.
    setTimeout(() => {
      bridge.emit('message', { session_id: null, message: {
        seq: 51, role: 'user', final: true, text: '看这张图',
        files: [{ path: 'workspace/your_files/alma_uploads/pic.png', kind: 'image', mime: 'image/png' }],
      } })
      bridge.emit('message', { session_id: null, message: { seq: 52, role: 'assistant', final: true, text: '看到了' } })
    }, 5)
    return { baseline: 50 }
  }

  const res = await callCompat(server, {
    stream: false,
    messages: [
      { role: 'system', content: issueTicket('thread01') },
      { role: 'user', content: [
        { type: 'text', text: almaEnvelope('看这张图') },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1n' } },
      ] },
    ],
  })
  await proactive.drain()
  assert.equal(res.json().choices[0].message.content, '看到了')
  assert.equal(timeline.length, 0, 'Alma self-sent echo must NEVER trigger mirror /send or notify')
  assert.equal(proactive.pendingUserCount(), 0)
})

test('规则第5条：无回复超时降级侧栏记录；审批进行中不抢先镜像，正文到达后成对补齐', async t => {
  const { bridge, proactive, stateStore, timeline, mirrorResponses } = await createMirrorRig(t, {
    mirrorUnpairedTimeoutMs: 35,
  })
  await stateStore.advanceLastSeenSeq(null, 60)

  // A. Unpaired user message expires to sidebar_only without touching main chat.
  bridge.emit('message', { session_id: null, message: { seq: 61, role: 'user', final: true, text: '晚安，不用回' } })
  await delay(70)
  await proactive.drain()
  assert.equal(timeline.length, 0)
  assert.equal(proactive.pendingUserCount(), 0)
  const afterTimeout = await stateStore.read()
  assert.equal(afterTimeout.recentProactive[0].status, 'sidebar_only')
  assert.match(afterTimeout.recentProactive[0].text, /晚安，不用回/)

  // B. Approval reminder during pending user turn does NOT consume pending user; final reply pairs cleanly.
  proactive.mirrorUnpairedTimeoutMs = 5000
  bridge.emit('message', { session_id: null, message: { seq: 62, role: 'user', final: true, text: '发测试邮件' } })
  await proactive.drain()
  await proactive.remind('Muse 请求审批：发送邮件', () => true, { isApproval: true })
  assert.equal(proactive.pendingUserCount(), 1)
  assert.equal(timeline[0].kind, 'notify')
  assert.equal(timeline[0].noContext, true)

  bridge.emit('message', { session_id: null, message: { seq: 63, role: 'assistant', final: true, push: false, text: '你拒绝了审批，邮件未发' } })
  await proactive.drain()
  await Promise.all(mirrorResponses.pending ?? [])
  assert.deepEqual(timeline.slice(1), [
    { kind: 'send', threadId: 'thread01', text: '发测试邮件' },
    { kind: 'reply', threadId: 'thread01', text: '你拒绝了审批，邮件未发', finish: 'stop' },
  ])
})

test('跨端镜像无缝联动版块1 AskUserQuestion 卡片，且 opened 离线成对补齐与 Side Chat 反查生效', async t => {
  const askTools = [{ type: 'function', function: { name: 'AskUserQuestion', parameters: { type: 'object' } } }]
  const { bridge, proactive, stateStore, timeline, mirrorResponses } = await createMirrorRig(t, { tools: askTools })
  await stateStore.advanceLastSeenSeq('side-9', 70)
  await stateStore.setMappedSession('sideThread09', 'side-9', '独立话题')

  bridge.emit('opened', { session_id: 'side-9', messages: [
    { seq: 71, role: 'user', final: true, text: '帮我安排日程' },
    { seq: 72, role: 'assistant', final: true, push: false, message_id: 'opt-m1', text: '选一个时间：',
      choices: [{ options: ['上午', '下午'] }] },
  ] })
  await proactive.drain()
  await Promise.all(mirrorResponses.pending ?? [])

  assert.equal(bridge.sent.length, 0)
  assert.equal(timeline[0].threadId, 'sideThread09')
  assert.equal(timeline[0].text, '帮我安排日程')
  assert.equal(timeline[1].finish, 'tool_calls')
  const tc = mirrorResponses[0].frames().find(f => f.delta.tool_calls)?.delta.tool_calls[0]
  assert.equal(tc.function.name, 'AskUserQuestion')
  assert.deepEqual(JSON.parse(tc.function.arguments).questions[0].options, [{ label: '上午' }, { label: '下午' }])
})

test('official reply mirrors its exact earlier source, including across reconnect, without cloud resend', async t => {
  const { bridge, proactive, stateStore, timeline, mirrorResponses } = await createMirrorRig(t)
  await stateStore.advanceLastSeenSeq(null, 10)
  const source = { seq: 8, id: 'original', role: 'assistant', final: true, text: '第一行\n第二行 [[hatch_widget:demo]]' }
  const user = { seq: 11, role: 'user', final: true, text: '再说说', reply_to: 'original' }
  const answer = { seq: 12, role: 'assistant', final: true, text: '好' }
  bridge.emit('opened', { session_id: null, messages: [answer, user, source] })
  await proactive.drain()
  await Promise.all(mirrorResponses.pending)
  assert.equal(timeline[0].text, '> 回复 Muse：第一行 第二行\n\n再说说')
  assert.equal(timeline[1].text, '好')
  assert.equal(bridge.sent.length, 0)
})

test('live replies resolve a missing source from same-session history and never quote another session', async t => {
  const { bridge, proactive, stateStore, timeline, mirrorResponses } = await createMirrorRig(t)
  await stateStore.advanceLastSeenSeq(null, 10)
  bridge.emit('opened', { session_id: 'side', messages: [{ seq: 2, id: 'old', final: true, role: 'assistant', text: '其他会话' }] })
  const calls = []
  bridge.history = async opts => {
    calls.push(opts)
    if (opts.beforeSeq === 12) throw Error('offline')
    return { messages: [{ seq: 3, id: 'old', final: true, role: 'user', text: '原话' }] }
  }
  for (const [seq, reply_to] of [[11, 'old'], [12, 'missing']]) {
    bridge.emit('message', { session_id: null, message: { seq, reply_to, role: 'user', final: true, text: '补充' } })
  }
  bridge.emit('message', { session_id: null, message: { seq: 13, role: 'assistant', final: true, text: '收到' } })
  await proactive.drain()
  await Promise.all(mirrorResponses.pending)
  assert.deepEqual(calls.map(c => [c.sessionId, c.beforeSeq]), [[null, 11], [null, 12]])
  assert.equal(timeline[0].text, '> 回复 自己：原话\n\n补充\n\n> 回复了一条消息（原文暂不可用）\n\n补充')
  assert.equal(bridge.sent.length, 0)
})
