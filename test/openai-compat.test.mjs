import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { EventEmitter, once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { cleanAlmaUserText, OpenAICompatServer, sliceForSmoothStream } from '../core/openai-compat.mjs'
import { MuseServer } from '../core/server.mjs'
import { OriginBinder } from '../core/origin.mjs'
import { createAlmaRunner, resolveAlmaCommand, sendMediaToThread } from '../core/alma-cli.mjs'
import { ProactiveSync } from '../core/proactive.mjs'

// Invoke the production request handler over in-memory Node events. No HTTP client.
function request(server, { url = '/v1/chat/completions', method = 'POST', headers = {},
  messages = [{ role: 'user', content: '问题' }], stream = false, tools, tool_choice, raw } = {}) {
  const payload = { messages, stream, model: 'muse', ...(tools ? { tools } : {}), ...(tool_choice !== undefined ? { tool_choice } : {}) }
  const req = Object.assign(new EventEmitter(), {
    url, method, headers: { authorization: `Bearer ${server.localApiKey}`, ...headers },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(raw ?? JSON.stringify(payload))
      this.complete = true
      this.emit('close')
    },
  })
  const res = Object.assign(new EventEmitter(), {
    body: '', writeHead(status, headers) { this.status = status; this.headers = headers },
    write(data) { this.body += data; return true },
    end(data = '') { this.body += data; this.writableEnded = true },
    json() { return JSON.parse(this.body) },
    text() { return this.json().choices[0].message.content },
    frames() { return this.body.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)).choices[0]) },
  })
  const done = server.handle(req, res).then(() => res)
  return { req, res, done }
}

function setup(t, extra = {}) {
  const bridge = Object.assign(new EventEmitter(), {
    connectionState: 'online', vmId: 'vm1', sent: [],
    resolveSessionForThread: async () => null,
    async send(input) { this.sent.push(input); this.emit('sent', input); return { baseline: 10 } },
    msg(seq, text, fields = {}, session_id = null, name = 'message') {
      this.emit(name, { session_id, message: { role: 'assistant', final: name === 'message', seq, text, ...fields } })
    },
    idle(session_id = null) { this.emit('idle', { session_id, replied: true }) },
  })
  const consumed = [], cursors = [], completed = [], phases = []
  const stateStore = { recordMuseThread: async () => {}, advanceLastSeenSeq: async (sid, seq) => { cursors.push([sid, seq]) } }
  const compat = new OpenAICompatServer({ bridge, stateStore, settleMs: 30, replyTimeoutSec: 1,
    onConsumedSeq: (...args) => consumed.push(args), onTurnComplete: id => completed.push(id),
    onActivity: ({ phase }) => phases.push(phase), ...extra })
  const server = new MuseServer({ compat, port: 0, approvals: { pending: [{}] }, proactive: { queuedCount: () => 2 } })
  t.after(async () => {
    await server.close()
    assert.equal(server.http.listening, false)
    for (const name of ['message', 'opened', 'draft', 'delta.presentation', 'idle', 'connection']) assert.equal(bridge.listenerCount(name), 0)
  })
  return { bridge, server, compat, consumed, cursors, completed, phases }
}

test('loopback-only binding, health, bearer auth, models, bad requests and all proxy headers', async t => {
  const { server } = setup(t)
  for (const host of ['0.0.0.0', '::', 'example.test']) assert.throws(() => new MuseServer({ host }), /loopback/)
  await server.listen()
  assert.equal(server.http.address().address, '127.0.0.1')
  assert.ok(server.port > 0)
  const get = (url, headers) => request(server, { url, method: 'GET', headers }).done
  const health = await get('/health', { authorization: '' })
  assert.deepEqual(health.json(), { ok: true, provider: 'muse-ai', version: '0.1.0', connectionState: 'online', vmId: 'vm1', pendingApprovals: 1, queuedProactive: 2, latency: null })
  assert.equal((await get('/v1/models')).json().data[0].id, 'muse')
  for (const authorization of [undefined, '', `Bearer ${'!'.repeat(server.localApiKey.length)}`]) {
    assert.equal((await get('/v1/models', { authorization })).status, 401)
    assert.equal((await request(server, { headers: { authorization } }).done).status, 401)
  }
  for (const name of ['cf-connecting-ip', 'x-forwarded-for', 'x-real-ip', 'forwarded']) {
    assert.equal((await get('/v1/models', { [name]: '' })).status, 403)
    assert.equal((await request(server, { headers: { [name]: 'proxy' } }).done).status, 403)
  }
  assert.equal((await request(server, { raw: '{' }).done).status, 400)
  assert.equal((await get('/unknown')).status, 404)
})

test('origin is single-use, restricted to system/developer, exact-thread and expires after ten minutes', () => {
  let now = 0
  const events = new EventEmitter()
  const binder = new OriginBinder({ events: { on(name, fn) { events.on(name, fn); return () => events.off(name, fn) } } }, { now: () => now })
  const ticket = (threadId, providerId = 'muse-ai', systemPrompt = 'private') => {
    const output = {}
    events.emit('chat.system.transform', { providerId, threadId, systemPrompt }, output)
    return output.systemPrompt
  }
  assert.equal(ticket('thread01', 'other'), undefined)
  const first = ticket('thread01')
  assert.match(first, /^private\n\[alma-muse-route:[a-f\d-]{36}\]$/)
  assert.equal(ticket('thread01', 'muse-ai', first), first)
  assert.equal(binder.consume([{ role: 'user', content: first }]), undefined)
  assert.equal(binder.consume([{ role: 'developer', content: [{ text: first }] }]), 'thread01')
  assert.equal(binder.consume([{ role: 'system', content: first }]), undefined)
  const ambiguous = ticket('thread01') + ticket('thread02')
  assert.equal(binder.consume([{ role: 'system', content: ambiguous }]), undefined)
  const old = ticket('thread01', 'plugin:alma-muse-plugin:muse-ai')
  now += 600000
  assert.equal(binder.consume([{ role: 'system', content: old }]), undefined)
  binder.dispose()
  assert.equal(events.listenerCount('chat.system.transform'), 0)
})

test('Windows launcher parsed statically; media arguments stay separate with shell disabled', async () => {
  const cmd = 'C:\\A B\\alma.cmd', bun = 'C:\\A B\\bun.exe', script = 'C:\\A B\\cli\\alma'
  const parsed = resolveAlmaCommand({ env: { ALMA_CLI: cmd }, platform: 'win32',
    existsImpl: f => [cmd, bun, script].includes(f), readFileImpl: () => `@echo off\r\n"${bun}" "${script}" %*` })
  assert.deepEqual(parsed, { file: bun, prefix: [script], source: cmd })
  const calls = []
  const runner = createAlmaRunner({ resolveCommand: () => parsed, execFileImpl: async (file, argv, opts) => calls.push({ file, argv, opts }) })
  const filePath = path.resolve('file name & note.txt')
  for (const [kind, name] of [['image', 'photo'], ['audio', 'audio'], ['video', 'video'], ['unknown', 'file']]) {
    await sendMediaToThread({ runner, kind, filePath, threadId: 'thread01', caption: 'A & B' })
    const { file, argv, opts } = calls.at(-1)
    assert.equal(file, bun)
    assert.equal(opts.windowsHide, true)
    assert.equal(opts.shell, false)
    assert.deepEqual(argv, [script, 'send', name, '--thread', 'thread01', filePath, 'A & B'])
  }
})

test('SSE: early events, strict baseline/session/role/push filters, commentary, suffix deltas, keepalive and DONE', async t => {
  const { server, bridge, consumed, cursors, phases, completed } = setup(t, { keepAliveMs: 5, origins: { consume: () => 'thread01' } })
  bridge.resolveSessionForThread = async id => { assert.equal(id, 'thread01'); return 'side' }
  bridge.once('sent', () => {
    bridge.msg(10, 'old', {}, 'side')
    bridge.msg(11, 'main')
    bridge.msg(12, 'user', { role: 'user' }, 'side')
    bridge.msg(13, 'push', { push: true }, 'side')
    bridge.msg(14, '稍', { commentary: true }, 'side', 'draft')
    bridge.msg(14, '稍等', { commentary: true }, 'side')
    bridge.idle('side')
    setTimeout(() => {
      bridge.msg(15, '你', {}, 'side', 'draft')
      bridge.msg(15, '你好', {}, 'side', 'draft')
      bridge.msg(15, '你好', {}, 'side', 'draft')
      bridge.msg(15, '你好！', {}, 'side')
      bridge.idle('side')
    }, 35)
  })
  const res = await request(server, { stream: true, messages: [
    { role: 'system', content: 'hidden' }, { role: 'user', content: 'earlier' }, { role: 'user', content: '最新问题' },
  ] }).done
  assert.deepEqual(bridge.sent, [{ text: '最新问题', sessionId: 'side' }])
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'], /event-stream/)
  assert.match(res.body, /: keepalive\n\n/)
  assert.match(res.body, /data: \[DONE\]\n\n$/)
  assert.deepEqual(res.frames().map(f => f.delta.content).filter(Boolean), ['稍', '等', '\n\n', '你', '好', '！'])
  assert.equal(res.frames().at(-1).finish_reason, 'stop')
  assert.deepEqual(consumed, [['side', 14], ['side', 15]])
  assert.deepEqual(cursors, [['side', 15]])
  assert.deepEqual(phases, ['thinking', 'replying', 'idle'])
  assert.deepEqual(completed, ['thread01'])
})

// Captured Alma inputs, including the blank lines, literal ellipses and Windows path.
const sample1 = `[Context: <reminder>Authoritative Local DateTime: 2027-01-02 03:29:35 (Saturday, UTC+8). If the user says "today/this year/latest", use this date context and do not invent an old year.</reminder>

EMOTION SYSTEM — You have a layered emotion system that influences your tone, word choice, and reactions.
...
FATIGUE & SLEEP STATE: 😪 TIRED (fatigue: 30/100)

THREAD ID - Your current thread ID is: examplethread000001. Use this when creating thread-specific files (e.g., .alma/todos-examplethread000001.md).]

[Message sent-at: 2027-01-01 19:29:35 Fri (UTC, UTC+00:00) sender local time (= 2027-01-01T19:29:35.558Z); message time is not event/due/completion time.]
你好！`
const sample2 = String.raw`[Context: <reminder>Authoritative Local DateTime: 2027-01-02 03:30:09 (Saturday, UTC+8). If the user says "today/this year/latest", use this date context and do not invent an old year.</reminder>
...
THREAD ID - Your current thread ID is: examplethread000001. ...]

## Relevant Memories
...
...and see the "Your Retrievable Context" section in your instructions for the other context stores you can search.
[Message sent-at: 2027-01-01 19:30:08 Fri (UTC, UTC+00:00) sender local time (= 2027-01-01T19:30:08.852Z); message time is not event/due/completion time.]
怎么在alma里，都带着这么多前缀啊
[Attachment saved: "image.png" (image/jpeg, 805x814, 244 KB) from the user is at C:\Users\alice\AppData\Roaming\alma\attachments\0000000000000001\image.png. Open it with Read when you can see images; when you hand this work to another agent (alma herdr new/send, alma personal dispatch), put this path in the task.]`
const hint = sample2.split('\n').at(-1)
const sentAt = sample2.split('\n').at(-3)
const notice = '> [Muse 通道提示] 当前通道暂不支持向 Muse 上传图片或其他附件，本次仅发送文字。\n\n'
const imagePart = { type: 'image_url', image_url: { url: 'not-sent' } }
const sdkParts = raw => raw.split(/\n(?=## Relevant Memories\n|\[Message sent-at: |你好！|怎么在alma里|\[Attachment saved: )/)
  .map((text, i) => ({ type: i % 2 ? 'input_text' : 'text', text }))

test('captured Alma strings: exact bodies, CRLF, local time preferred, sent-at fallback and repeated tails', () => {
  for (const [raw, expected] of [[sample1, '你好！'], [sample2, '怎么在alma里，都带着这么多前缀啊']]) {
    assert.equal(cleanAlmaUserText(raw), expected)
    assert.equal(cleanAlmaUserText(sdkParts(raw)), expected)
    assert.equal(cleanAlmaUserText(raw.replaceAll('\n', '\r\n')), expected)
    assert.equal(cleanAlmaUserText(raw, { cleanContext: false, keepTimestampHint: true }), raw)
  }
  const keep = { keepTimestampHint: true }
  assert.equal(cleanAlmaUserText(sample2, keep), '[时间: 2027-01-02 03:30:09 (Saturday, UTC+8)]\n怎么在alma里，都带着这么多前缀啊')
  assert.equal(cleanAlmaUserText(sentAt + '\r\n正文', keep), '[时间: 2027-01-01 19:30:08 Fri (UTC, UTC+00:00)]\n正文')
  assert.equal(cleanAlmaUserText(sample1.replace(/THREAD ID .*\n\n/, 'Future host ending]\n')), '你好！')
  assert.equal(cleanAlmaUserText(sample2 + '\r\n' + hint.replaceAll('image.png', '图 2.png')), '怎么在alma里，都带着这么多前缀啊')
  assert.equal(cleanAlmaUserText('正文\n' + hint), '正文')
  assert.equal(cleanAlmaUserText(sentAt + '\n' + hint, keep), '')
})

test('ordinary text, partial envelopes, inline attachment examples and internal boundaries stay intact', () => {
  for (const raw of [
    '  EMOTION SYSTEM\nTHREAD ID\n## Relevant Memories  ', '引用：\n' + sample1,
    '[Context: 自己的备注]\n' + sentAt + '\n正文', '[Message sent-at: 明天]\n正文', sentAt + '正文',
    sample1.replace('</reminder>', ''), sample1.replace('md).]', 'md).'),
    sample2.slice(0, -hint.length - 1).replace('stores you can search.', 'unknown ending.'),
    sample2.slice(0, -hint.length - 1).replace(']\n\n##', ']\n##'),
    '示例：' + hint, hint + '\n我想问的是这个格式', '正文\n' + hint.replace('put this path in the task.', 'custom.'),
  ]) assert.equal(cleanAlmaUserText(raw, { keepTimestampHint: true }), raw)
  assert.equal(cleanAlmaUserText(sentAt + '\n' + sample1), sample1)
})

test('ticketed strings and split SDK parts send exactly the captured user text; mixed input quotes a local notice', async t => {
  const { bridge, server } = setup(t, { origins: { consume: () => 'thread01' } })
  bridge.on('sent', () => { bridge.msg(11, '答复'); bridge.idle() })
  const parts = sdkParts(sample2)
  assert.equal(parts.map(p => p.text).join('\n'), sample2)
  const mixed = parts.map(p => ({ ...p, text: p.text.trim() }))
  mixed.splice(3, 0, imagePart)
  for (const [content, expected, reply] of [
    [sample1, '你好！', '答复'], [sdkParts(sample1), '你好！', '答复'],
    [sample2, '怎么在alma里，都带着这么多前缀啊', notice + '答复'],
    [parts, '怎么在alma里，都带着这么多前缀啊', notice + '答复'],
    [mixed, '怎么在alma里，都带着这么多前缀啊', notice + '答复'],
  ]) {
    const stream = content === mixed
    const res = await request(server, { stream, messages: [{ role: 'user', content }] }).done
    assert.deepEqual(bridge.sent.at(-1), { text: expected, sessionId: null })
    assert.equal(stream ? res.frames().map(f => f.delta.content).join('') : res.text(), reply)
  }
  assert.equal(bridge.sent.length, 5)
})

test('image or saved-path hint alone never sends a timestamp or attachment path to Muse', async t => {
  const { bridge, server } = setup(t, { origins: { consume: () => 'thread01' }, keepTimestampHint: true })
  const parts = sdkParts(sample2)
  for (const content of [hint, sentAt + '\n' + hint, sample2.replace('怎么在alma里，都带着这么多前缀啊\n', ''),
    [...parts.slice(0, 3), imagePart, parts.at(-1)], [imagePart, { type: 'text', text: hint }]]) {
    const res = await request(server, { messages: [{ role: 'user', content }] }).done
    assert.equal(res.text(), '> [Muse 通道提示] 当前通道暂不支持向 Muse 上传图片或其他附件。')
  }
  assert.deepEqual(bridge.sent, [])
})

test('requests without a consumed origin ticket are not cleaned', async t => {
  const { bridge, server } = setup(t, { keepTimestampHint: true })
  bridge.on('sent', () => { bridge.msg(11, '答复'); bridge.idle() })
  for (const content of [sample1, sdkParts(sample2), hint]) {
    const res = await request(server, { messages: [{ role: 'user', content }] }).done
    assert.equal(res.text(), '答复')
  }
  assert.deepEqual(bridge.sent.map(m => m.text), [sample1, sample2, hint])
})

test('smooth streaming slices without breaking Unicode and can be disabled', async t => {
  const text = '你好🌧️'.repeat(40)
  assert.equal(sliceForSmoothStream(text).join(''), text)
  for (const smoothStream of [true, false]) {
    const { server, bridge } = setup(t, { smoothStream })
    bridge.once('sent', () => { bridge.msg(11, text, {}, ''); bridge.idle() })
    const res = await request(server, { stream: true }).done
    const chunks = res.frames().map(f => f.delta.content).filter(Boolean)
    assert.equal(chunks.length > 1, smoothStream)
    assert.equal(chunks.join(''), text)
    for (const chunk of chunks) assert.doesNotMatch(chunk, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/)
  }
})

test('JSON chat never sends system context or image data; a pure image is a friendly local completion', async t => {
  const { bridge, server } = setup(t)
  const image = { type: 'image_url', image_url: { url: 'not-sent' } }
  const only = await request(server, { messages: [{ role: 'user', content: [image] }] }).done
  assert.match(only.text(), /暂不支持/)
  assert.equal(bridge.sent.length, 0)
  bridge.once('sent', () => { bridge.msg(11, '答复'); bridge.idle() })
  const mixed = await request(server, { messages: [{ role: 'system', content: 'system' },
    { role: 'user', content: [{ type: 'text', text: '第一行' }, image, { type: 'text', text: '第二行' }] }] }).done
  assert.match(mixed.text(), /暂不支持.*\n\n答复/)
  assert.deepEqual(bridge.sent, [{ text: '第一行\n第二行', sessionId: null }])
})

const inlineImage = (data = 'aW1n') => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } })
const remote = name => `workspace/your_files/alma_uploads/${name}`
const streamText = res => res.frames().map(f => f.delta.content).join('')

test('vision: a pasted image alone uploads once, uses the native image marker and ignores older input', async t => {
  const { bridge, server } = setup(t)
  const uploads = []
  bridge.uploadFile = async input => { uploads.push(input); return { path: remote('in.png'), bytesWritten: 3 } }
  bridge.once('sent', () => bridge.msg(11, '看到了'))
  const res = await request(server, { stream: true, messages: [
    { role: 'user', content: [inlineImage('b2xk')] }, { role: 'user', content: [inlineImage()] },
  ] }).done
  assert.equal(streamText(res), '看到了')
  assert.match(uploads[0].filename, /\.png$/i)
  assert.deepEqual(uploads, [{ filename: uploads[0].filename, mimeType: 'image/png', dataBase64: 'aW1n' }])
  assert.ok(bridge.sent[0].text.startsWith(`请查看我上传的附件。\n\n[image:image/png ${remote('in.png')}]`))
  assert.doesNotMatch(bridge.sent[0].text, /base64|aW1n|b2xk/)
})

test('saved file is read before cleaning; only the cloud path and clean body go to Muse', async t => {
  const root = await fs.mkdtemp(fileURLToPath(new URL('../.muse-inbound-', import.meta.url)))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const file = path.join(root, 'notes.txt')
  await fs.writeFile(file, 'notes')
  const saved = `[Attachment saved: "notes.txt" (text/plain, 5 B) from the user is at ${file}. Open it with Read; put this path in the task.]`
  const { bridge, server } = setup(t, { allowedAttachmentRoots: [root], origins: { consume: () => 'thread01' } })
  const uploads = []
  bridge.uploadFile = async input => { uploads.push(input); return { path: remote(input.filename), bytesWritten: 5 } }
  bridge.on('sent', () => bridge.msg(11, '收到'))
  for (const [content, expected] of [[`${sample1}\n${saved}`, '你好！'], [saved, '请查看我上传的附件。']]) {
    const res = await request(server, { messages: [{ role: 'user', content }] }).done
    assert.equal(res.text(), '收到')
    const { text } = bridge.sent.at(-1)
    assert.ok(text.startsWith(`${expected}\n\n[file:text/plain ${remote('notes.txt')}]`))
    assert.ok(!text.includes(root))
    assert.doesNotMatch(text, /Attachment saved|THREAD ID|Context:/)
  }
  assert.deepEqual(uploads, Array(2).fill({ filename: 'notes.txt', mimeType: 'text/plain', dataBase64: 'bm90ZXM=' }))
  const missing = saved.replaceAll('notes.txt', 'missing.txt')
  const res = await request(server, { messages: [{ role: 'user', content: missing }] }).done
  assert.match(res.text(), /^> \[Muse 通道提示\] .+/)
  assert.equal(uploads.length, 2)
  assert.equal(bridge.sent.length, 2)
})

test('with cleaning and uploads off, ticketed attachment metadata alone is not user text', async t => {
  const { bridge, server } = setup(t, { origins: { consume: () => 'thread01' }, uploadMedia: false, cleanContext: false })
  let uploads = 0
  bridge.uploadFile = async () => { uploads++ }
  bridge.on('sent', () => bridge.msg(11, '不应发送'))
  const envelope = sample2.replace('怎么在alma里，都带着这么多前缀啊\n', '')
  for (const content of [hint, envelope, [{ type: 'text', text: envelope }, inlineImage()]]) {
    const res = await request(server, { messages: [{ role: 'user', content }] }).done
    assert.match(res.text(), /^> \[Muse 通道提示\] .*上传已关闭/)
    assert.doesNotMatch(res.text(), /仅发送文字|Attachment saved|不应发送/)
  }
  assert.equal(uploads, 0)
  assert.deepEqual(bridge.sent, [])
})

test('disabled and failed uploads quote a local notice; no empty cloud turn, no raw error, text still works', async t => {
  const warns = []
  const { bridge, compat, server } = setup(t, { uploadMedia: false, logger: { warn: msg => warns.push(msg) } })
  let attempts = 0
  bridge.uploadFile = async () => { attempts++; throw Object.assign(new Error('private RPC detail'), { kind: 'gateway' }) }
  bridge.on('sent', () => bridge.msg(11, '文字答复'))
  for (const enabled of [false, true]) {
    compat.uploadMedia = enabled
    for (const text of ['', '问题']) {
      const content = [{ type: 'text', text }, inlineImage()]
      const res = await request(server, { messages: [{ role: 'user', content }], stream: true }).done
      const answer = streamText(res)
      assert.match(answer, /^> \[Muse 通道提示\] /)
      assert.match(answer, enabled ? /上传失败/ : /上传已关闭/)
      assert.doesNotMatch(answer, /private RPC detail|base64/)
      assert.equal(answer.endsWith('\n\n文字答复'), Boolean(text))
      assert.match(res.body, /data: \[DONE\]\n\n$/)
    }
    assert.equal(attempts, enabled ? 2 : 0)
  }
  assert.deepEqual(warns, ['Muse attachment upload failed (gateway)', 'Muse attachment upload failed (gateway)'])
  assert.deepEqual(bridge.sent.map(m => m.text), ['问题', '问题'])
})

test('mixed success: upload one at a time and send only successful cloud references', async t => {
  const { bridge, server } = setup(t)
  const order = []
  bridge.uploadFile = async ({ dataBase64 }) => {
    order.push(dataBase64)
    await delay(5)
    order.push('done')
    if (dataBase64 === 'YmFk') throw new Error('failed')
    return { path: remote('ok.png'), bytesWritten: 3 }
  }
  bridge.once('sent', () => bridge.msg(11, '答'))
  const content = [{ type: 'text', text: '一起看' }, inlineImage('YmFk'), inlineImage()]
  const res = await request(server, { messages: [{ role: 'user', content }] }).done
  assert.deepEqual(order, ['YmFk', 'done', 'aW1n', 'done'])
  assert.match(res.text(), /^> \[Muse 通道提示\] .*上传失败.*\n\n答$/)
  assert.ok(bridge.sent[0].text.startsWith(`一起看\n\n[image:image/png ${remote('ok.png')}]`))
  assert.equal(bridge.sent[0].text.match(/\[image:/g).length, 1)
  assert.doesNotMatch(bridge.sent[0].text, /通道提示|YmFk/)
})

test('SSE appends numbered choices and distinct cards once, including presentations after idle', async t => {
  const { bridge, server, consumed } = setup(t, { museWebUrl: 'https://muse.example', settleMs: 80 })
  const card = { id: 'link1', type: 'link', title: '阅读材料', url: 'https://example.org' }
  const choices = [{ options: ['甲', '乙'] }]
  bridge.once('sent', () => {
    bridge.msg(11, '请选', { choices, card })
    bridge.msg(11, '请选', { choices, card })
    bridge.idle()
    setTimeout(() => {
      bridge.msg(12, '', { widget: true, card, final: false })
      const widget = { widget: true, card: { type: 'space', id: 'space1', title: '资料空间' } }
      bridge.msg(13, '', widget, null, 'delta.presentation')
      bridge.msg(14, '', { widget: true, card: { title: '其他线程' } }, 'other', 'delta.presentation')
      bridge.msg(15, '', { widget: true, card: { title: '主动推送' }, push: true })
    }, 5)
  })
  const res = await request(server, { stream: true }).done
  const text = streamText(res)
  assert.match(text, /^请选\n\n/)
  assert.match(text, /1\. 甲\n2\. 乙/)
  assert.match(text, /\]\(https:\/\/example\.org\/?\)/)
  assert.match(text, /\]\(https:\/\/muse\.example/)
  for (const word of ['阅读材料', '资料空间', '1. 甲', '2. 乙']) assert.equal(text.split(word).length, 2)
  assert.doesNotMatch(text, /其他线程|主动推送/)
  assert.deepEqual(consumed, [[null, 11], [null, 12], [null, 13]])
  assert.equal(res.frames().at(-1).finish_reason, 'stop')
})

const ask = (server, content, stream = false) => request(server, { messages: [{ role: 'user', content }], stream }).done

test('latest unselected final maps exactly once; proactive choices are scoped, optional and expiring', async t => {
  const { bridge, compat, server } = setup(t, { settleMs: 1 })
  let sessionId = null, seq = 10
  bridge.resolveSessionForThread = async () => sessionId
  bridge.on('sent', () => bridge.msg(++seq, '回复', seq === 11 ? {
    message_id: 'options-1', choices: [{ options: ['已选项'], selected: '已选项' }, { options: ['蓝色 / Blue', '绿色'] }],
  } : {}, sessionId))
  await ask(server, '展示颜色', true)
  await ask(server, '1')
  assert.deepEqual(bridge.sent.at(-1), { text: '蓝色 / Blue', sessionId: null, inReplyTo: 'options-1' })
  await ask(server, '1')
  assert.deepEqual(bridge.sent.at(-1), { text: '1', sessionId: null })
  const choice = { messageId: 'pushed-2', options: ['周一', '周二下午'], at: Date.now() }
  compat.rememberChoices('side', choice)
  await ask(server, '选2')
  assert.equal(bridge.sent.at(-1).text, '选2')
  sessionId = 'side'
  for (const text of ['3', '还有 2 个']) {
    await ask(server, text)
    assert.deepEqual(bridge.sent.at(-1), { text, sessionId })
  }
  await ask(server, '选2')
  assert.deepEqual(bridge.sent.at(-1), { text: '周二下午', sessionId, inReplyTo: 'pushed-2' })
  compat.rememberChoices(sessionId, { ...choice, at: Date.now() - 86400000 })
  await ask(server, '1')
  assert.deepEqual(bridge.sent.at(-1), { text: '1', sessionId })
  compat.choiceReplyMapping = false
  compat.rememberChoices(sessionId, choice)
  await ask(server, '选2')
  assert.deepEqual(bridge.sent.at(-1), { text: '选2', sessionId })
})

test('exact choice text survives timestamp hints, keeps explicit reply IDs and ignores completed choices', async t => {
  const { server, bridge, compat } = setup(t, { settleMs: 1, keepTimestampHint: true, origins: { consume: () => 'thread01' } })
  compat.rememberChoices(null, { options: ['确认'], messageId: 'original' })
  bridge.on('sent', () => bridge.msg(11, '已确认', { id: 'completed', choices: [{ options: ['取消'], selected: '取消' }] }))
  await request(server, { messages: [{ role: 'user', content: sentAt + '\n1', in_reply_to: 'explicit' }] }).done
  assert.deepEqual(bridge.sent.at(-1), { text: '确认', sessionId: null, inReplyTo: 'explicit' })
  await ask(server, '1')
  assert.deepEqual(bridge.sent.at(-1), { text: '1', sessionId: null })
})

test('quotes bind only unique recent Muse IDs, from opened and live events, without dropping uploads', async t => {
  const { server, bridge } = setup(t, { settleMs: 1 })
  bridge.emit('opened', { session_id: null, messages: [
    { id: 'old', role: 'assistant', text: '去年的旅行计划：北京两日游' },
    { message_id: 'new', role: 'assistant', text: '今年的旅行计划：上海三日游' },
  ] })
  bridge.msg(21, '今年的旅行计划：上海三日游', { id: 'other' }, 'side')
  bridge.msg(22, '今年的旅行计划：上海三日游', { message_id: 'new' })
  bridge.uploadFile = async () => ({ path: remote('quote.png') })
  bridge.on('sent', () => bridge.msg(23, '我建议坐高铁出发', { message_id: 'live' }))
  await ask(server, '> 今年的旅行计划\n\n详细说说')
  assert.deepEqual(bridge.sent.at(-1), { text: '详细说说', sessionId: null, inReplyTo: 'new' })
  await ask(server, [{ type: 'text', text: '> 我建议坐高铁出发\n\n这班车呢？' }, inlineImage()])
  assert.equal(bridge.sent.at(-1).inReplyTo, 'live')
  assert.match(bridge.sent.at(-1).text, /^这班车呢？\n\n\[image:image\/png /)
  for (const quote of ['旅行计划', '找不到的内容']) {
    const text = `> ${quote}\n\n继续`
    await ask(server, text)
    assert.deepEqual(bridge.sent.at(-1), { text, sessionId: null })
  }
  for (let i = 0; i < 64; i++) bridge.msg(30 + i, `归档消息 ${i}`, { id: `m${i}` })
  const evicted = '> 我建议坐高铁出发\n\n还能引用吗？'
  await ask(server, evicted)
  assert.deepEqual(bridge.sent.at(-1), { text: evicted, sessionId: null })
})

test('only ticketed non-DM side chats auto-create; main keeps the original resolver call', async t => {
  let threadId = 'thread01', lookups = 0
  const { server, bridge } = setup(t, { settleMs: 1, origins: { consume: () => threadId },
    discoverDmThreadId: async () => { lookups++; return 'muse-dm' }, getThreadTitle: id => `标题 ${id}` })
  const calls = []
  bridge.resolveSessionForThread = async (...args) => { calls.push(args); return args[1]?.autoCreate ? 'sid' : null }
  bridge.on('sent', ({ sessionId }) => bridge.msg(11, '答复', {}, sessionId))
  bridge.sessionRoutingMode = 'main'
  await ask(server, '主会话')
  assert.equal(lookups, 0)
  assert.deepEqual(calls, [['thread01']])
  bridge.sessionRoutingMode = 'side_chat'
  await ask(server, '独立会话')
  assert.deepEqual(calls.at(-1), [threadId, { dmThreadId: 'muse-dm', title: '标题 thread01', autoCreate: true }])
  assert.equal(bridge.sent.at(-1).sessionId, 'sid')
  for (threadId of ['muse-dm', undefined]) {
    await ask(server, '仍然走主会话')
    assert.equal(bridge.sent.at(-1).sessionId, null)
  }
  assert.equal(calls.filter(([, opts]) => opts?.autoCreate).length, 1)
})

test('turn telemetry measures FIFO, upload, early draft, body, RPC and relay without any message text', async t => {
  const rows = []
  const telemetry = { record: row => rows.push(row), lastSummary: () => rows.at(-1) }
  const { server, bridge } = setup(t, { telemetry, settleMs: 10, downloadDir: path.resolve('offline-media') })
  bridge.uploadFile = async () => { await delay(15); return { path: remote('private-upload.png') } }
  bridge.download = async ({ dir }) => { await delay(15); return { rows: [{ file: path.join(dir, 'private-result.png') }] } }
  let n = 0
  bridge.send = async () => {
    if (++n === 1) {
      bridge.msg(5, '旧草稿', {}, null, 'draft')
      bridge.msg(11, '私密草稿', {}, null, 'draft')
      await delay(15)
      bridge.msg(11, '私密草稿及正文', { files: [{ path: 'sandbox://private-result.png' }] })
    } else bridge.msg(12, '第二条正文')
    return { baseline: 10 }
  }
  const [first, second] = await Promise.all([
    ask(server, [{ type: 'text', text: '私密问题' }, inlineImage()], true), ask(server, '第二个问题'),
  ])
  assert.match(streamText(first), /私密草稿及正文/)
  assert.equal(second.text(), '第二条正文')
  assert.equal(rows.length, 2)
  const [a, b] = rows
  assert.deepEqual(Object.keys(a).sort(), ['stage', 'request_id', 'session_key', 'stream', 'queue_wait_ms', 'upload_ms',
    'send_rpc_ms', 'first_draft_ms', 'first_body_ms', 'download_ms', 'total_ms'].sort())
  assert.equal(a.stage, 'turn_done')
  assert.equal(a.session_key, 'main')
  assert.equal(a.stream, true)
  assert.equal(b.stream, false)
  assert.ok(a.request_id && b.request_id && a.request_id !== b.request_id)
  assert.ok(a.upload_ms >= 10 && a.send_rpc_ms >= 10 && a.download_ms >= 10)
  assert.ok(a.first_draft_ms >= a.upload_ms && a.first_body_ms - a.first_draft_ms >= 10)
  assert.ok(a.total_ms >= a.first_body_ms + a.download_ms && a.queue_wait_ms >= 0)
  assert.ok(b.queue_wait_ms >= 30 && b.first_body_ms >= b.queue_wait_ms && b.total_ms >= b.first_body_ms)
  assert.equal(b.first_draft_ms, null)
  assert.equal(b.upload_ms, 0)
  assert.equal(b.download_ms, 0)
  assert.doesNotMatch(JSON.stringify(rows), /私密|草稿|正文|问题|private-|aW1n/)
  assert.deepEqual((await request(server, { method: 'GET', url: '/health' }).done).json().latency, b)
})

test('failed turns record no invented first body; logger failure cannot replace the response', async t => {
  const rows = []
  const { server, bridge } = setup(t, { telemetry: { record(row) { rows.push(row); throw new Error('logger unavailable') } } })
  bridge.connectionState = 'auth_needed'
  assert.match((await ask(server, '敏感内容')).text(), /Cookie/)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].first_body_ms, null)
  assert.equal(rows[0].first_draft_ms, null)
  assert.doesNotMatch(JSON.stringify(rows), /Cookie|敏感内容/)
})

test('cancelActiveTurn stops only the active side chat, flushes SSE, and leaves the FIFO usable', async t => {
  const { bridge, server, compat } = setup(t)
  const empty = { ok: false, reason: 'no_active_turn' }
  assert.deepEqual(await compat.cancelActiveTurn(), empty)
  bridge.resolveSessionForThread = async () => 'side'
  const calls = []
  bridge.cancelChat = async input => { calls.push(input); await delay(5); return { cancelled: true, message_id: 'm1' } }
  const sent = once(bridge, 'sent')
  const first = request(server, { stream: true })
  await sent
  bridge.msg(11, '部分', {}, 'side', 'draft')
  await delay(0)
  assert.equal(compat.activity.phase, 'replying')
  const next = request(server)
  bridge.once('sent', () => bridge.msg(12, '继续', {}, 'side'))
  const stop = compat.cancelActiveTurn()
  assert.equal(first.res.writableEnded, undefined)
  assert.deepEqual(await stop, { ok: true, cancelledCloud: true })
  assert.deepEqual(calls, [{ sessionId: 'side' }])
  assert.match(streamText(await first.done), /^部分\n\n> \[Muse 通道提示\] .*中断/)
  assert.match(first.res.body, /data: \[DONE\]\n\n$/)
  assert.equal((await next.done).text(), '继续')
  assert.deepEqual(await compat.cancelActiveTurn(), empty)
})

test('missing or failing cancel RPC still ends the main turn without a timeout', async t => {
  const { bridge, server, compat } = setup(t)
  const calls = []
  for (const rpc of [undefined, async input => { calls.push(input); throw new Error('offline') }]) {
    bridge.cancelChat = rpc
    const sent = once(bridge, 'sent')
    const pending = request(server)
    await sent
    assert.deepEqual(await compat.cancelActiveTurn(), { ok: true, cancelledCloud: false })
    assert.match((await pending.done).text(), /中断/)
    assert.equal(compat.activity.phase, 'idle')
  }
  assert.deepEqual(calls, [{ sessionId: null }])
})

test('files arriving after final before settle: row.file, target, dedupe, failed download and relay fallback', async t => {
  const downloadDir = path.resolve('offline-media')
  const calls = [], downloads = []
  const runner = async argv => { calls.push(argv); if (argv[1] === 'video') throw new Error('failure') }
  const { bridge, server, consumed } = setup(t, { runner, downloadDir, settleMs: 250, origins: { consume: () => 'thread01' } })
  bridge.download = async ({ path: remote, dir }) => {
    downloads.push(remote)
    return { rows: [remote.endsWith('bad') ? { error: 'failed' } : { path: remote, file: path.join(dir, remote.slice(10)) }] }
  }
  const image = { kind: 'image', path: 'sandbox://ok.png' }
  bridge.once('sent', () => {
    bridge.msg(11, '完整文本', { files: [image] })
    setTimeout(() => {
      bridge.msg(12, '', { files: [image, { kind: 'video', path: 'sandbox://clip.mp4' }, { path: 'sandbox://bad' }], widget: true })
      bridge.idle()
    }, 10)
  })
  const res = await request(server).done
  assert.equal(downloads.length, 3)
  assert.deepEqual(calls[0], ['send', 'photo', '--thread', 'thread01', path.join(downloadDir, 'ok.png')])
  assert.deepEqual(consumed, [[null, 11], [null, 12]])
  assert.match(res.text(), /^完整文本\n\n附件回传失败.*clip.mp4\n附件下载失败/)
})

test('missing thread yields path only; media-off skips download and settle finishes without idle', async t => {
  const downloadDir = path.resolve('offline-media')
  const { bridge, server, compat } = setup(t, { downloadDir })
  let count = 0
  bridge.download = async () => { count++; return { rows: [{ file: path.join(downloadDir, 'a.jpg') }] } }
  bridge.on('sent', () => bridge.msg(11, '说明', { files: [{ path: 'sandbox://a.jpg' }] }))
  assert.ok((await request(server).done).text().includes(path.join(downloadDir, 'a.jpg')))
  compat.downloadMedia = false
  assert.match((await request(server).done).text(), /已关闭/)
  assert.equal(count, 1)
})

test('single Tracker FIFO even for simultaneous requests', async t => {
  const { bridge, server } = setup(t)
  const order = []
  bridge.on('sent', ({ text }) => {
    order.push(`send${text}`)
    setTimeout(() => {
      order.push(`reply${text}`)
      bridge.msg(10 + Number(text), `答${text}`)
      bridge.idle()
    }, 10)
  })
  const responses = await Promise.all(['1', '2', '3'].map(content => request(server, { messages: [{ role: 'user', content }] }).done))
  assert.deepEqual(responses.map(r => r.text()), ['答1', '答2', '答3'])
  assert.deepEqual(order, ['send1', 'reply1', 'send2', 'reply2', 'send3', 'reply3'])
})

test('auth_needed, offline, reconnect deadline and dropped connection provide friendly replies', async t => {
  const { bridge, server } = setup(t, { reconnectMs: 25 })
  let attempts = 0
  bridge.reconnect = async () => { attempts++; throw new Error('offline') }
  bridge.connectionState = 'auth_needed'
  assert.match((await request(server).done).text(), /cookies\.txt.*重新连接/)
  assert.equal(attempts, 0)
  bridge.connectionState = 'offline'
  assert.match((await request(server).done).text(), /离线/)
  assert.equal(attempts, 1)
  bridge.connectionState = 'stopped'
  bridge.reconnect = () => new Promise(() => {})
  assert.match((await request(server).done).text(), /离线/)
  assert.equal(bridge.sent.length, 0)
  bridge.connectionState = 'online'
  bridge.once('sent', () => bridge.emit('connection', { state: 'auth_needed' }))
  assert.match((await request(server).done).text(), /cookies\.txt/)
})

test('reply deadline including hung send; client disconnect removes listeners, cancels queued turn and triggers idle', async t => {
  const { bridge, server, completed, compat } = setup(t, { replyTimeoutSec: 0.04, keepAliveMs: 5 })
  const persistentListeners = bridge.listenerCount('message')
  assert.match((await request(server).done).text(), /超时/)
  const send = bridge.send
  bridge.send = () => new Promise(() => {})
  assert.match((await request(server).done).text(), /超时/)
  bridge.send = send
  compat.replyTimeoutSec = 2
  const sent = once(bridge, 'sent')
  const first = request(server, { stream: true })
  await sent
  const queued = request(server, { stream: true })
  await delay(10)
  queued.req.aborted = true
  queued.req.emit('close')
  first.res.emit('close')
  await Promise.all([first.done, queued.done])
  await delay(10)
  assert.equal(bridge.sent.length, 2)
  assert.equal(completed.length, 3)
  assert.equal(compat.activity.phase, 'idle')
  assert.equal(bridge.listenerCount('message'), persistentListeners)
  assert.equal(first.req.listenerCount('close'), 0)
  assert.equal(first.res.listenerCount('close'), 0)
  const frozen = first.res.body
  await delay(15)
  assert.equal(first.res.body, frozen)
})

test('race: synchronous final before async baseline never gets delivered twice, true push still gets through', async t => {
  let sync
  const delivered = []
  const { server, bridge } = setup(t, {
    onTurnStart: sid => sync.beginTurn(sid), onConsumedSeq: (sid, seq) => sync.markConsumed(sid, seq),
  })
  sync = new ProactiveSync({ bridge, defaultNotifyThreadId: 'thread01', notify: async ({ text }) => delivered.push(text),
    stateStore: { async getLastSeenSeq() { return 0 }, async hasDeliveredPush() { return false },
      async recordDeliveredPush() {}, async advanceLastSeenSeq() {}, async appendRecentProactive() {} } })
  bridge.send = async () => {
    bridge.msg(11, 'reply')
    bridge.msg(12, 'reminder', { push: true })
    bridge.idle()
    await delay(20)
    return { baseline: 10 }
  }
  try {
    assert.equal((await request(server).done).text(), 'reply')
    await sync.drain()
    assert.deepEqual(delivered, ['reminder'])
  } finally { await sync.dispose() }
})

test('live-order: a widget presentation arriving mid-draft never truncates the main text and extends settle for sibling files', async t => {
  const relayed = []
  const downloadDir = path.resolve('mock-downloads-live-order')
  const { server, bridge } = setup(t, {
    origins: { consume: () => 'thread01' }, settleMs: 60, downloadDir,
    runner: async args => { relayed.push(args); return { stdout: '', stderr: '' } },
  })
  bridge.download = async ({ path: p }) => ({
    rows: [{ path: p, file: path.join(downloadDir, p.endsWith('.webp') ? 'whale.webp' : 'out.txt') }],
  })
  bridge.on('sent', () => {
    bridge.msg(36, '验收②附件', {}, null, 'draft')
    setTimeout(() => bridge.msg(37, '', { widget: true, files: [{ path: 'sandbox://whale.webp', kind: 'image' }] }), 10)
    // Main text finalizes AFTER the settleMs (60ms) would have fired if widget 37 had armed it.
    setTimeout(() => bridge.msg(36, '验收②附件已发出，请核对原图和原文件。'), 90)
    setTimeout(() => bridge.msg(38, '', { widget: true, files: [{ path: 'sandbox://out.txt', kind: 'file' }] }), 130)
  })
  const res = await request(server).done
  assert.equal(res.text(), '验收②附件已发出，请核对原图和原文件。')
  assert.equal(relayed.length, 2)
  assert.deepEqual(relayed.map(a => a[1]), ['photo', 'file'])
})

const askTools = [
  { type: 'function', function: { name: 'Bash', parameters: { type: 'object' } } },
  { type: 'function', function: { name: 'AskUserQuestion', parameters: { type: 'object' } } },
]

test('AskUserQuestion: SSE emits tool_call without leaking tools, recovers single-use origin on callback, relays media and chains', async t => {
  const events = new EventEmitter()
  const origins = new OriginBinder({ events: { on(name, fn) { events.on(name, fn); return () => events.off(name, fn) } } })
  t.after(() => origins.dispose())
  const relayed = [], uploads = []
  const downloadDir = path.resolve('mock-downloads-ask-card')
  const { server, bridge } = setup(t, {
    origins, settleMs: 15, downloadDir,
    runner: async args => { relayed.push(args); return { stdout: '', stderr: '' } },
  })
  bridge.resolveSessionForThread = async id => (id === 'thread01' ? 'side-ask' : null)
  bridge.uploadFile = async input => { uploads.push(input); return { path: remote('once.png') } }
  bridge.download = async ({ path: p }) => ({ rows: [{ path: p, file: path.join(downloadDir, 'out.png') }] })
  let turn = 0
  bridge.on('sent', () => {
    turn++
    if (turn === 1) {
      bridge.msg(11, '请选下一步', {
        message_id: 'msg-opt-1',
        card: { id: 'c1', title: '说明卡', url: 'https://example.org' },
        choices: [{ options: ['已选过'], selected: '已选过' }, { options: ['开始审批卡测试', '先不测审批卡'] }],
      }, 'side-ask')
    } else if (turn === 2) {
      bridge.msg(12, '再选确认', {
        message_id: 'msg-opt-2',
        choices: [{ options: ['确认', '取消'] }],
        files: [{ kind: 'image', path: 'sandbox://out.png' }],
      }, 'side-ask')
    } else {
      bridge.msg(13, '全部完成', {}, 'side-ask')
    }
  })

  const outSys = {}
  events.emit('chat.system.transform', { providerId: 'muse-ai', threadId: 'thread01', systemPrompt: 'sys' }, outSys)
  const firstMessages = [
    { role: 'system', content: outSys.systemPrompt },
    { role: 'user', content: [{ type: 'text', text: '发个选项' }, inlineImage()] },
  ]
  const res1 = await request(server, { stream: true, tools: askTools, messages: firstMessages }).done
  assert.equal(uploads.length, 1)
  assert.equal(bridge.sent[0].sessionId, 'side-ask')
  assert.equal(bridge.sent[0].tools, undefined)
  const text1 = streamText(res1)
  assert.match(text1, /^请选下一步/)
  assert.match(text1, /说明卡/)
  assert.match(text1, /已选：已选过/)
  assert.doesNotMatch(text1, /1\. 开始审批卡测试/)
  const frames1 = res1.frames()
  assert.equal(frames1.at(-1).finish_reason, 'tool_calls')
  const tc1 = frames1.find(f => f.delta.tool_calls)?.delta.tool_calls[0]
  assert.equal(tc1.function.name, 'AskUserQuestion')
  const args1 = JSON.parse(tc1.function.arguments)
  assert.deepEqual(args1.questions[0].options, [{ label: '开始审批卡测试' }, { label: '先不测审批卡' }])

  // Step 2: same consumed system ticket + role: "tool" result must recover thread01/side-ask and NOT re-upload old image.
  const step2Messages = [
    ...firstMessages,
    { role: 'assistant', content: text1, tool_calls: [tc1] },
    { role: 'tool', tool_call_id: tc1.id, content: [{ type: 'text', text: JSON.stringify({
      answers: { [args1.questions[0].question]: '开始审批卡测试' }, skipped: false, message: 'The user answered.',
    }) }] },
  ]
  const res2 = await request(server, { stream: true, tools: askTools, messages: step2Messages }).done
  assert.equal(uploads.length, 1)
  assert.deepEqual(bridge.sent[1], { text: '开始审批卡测试', sessionId: 'side-ask', inReplyTo: 'msg-opt-1' })
  assert.deepEqual(relayed, [['send', 'photo', '--thread', 'thread01', path.join(downloadDir, 'out.png')]])
  const tc2 = res2.frames().find(f => f.delta.tool_calls)?.delta.tool_calls[0]
  assert.equal(tc2.function.name, 'AskUserQuestion')
  const args2 = JSON.parse(tc2.function.arguments)

  // Step 3: custom free-text answer on chained card
  const step3Messages = [
    ...step2Messages,
    { role: 'assistant', content: '再选确认', tool_calls: [tc2] },
    { role: 'tool', tool_call_id: tc2.id, content: JSON.stringify({
      answers: { [args2.questions[0].question]: '我自定义改天再测' }, skipped: false, message: 'The user answered.',
    }) },
  ]
  const res3 = await request(server, { stream: false, tools: askTools, messages: step3Messages }).done
  assert.deepEqual(bridge.sent[2], { text: '我自定义改天再测', sessionId: 'side-ask', inReplyTo: 'msg-opt-2' })
  assert.equal(res3.text(), '全部完成')
  assert.equal(res3.json().choices[0].finish_reason, 'stop')
})

test('AskUserQuestion: skip/dismiss/no-window never sends to Muse, preserves 15m numeric fallback, and rejects replay/unknown IDs', async t => {
  const { server, bridge } = setup(t, { settleMs: 10 })
  let seq = 10
  bridge.on('sent', () => {
    seq++
    if (seq === 11) {
      bridge.msg(seq, '选一个', { message_id: 'opt-skip', choices: [{ options: ['今天', '明天'] }] })
    } else {
      bridge.msg(seq, '收到选择')
    }
  })
  const res1 = await request(server, { stream: false, tools: askTools, messages: [{ role: 'user', content: '给选项' }] }).done
  const msg1 = res1.json().choices[0].message
  assert.equal(res1.json().choices[0].finish_reason, 'tool_calls')
  assert.equal(msg1.tool_calls[0].function.name, 'AskUserQuestion')
  const callId = msg1.tool_calls[0].id

  // User skips card -> local fallback note only, zero bridge.send!
  const skipRes = await request(server, { stream: false, tools: askTools, messages: [
    { role: 'user', content: '给选项' },
    msg1,
    { role: 'tool', tool_call_id: callId, content: JSON.stringify({
      answers: {}, skipped: true, message: 'The user skipped the question(s) without choosing an answer.',
    }) },
  ] }).done
  assert.equal(bridge.sent.length, 1)
  assert.equal(skipRes.json().choices[0].finish_reason, 'stop')
  assert.match(skipRes.text(), /已跳过选项卡片[\s\S]*1\. 今天\n2\. 明天/)

  // Replaying the consumed tool_call_id or sending an unknown one must NEVER re-send the prior user message.
  const replay = await request(server, { stream: false, tools: askTools, messages: [
    { role: 'user', content: '给选项' },
    msg1,
    { role: 'tool', tool_call_id: callId, content: JSON.stringify({ answers: { q: '今天' }, skipped: false }) },
  ] }).done
  assert.equal(bridge.sent.length, 1)
  assert.match(replay.text(), /已过期/)

  // Numeric fallback still works within 15 minutes!
  const numRes = await request(server, { stream: false, tools: askTools, messages: [{ role: 'user', content: '2' }] }).done
  assert.equal(numRes.text(), '收到选择')
  assert.deepEqual(bridge.sent[1], { text: '明天', sessionId: null, inReplyTo: 'opt-skip' })
})

test('AskUserQuestion falls back to numbered text when tool_choice is none or choice groups exceed 4', async t => {
  const { server, bridge } = setup(t, { settleMs: 10 })
  let seq = 10
  bridge.on('sent', () => {
    seq++
    if (seq === 11) {
      bridge.msg(seq, '二选一', { choices: [{ options: ['甲', '乙'] }] })
    } else {
      bridge.msg(seq, '五组', { choices: Array.from({ length: 5 }, (_, i) => ({ options: [`项${i + 1}`] })) })
    }
  })
  const disabled = await request(server, { stream: false, tools: askTools, tool_choice: 'none' }).done
  assert.equal(disabled.json().choices[0].finish_reason, 'stop')
  assert.equal(disabled.json().choices[0].message.tool_calls, undefined)
  assert.match(disabled.text(), /1\. 甲\n2\. 乙/)

  const tooMany = await request(server, { stream: false, tools: askTools }).done
  assert.equal(tooMany.json().choices[0].finish_reason, 'stop')
  assert.equal(tooMany.json().choices[0].message.tool_calls, undefined)
  assert.match(tooMany.text(), /1\. 项5/)
})

test('transient offline mid-turn recovers via live message or reopened snapshot with zero fake offline bubble', async t => {
  const { server, bridge } = setup(t, { settleMs: 15, offlineGraceMs: 150, replyTimeoutSec: 2 })
  let probes = 0
  bridge.ensureConnected = async () => { probes++; return bridge }
  let turn = 0
  bridge.on('sent', () => {
    turn++
    // Simulate the exact 21:00:45 incident: send succeeds, then bridge emits transient offline.
    bridge.connectionState = 'offline'
    bridge.emit('connection', { state: 'offline', detail: 'poll blip' })
    setTimeout(() => {
      bridge.connectionState = 'online'
      bridge.emit('connection', { state: 'online' })
      if (turn === 1) {
        bridge.msg(11, '真回复照常到达')
      } else {
        // Second turn: bridge process restarted and recovered the reply via opened snapshot.
        bridge.emit('opened', { session_id: null, messages: [
          { seq: 12, role: 'assistant', final: true, text: '重连快照捞回真回复' },
        ] })
      }
    }, 35)
  })
  const first = await request(server, { stream: true }).done
  assert.equal(streamText(first), '真回复照常到达')
  assert.doesNotMatch(streamText(first), /离线/)
  const second = await request(server, { stream: false }).done
  assert.equal(second.text(), '重连快照捞回真回复')
  assert.doesNotMatch(second.text(), /离线/)
  assert.ok(probes >= 2)
})

test('sustained offline beyond grace window emits a clearly tagged channel notice, never impersonating Muse', async t => {
  const { server, bridge } = setup(t, { settleMs: 15, offlineGraceMs: 45, replyTimeoutSec: 2 })
  bridge.once('sent', () => {
    bridge.connectionState = 'offline'
    bridge.emit('connection', { state: 'offline', detail: 'down' })
  })
  const res = await request(server, { stream: false }).done
  assert.match(res.text(), /^> \[Muse 通道提示\] .*持续离线.*重新连接/)
})

test('pre-send transport error retries once via ensureConnected, while timeout never duplicates cloud sends', async t => {
  const { server, bridge } = setup(t, { settleMs: 15, replyTimeoutSec: 2 })
  let ensureCalls = 0
  bridge.ensureConnected = async () => { ensureCalls++; bridge.connectionState = 'online'; return bridge }
  let mode = 'transport'
  let calls = 0
  bridge.send = async input => {
    calls++
    bridge.sent.push(input)
    if (mode === 'transport' && calls === 1) {
      bridge.connectionState = 'offline'
      throw Object.assign(new Error('pipe closed'), { kind: 'transport' })
    }
    if (mode === 'timeout') {
      throw Object.assign(new Error('send rpc timeout'), { kind: 'timeout' })
    }
    bridge.msg(11, '重试后送达')
    return { baseline: 10 }
  }
  const ok = await request(server, { stream: false }).done
  assert.equal(ok.text(), '重试后送达')
  assert.equal(calls, 2)
  assert.equal(ensureCalls, 1)

  mode = 'timeout'
  const timedOut = await request(server, { stream: false }).done
  assert.match(timedOut.text(), /超时/)
  assert.equal(calls, 3, 'timeout must NEVER trigger a second cloud send')
})

test('streaming strips raw [[hatch_widget:...]] markers and hydrates late-arriving option widgets into AskUserQuestion cards', async t => {
  const { server, bridge } = setup(t, { settleMs: 15, widgetRetryDelayMs: 15 })
  const historyCalls = []
  let historyAttempts = 0
  bridge.history = async opts => {
    historyCalls.push(opts)
    historyAttempts += 1
    if (historyAttempts === 1) {
      return { messages: [{ seq: 21, id: 'm21', role: 'assistant', final: true, text: '你先选方向。\n\n[[hatch_widget:widget-abc123def456]]', choices: [] }] }
    }
    return {
      messages: [{
        seq: 21, id: 'm21', role: 'assistant', final: true, text: '你先选方向。',
        choices: [{ id: 'widget-abc123def456', options: ['选择绿茶', '选择咖啡'], selected: null }],
      }],
    }
  }
  bridge.once('sent', () => {
    bridge.msg(21, '你先选方向。\n\n[[hatch_', {}, null, 'draft')
    bridge.msg(21, '你先选方向。\n\n[[hatch_widget:widget-abc123def456]]', {}, null, 'draft')
    // Final arrives BEFORE Muse attaches payload.widgets -> bridge.py leaves raw marker and empty choices.
    bridge.msg(21, '你先选方向。\n\n[[hatch_widget:widget-abc123def456]]', { id: 'm21', choices: [] })
  })

  const res = await request(server, {
    stream: true,
    messages: [{ role: 'user', content: '选方向' }], tools: askTools,
  }).done
  assert.equal(streamText(res), '你先选方向。')
  assert.doesNotMatch(streamText(res), /hatch_widget/)
  assert.equal(historyCalls.length, 2)
  assert.equal(historyCalls[0].beforeSeq, 22)
  const toolFrame = res.frames().find(f => f.delta?.tool_calls)
  assert.ok(toolFrame, 'hydrated late option widget must emit AskUserQuestion tool_call')
  const toolCall = toolFrame.delta.tool_calls[0]
  assert.equal(toolCall.function.name, 'AskUserQuestion')
  const parsedArgs = JSON.parse(toolCall.function.arguments)
  assert.deepEqual(parsedArgs.questions[0].options.map(o => o.label), ['选择绿茶', '选择咖啡'])
  assert.equal(res.frames().at(-1).finish_reason, 'tool_calls')
})

test('live snapshots require a matching history draft, stream before final and stop with the turn', async t => {
  const { server, bridge } = setup(t)
  let emit, watchSignal
  bridge.watchReply = async (sid, signal, receive) => {
    watchSignal = signal
    emit = (text, id = 'a', session_id = sid) => receive({ event: 'snapshot', session_id, id, text })
  }
  const sent = once(bridge, 'sent')
  const { res, done } = request(server, { stream: true })
  await sent
  await delay(0)
  emit('正文第一段')
  emit('其他会话', 'a', 'other')
  emit('无关推送', 'push')
  assert.equal(streamText(res), '')
  bridge.msg(11, '正文', { id: 'a' }, null, 'draft')
  await delay(0)
  assert.equal(streamText(res), '正文第一段')
  emit('正文第一段第二段')
  emit('正文第一段第二段')
  bridge.msg(11, '正文第一段', { id: 'a' }, null, 'draft')
  await delay(0)
  assert.equal(streamText(res), '正文第一段第二段')
  bridge.msg(11, '正文第一段第二段。', { id: 'a' })
  emit('正文第一段第二段。迟到')
  await done
  assert.equal(streamText(res), '正文第一段第二段。')
  assert.equal(watchSignal.aborted, true)
})

test('subscription failure leaves history delivery intact and never resends', async t => {
  const { server, bridge } = setup(t)
  bridge.watchReply = async () => { throw new Error('offline') }
  bridge.once('sent', () => bridge.msg(11, '正常回复'))
  const res = await request(server, { stream: true }).done
  assert.equal(streamText(res), '正常回复')
  assert.equal(bridge.sent.length, 1)
})

test('cold subscription waits for acknowledgement before sending, with history fallback', async t => {
  for (const ready of [true, false]) {
    const { server, bridge } = setup(t)
    let release, receive
    const gate = new Promise(resolve => { release = resolve })
    bridge.watchReply = (sid, signal, callback) => { receive = callback }
    bridge.waitForWatch = () => gate
    bridge.once('sent', () => {
      bridge.msg(11, '01见', { id: 'whale' }, null, 'draft')
      if (ready) receive({ event: 'snapshot', session_id: null, id: 'whale', text: '01见过雪' })
    })
    const { res, done } = request(server, { stream: true })
    await delay(20)
    assert.equal(bridge.sent.length, 0)
    assert.equal(typeof receive, 'function')
    release(ready)
    await delay(10)
    assert.equal(bridge.sent.length, 1)
    assert.equal(streamText(res), ready ? '01见过雪' : '01见')
    bridge.msg(11, '01见过雪的蓝鲸', { id: 'whale' })
    await done
    assert.equal(streamText(res), '01见过雪的蓝鲸')
  }
})

test('0.3.44 holds split product placeholders until the final link replaces them', async t => {
  const { server, bridge } = setup(t)
  const sent = once(bridge, 'sent')
  const { res, done } = request(server, { stream: true })
  await sent
  for (const text of ['推荐 p', '推荐 prod', '推荐 product，价格 10 元']) {
    bridge.msg(11, text, {}, null, 'draft')
  }
  await delay(0)
  assert.equal(streamText(res), '推荐')
  const final = '推荐 [椅子](https://example.test/chair)，价格 10 元'
  bridge.msg(11, final)
  await done
  assert.equal(streamText(res), final)
})
