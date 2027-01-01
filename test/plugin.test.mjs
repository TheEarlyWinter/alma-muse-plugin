import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import path from 'node:path'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { EventEmitter, once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { activate, isMuseChatTarget } from '../core/plugin.mjs'
import { StateStore } from '../core/state.mjs'
import { LatencyLogger } from '../core/telemetry.mjs'

const muse = { id: 'thread01', model: 'plugin:alma-muse-plugin:muse-ai:muse' }
const other = { id: 'thread02', providerId: 'another', model: 'muse' }
const approval = { id: 'ask1', revision: 0, title: '<b>title</b>', action: '执行', summary: '预览',
  details: [{ label: '位置', value: '<img src=x>' }], expires_at_ms: 0,
  options: [{ kind: 'allow_once', scope: 'site' }, { kind: 'deny' }] }

function host() {
  const hooks = new Map(), commands = new Map(), resources = [], snapshots = [], external = [], calls = []
  const settings = { port: 0, defaultNotifyThreadId: 'thread01' }
  const h = { hooks, commands, resources, snapshots, external, calls, settings, active: muse }
  const resource = (opts, close) => {
    const item = { ...opts, actions: [], visible: false, disposed: false,
      hide() { this.actions.push('hide'); this.visible = false },
      show() { this.actions.push('show'); this.visible = true },
      dispose() { this.disposed = true; close?.() },
    }
    resources.push(item)
    return item
  }
  h.emit = async (name, input, output = {}) => {
    for (const fn of hooks.get(name) ?? []) await fn(input, output)
    return output
  }
  h.change = async (key, value) => { settings[key] = value; await h.didChange({ key }) }
  h.context = {
    id: 'alma-muse-plugin', logger: { warn: text => calls.push(text) },
    chat: { getActiveThread: async () => h.active, getThread: async id => [muse, other].find(t => t.id === id) },
    settings: { get: (k, fallback) => settings[k] ?? fallback,
      onDidChange(fn) { h.didChange = fn; return resource({}, () => { h.didChange = null }) } },
    events: { on(name, fn) {
      if (!hooks.has(name)) hooks.set(name, new Set())
      hooks.get(name).add(fn)
      return resource({}, () => hooks.get(name).delete(fn))
    } },
    commands: { register(name, fn) { commands.set(name, fn); return resource({}, () => commands.delete(name)) } },
    providers: { register(provider) {
      h.provider = provider
      calls.push('provider')
      return resource({}, () => { h.provider = undefined })
    } },
    ui: {
      createPanel(opts) {
        h.panel = resource({ ...opts,
          onMessage(fn) { h.message = fn; return resource({}, () => { h.message = null }) },
          postMessage(msg) { snapshots.push(msg); h.fromHost?.(msg) },
        })
        return h.panel
      },
      createStatusBarItem: opts => h.status = resource(opts),
      createToolbarButton: opts => h.toolbar = resource(opts),
      openExternal: async url => { external.push(url) },
      showNotification() { throw new Error('No automatic popups') },
    },
  }
  return h
}

async function launch(t, { active = muse, configure, failStart = false, model = 'main' } = {}) {
  const dir = await fs.mkdtemp(fileURLToPath(new URL('../.muse-host-', import.meta.url)))
  const stateStore = new StateStore(path.join(dir, 'state.json'))
  const h = host()
  h.active = active
  h.settings.sessionRoutingMode = model
  const bridge = Object.assign(new EventEmitter(), {
    connectionState: 'stopped', identity: { name: 'Muse助手' }, vmId: 'test-VM', stopCount: 0,
    state(state) { this.connectionState = state; this.emit('connection', { state }) },
    async start() {
      h.calls.push('start')
      this.state(failStart ? 'auth_needed' : 'online')
      if (failStart) throw new Error('auth')
    },
    async stop() { this.stopCount++; this.connectionState = 'stopped' },
    async reconnect() { h.calls.push('reconnect'); this.state('online') },
    async status() { h.calls.push('status'); return {} },
    async approvals() { h.calls.push('approvals'); return { pending: [] } },
    async approvalDecide(choice) { h.choice = choice; return { ok: true } },
    async resolveSessionForThread(id) { h.route = id; return this.sessionRoutingMode === 'side_chat' ? 'side-a' : null },
    async send(input) { h.sent = input; this.emit('sent'); return { baseline: 3 } },
  })
  h.bridge = bridge
  h.notices = []
  h.deps = { bridge, stateStore, downloadDir: dir, runner: async () => { throw new Error('unexpected CLI') },
    telemetry: { setEnabled() {}, record() {}, lastSummary: () => null, async drain() {} },
    fetchImpl: async (url, options) => {
      if (options.method === 'GET' && url.endsWith('/api/bots')) return { ok: true, json: async () => [] }
      h.notices.push({ url, body: JSON.parse(options.body) })
      return h.blocked ? { status: 409, ok: false } : { status: 204, ok: true }
    } }
  await configure?.(h)
  t.after(async () => {
    await h.plugin?.dispose()
    await fs.rm(dir, { recursive: true, force: true })
  })
  h.plugin = await activate(h.context, h.deps)
  return h
}

// Execute the actual panel script with a small text-only DOM and an in-memory host.
function mount(h) {
  const nodes = new Map(), timers = new Set(), sent = []
  let onHide
  function createElement(tag) {
    return { tag, children: [], dataset: {}, textContent: '',
      appendChild(child) { this.children.push(child) }, replaceChildren() { this.children.length = 0 } }
  }
  const byId = id => nodes.get(id)
  for (const [, id] of h.panel.html.matchAll(/id="([^"]+)"/g)) nodes.set(id, createElement('div'))
  const window = { alma: {
    postMessage(msg) { sent.push(msg); h.processing = h.message(msg) },
    onMessage(fn) { h.fromHost = fn },
  }, addEventListener(name, fn) { if (name === 'pagehide') onHide = fn } }
  const script = h.panel.html.match(/<script>([\s\S]*)<\/script>/)[1]
  assert.doesNotMatch(script, /innerHTML|outerHTML|document\.write|eval\(/)
  vm.runInNewContext(script, { window, document: { createElement, getElementById: byId },
    setInterval: fn => { timers.add(fn); return fn }, clearInterval: fn => timers.delete(fn) })
  const flatten = node => [node, ...node.children.flatMap(flatten)]
  return { byId, sent, all: id => flatten(byId(id)), close() { onHide(); assert.equal(timers.size, 0) } }
}

function chat(h, prompt, content = '你好') {
  const server = h.plugin.server
  const req = Object.assign(new EventEmitter(), { url: '/v1/chat/completions', method: 'POST', complete: true,
    headers: { authorization: `Bearer ${server.localApiKey}` },
    async *[Symbol.asyncIterator]() { yield JSON.stringify({ messages: [{ role: 'system', content: prompt }, { role: 'user', content }], stream: true }) },
  })
  const res = Object.assign(new EventEmitter(), { text: '', writeHead() {}, write(data) { this.text += data }, end(data) { this.text += data } })
  return server.handle(req, res).then(() => res.text)
}

test('isMuseChatTarget covers SDK and first-colon host variants without leaking UI to unrelated providers', () => {
  for (const target of [muse, { providerId: 'muse-ai' }, { providerId: 'plugin:alma-muse-plugin:muse-ai' },
    { providerId: 'plugin', model: 'alma-muse-plugin:muse-ai:muse' }]) assert.equal(isMuseChatTarget(target), true)
  for (const target of [undefined, {}, other, { model: 'muse' }, { providerId: 'plugin', model: 'other:muse-ai:muse' },
    { providerId: 'different', model: muse.model }, { providerId: 'muse-ai2' }]) assert.equal(isMuseChatTarget(target), false)
})

test('disabled plugin creates no handles; registered provider, SDK, commands and complete idempotent teardown', async t => {
  const disabled = host()
  disabled.settings.enabled = false
  await (await activate(disabled.context)).dispose()
  assert.equal(disabled.resources.length, 0)
  const h = await launch(t)
  const { provider, plugin, bridge } = h
  assert.equal(provider.id, 'muse-ai')
  assert.equal(provider.name, 'Muse')
  assert.equal(provider.authType, 'none')
  assert.equal(provider.sdkType, 'openai-compatible')
  assert.equal(await provider.isAuthenticated(), true)
  assert.deepEqual(await provider.getModels(), [{ id: 'muse', name: 'Muse', capabilities: {
    streaming: true, reasoning: false, functionCalling: true, vision: true,
  } }])
  const sdk = await provider.getSDKConfig()
  assert.equal(sdk.baseURL, `http://127.0.0.1:${plugin.server.port}/v1`)
  assert.ok(sdk.apiKey && sdk.apiKey === plugin.server.localApiKey)
  assert.equal(plugin.server.http.listening, true)
  assert.ok(h.calls.indexOf('start') > h.calls.indexOf('provider'))
  assert.deepEqual([...h.commands.keys()].sort(), ['openPanel', 'reconnect', 'status'])
  assert.equal(h.panel.visible, false)
  await h.commands.get('status')()
  assert.equal(h.panel.visible, true)
  assert.equal(JSON.stringify(h.snapshots).includes(sdk.apiKey), false)
  const sent = once(bridge, 'sent')
  const request = chat(h, 'system')
  await sent
  await Promise.all([plugin.dispose(), plugin.dispose(), request])
  assert.equal(plugin.server.http.listening, false)
  assert.equal(bridge.stopCount, 1)
  assert.deepEqual(bridge.eventNames(), [])
  assert.equal(h.resources.filter(r => !r.disposed).length, 0)
  assert.equal(h.commands.size, 0)
  assert.ok([...h.hooks.values()].every(set => set.size === 0))
  assert.equal(h.didChange, null)
  assert.equal(h.message, null)
})

test('status and toolbar initially hidden, track only active Muse chats and ignore background events', async t => {
  const h = await launch(t, { active: other })
  const check = visible => { for (const item of [h.toolbar, h.status]) assert.equal(item.visible, visible) }
  for (const item of [h.toolbar, h.status]) assert.equal(item.actions[0], 'hide')
  check(false)
  await h.emit('chat.system.transform', { threadId: muse.id, providerId: 'muse-ai', systemPrompt: '' })
  check(false)
  await h.emit('thread.created', { threadId: muse.id, model: muse.model })
  check(false)
  h.active = muse
  await h.emit('thread.created', { threadId: muse.id, model: muse.model })
  check(true)
  await h.emit('chat.message.willSend', { threadId: muse.id, providerId: 'other' })
  check(false)
  await h.emit('chat.system.transform', { threadId: muse.id, providerId: 'plugin', model: 'alma-muse-plugin:muse-ai:muse' })
  check(true)
  await h.emit('thread.deleted', { threadId: other.id })
  check(true)
  h.active = other
  await h.emit('thread.deleted', { threadId: muse.id })
  check(false)
  await h.emit('thread.activated', { threadId: muse.id, providerId: 'plugin', model: 'alma-muse-plugin:muse-ai:muse' })
  check(true)
  await h.emit('thread.activated', { threadId: other.id })
  await delay(0)
  check(false)
})

test('bridge auth failure does not block activation; actual panel script renders safe approval, disables clicks and reconnects', async t => {
  const h = await launch(t, { failStart: true })
  const panel = mount(h)
  await h.processing
  assert.equal(panel.byId('auth').hidden, false)
  assert.match(h.status.text, /Cookie已过期/)
  panel.byId('reconnect').onclick()
  await h.processing
  assert.equal(panel.byId('auth').hidden, true)
  assert.equal(panel.byId('name').textContent, 'Muse助手')
  assert.match(panel.byId('vm').textContent, /test-VM/)
  assert.ok(h.calls.includes('reconnect'))
  h.bridge.emit('approvals', { pending: [approval] })
  await h.message({ action: 'ready' })
  assert.equal(h.status.text, 'Muse助手 · 1条待审批')
  const items = panel.all('approvals')
  assert.ok(items.some(n => n.textContent === '<b>title</b>'))
  assert.ok(items.some(n => n.textContent === '<img src=x>'))
  const allow = items.find(n => n.tag === 'button' && n.textContent.includes('允许一次'))
  const clickCount = panel.sent.length
  allow.onclick(); allow.onclick()
  assert.equal(panel.sent.length, clickCount + 1)
  assert.ok(panel.all('approvals').filter(n => n.tag === 'button').every(n => n.disabled))
  await h.processing
  assert.deepEqual(h.choice, { id: 'ask1', decision: 'allow_once', revision: 0, scope: 'site' })
  assert.equal(panel.byId('feedback').textContent, '审批已处理。')
  assert.equal(h.status.text, 'Muse助手 · 在线')
  panel.byId('refresh').onclick(); await h.processing
  assert.ok(h.calls.includes('status') && h.calls.includes('approvals'))
  panel.byId('open_cloud').onclick(); await h.processing
  assert.deepEqual(h.external, ['https://muse.ai/'])
  await h.commands.get('reconnect')()
  assert.equal(h.calls.filter(c => c === 'reconnect').length, 2)
  panel.close()
})

test('panel cancel button follows thinking/replying, stops the correct session once and refreshes idle', async t => {
  const h = await launch(t, { model: 'side_chat' })
  const panel = mount(h)
  t.after(() => panel.close())
  await h.processing
  const cancel = panel.byId('cancel_turn')
  assert.match(h.panel.html, /中断当前回复/)
  assert.ok(cancel.hidden && cancel.disabled)
  const calls = []
  h.bridge.cancelChat = async input => { calls.push(input); return { cancelled: true, message_id: 'm4' } }
  const { systemPrompt } = await h.emit('chat.system.transform', { threadId: muse.id, providerId: 'muse-ai' })
  const sent = once(h.bridge, 'sent')
  const reply = chat(h, systemPrompt)
  await sent
  await h.message({ action: 'ready' })
  assert.equal(h.snapshots.at(-1).activity.phase, 'thinking')
  assert.ok(!cancel.hidden && !cancel.disabled)
  h.bridge.emit('draft', { session_id: 'side-a', message: { role: 'assistant', seq: 4, text: '开始' } })
  await delay(0)
  await h.message({ action: 'ready' })
  assert.equal(h.snapshots.at(-1).activity.phase, 'replying')
  assert.ok(!cancel.hidden && !cancel.disabled)
  cancel.onclick(); cancel.onclick()
  assert.ok(cancel.disabled)
  assert.equal(panel.sent.filter(m => m.action === 'cancel_turn').length, 1)
  await h.processing
  assert.match(await reply, /中断[\s\S]*\[DONE\]/)
  assert.deepEqual(calls, [{ sessionId: 'side-a' }])
  const result = () => h.snapshots.findLast(m => m.type === 'result' && m.action === 'cancel_turn')
  assert.ok(result().ok && result().cancelledCloud)
  assert.match(panel.byId('feedback').textContent, /已中断/)
  assert.equal(h.snapshots.at(-1).activity.phase, 'idle')
  assert.ok(cancel.hidden && cancel.disabled)
  await h.message({ action: 'cancel_turn' })
  assert.equal(result().ok, false)
  assert.equal(result().reason, 'no_active_turn')
  assert.equal(calls.length, 1)
})

test('uploadMedia manifest, startup override, live vision upload and configured Muse URL', async t => {
  const manifest = JSON.parse(await fs.readFile(new URL('../manifest.json', import.meta.url), 'utf8'))
  assert.deepEqual(manifest.contributes.configuration.properties.uploadMedia, {
    type: 'boolean', default: true, description: 'Upload inbound images and local Alma attachments to Muse workspace.',
  })
  const h = await launch(t, { configure: host => {
    host.settings.uploadMedia = false
    host.settings.museWebUrl = 'https://muse.example'
  } })
  const { bridge, plugin } = h
  assert.equal(plugin.server.compat.museWebUrl, h.settings.museWebUrl)
  assert.equal(plugin.proactive.museWebUrl, h.settings.museWebUrl)
  assert.equal((await h.provider.getModels())[0].capabilities.vision, true)
  plugin.server.compat.settleMs = 25
  const uploads = []
  bridge.uploadFile = async input => { uploads.push(input); return { path: 'workspace/your_files/alma_uploads/img.png', bytesWritten: 3 } }
  bridge.on('sent', () => bridge.emit('message', { message: { role: 'assistant', seq: 4, text: '图片', final: true,
    card: { type: 'space', title: '资料空间' } } }))
  const send = async () => {
    const { systemPrompt } = await h.emit('chat.system.transform', { threadId: muse.id, providerId: 'muse-ai' })
    return chat(h, systemPrompt, [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aW1n' } }])
  }
  assert.match(await send(), /上传已关闭/)
  assert.equal(h.sent, undefined)
  await h.change('uploadMedia', true)
  assert.match(await send(), /https:\/\/muse\.example/)
  assert.match(h.sent.text, /^请查看我上传的附件。\n\n\[image:image\/png /)
  await h.change('uploadMedia', false)
  assert.match(await send(), /上传已关闭/)
  assert.equal(uploads.length, 1)
  assert.equal(uploads[0].dataBase64, 'aW1n')
})

test('v0.2 settings, live panel metrics, proactive choice callback and awaited telemetry shutdown', async t => {
  const manifest = JSON.parse(await fs.readFile(new URL('../manifest.json', import.meta.url), 'utf8'))
  const props = manifest.contributes.configuration.properties
  assert.deepEqual(props.systemNotifyMode, { type: 'string', default: 'urgent', enum: ['off', 'urgent', 'all'],
    description: 'System notification level for proactive Muse messages and approvals.' })
  assert.deepEqual(props.choiceReplyMapping, { type: 'boolean', default: true,
    description: 'Map bare numeric replies (e.g. 1, 2) to the latest Muse option choice text.' })
  assert.deepEqual(props.enableTelemetry, { type: 'boolean', default: true,
    description: 'Record sanitized per-turn latency metrics to latency.jsonl.' })
  let enabled, summary, drained = false
  const rows = []
  const telemetry = {
    setEnabled(value) { enabled = value }, record(row) { if (enabled) rows.push(row) }, lastSummary: () => summary,
    async drain() { await delay(5); drained = true },
  }
  const h = await launch(t, { configure(h) {
    h.settings.enableTelemetry = false
    h.settings.choiceReplyMapping = false
    h.deps.telemetry = telemetry
  } })
  const { plugin, bridge } = h
  const compat = plugin.server.compat
  compat.settleMs = 2
  assert.equal(compat.telemetry, telemetry)
  assert.equal(enabled, false)
  assert.equal(compat.choiceReplyMapping, false)
  const panel = mount(h)
  t.after(() => panel.close())
  await h.processing
  const channel = () => panel.all('chat').map(el => el.textContent).join(' ')
  assert.equal(h.snapshots.at(-1).systemNotifyMode, 'urgent')
  assert.equal(h.snapshots.at(-1).latency, null)
  assert.match(channel(), /暂无记录/)
  const notifyMode = t.mock.method(plugin.proactive, 'setSystemNotifyMode')
  summary = { first_body_ms: 1200, total_ms: 3800, queue_wait_ms: 0 }
  await h.change('systemNotifyMode', 'all')
  await h.change('choiceReplyMapping', true)
  await h.change('enableTelemetry', true)
  await h.message({ action: 'ready' })
  assert.equal(notifyMode.mock.calls.at(-1).arguments[0], 'all')
  assert.equal(h.snapshots.at(-1).systemNotifyMode, 'all')
  assert.deepEqual(h.snapshots.at(-1).latency, summary)
  assert.match(channel(), /系统通知.*全部/)
  assert.match(channel(), /首字 1\.2s · 总计 3\.8s（排队 0ms）/)
  assert.equal(enabled, true)
  assert.equal(compat.choiceReplyMapping, true)
  await h.change('systemNotifyMode', 'off')
  bridge.emit('message', { session_id: null, message: { role: 'assistant', push: true, seq: 4, final: true,
    message_id: 'push-id', text: '选择时间', choices: [{ options: ['今天', '明天'] }] } })
  await plugin.proactive.drain()
  let seq = 4
  bridge.on('sent', () => bridge.emit('message', { message: { role: 'assistant', seq: ++seq, final: true, text: '答复' } }))
  await chat(h, '', '选2')
  assert.deepEqual(h.sent, { text: '明天', inReplyTo: 'push-id', sessionId: null })
  assert.equal(rows.length, 1)
  await h.change('choiceReplyMapping', false)
  await h.change('enableTelemetry', false)
  compat.rememberChoices(null, { options: ['今天'], messageId: 'push-id-2', at: Date.now() })
  await chat(h, '', '1')
  assert.deepEqual(h.sent, { text: '1', sessionId: null })
  assert.equal(enabled, false)
  assert.equal(rows.length, 1)
  await plugin.dispose()
  assert.equal(drained, true)
})

test('v0.2 production JSONL matches the panel and contains no prompt, reply or title after shutdown', async t => {
  let filePath
  const h = await launch(t, { model: 'side_chat', configure(h) {
    filePath = path.join(h.deps.downloadDir, 'latency.jsonl')
    h.deps.telemetry = new LatencyLogger({ filePath })
    h.settings.systemNotifyMode = 'off'
  } })
  h.plugin.server.compat.settleMs = 2
  await h.emit('thread.activated', { threadId: muse.id, model: muse.model, title: 'private-title' })
  h.bridge.on('sent', () => h.bridge.emit('message', { session_id: 'side-a',
    message: { role: 'assistant', seq: 4, final: true, text: 'private-answer' } }))
  const { systemPrompt } = await h.emit('chat.system.transform', { threadId: muse.id, providerId: 'muse-ai' })
  assert.match(await chat(h, systemPrompt, 'private-question'), /private-answer/)
  await h.message({ action: 'ready' })
  const snapshot = h.snapshots.at(-1)
  assert.equal(snapshot.systemNotifyMode, 'off')
  assert.equal(snapshot.latency.session_key, 'side-a')
  assert.equal(snapshot.latency.stage, 'turn_done')
  assert.ok(Number.isFinite(snapshot.latency.first_body_ms))
  assert.ok(snapshot.latency.total_ms >= snapshot.latency.first_body_ms)
  await h.plugin.dispose()
  const lines = await fs.readFile(filePath, 'utf8')
  assert.doesNotMatch(lines, /private-|alma-muse-route|thread01/)
  assert.deepEqual(JSON.parse(lines), snapshot.latency)
})

test('v0.2 side chat uses titles from creation and activation; bot DM discovery does not use the notify override', async t => {
  const h = await launch(t, { model: 'side_chat', configure(h) {
    h.deps.fetchImpl = async (url, options) => {
      assert.match(url, /\/api\/bots$/)
      assert.equal(options.method, 'GET')
      return { ok: true, json: async () => [{ slug: 'muse', dmThreadId: 'muse-dm' }] }
    }
  } })
  h.plugin.server.compat.settleMs = 1
  const routes = []
  h.bridge.resolveSessionForThread = async (id, options) => { routes.push([id, options]); return options?.autoCreate ? id : null }
  h.bridge.on('sent', () => h.bridge.emit('message', { session_id: h.sent.sessionId,
    message: { role: 'assistant', seq: 5, final: true, text: '已发送' } }))
  const send = async threadId => {
    const { systemPrompt } = await h.emit('chat.system.transform', { threadId, providerId: 'muse-ai' })
    await chat(h, systemPrompt)
  }
  await h.emit('thread.created', { thread: { id: 'thread03', title: '新话题' } })
  await send('thread03')
  await h.emit('thread.activated', { threadId: muse.id, title: '新的标题', model: muse.model })
  await send(muse.id)
  await send('muse-dm')
  assert.deepEqual(routes.filter(([, opts]) => opts?.autoCreate), [
    ['thread03', { dmThreadId: 'muse-dm', title: '新话题', autoCreate: true }],
    [muse.id, { dmThreadId: 'muse-dm', title: '新的标题', autoCreate: true }],
  ])
  assert.equal(h.sent.sessionId, null)
})

test('full pipeline: route ticket, activity priority, no duplicate chat push and matching busy queue flushed at completion', async t => {
  const h = await launch(t, { model: 'side_chat' })
  const { bridge, plugin } = h
  const { systemPrompt } = await h.emit('chat.system.transform', { threadId: muse.id, providerId: 'muse-ai', systemPrompt: 'private' })
  h.blocked = true
  bridge.emit('message', { session_id: 'side-a', message: { role: 'assistant', seq: 3, text: '提醒', final: true, push: true } })
  await plugin.proactive.drain()
  assert.equal(plugin.proactive.queuedCount(), 1)
  h.blocked = false
  const sent = once(bridge, 'sent')
  const request = chat(h, systemPrompt)
  await sent
  assert.equal(h.route, muse.id)
  assert.deepEqual(h.sent, { text: '你好', sessionId: 'side-a' })
  assert.equal(h.status.text, 'Muse助手 · 思考中')
  bridge.emit('draft', { session_id: 'side-a', message: { seq: 4, role: 'assistant', text: '正文' } })
  await delay(0)
  assert.equal(h.status.text, 'Muse助手 · 回复中')
  bridge.emit('approvals', { pending: [approval] })
  assert.equal(h.status.text, 'Muse助手 · 1条待审批')
  bridge.emit('approvals', { pending: [] })
  bridge.emit('message', { session_id: 'side-a', message: { seq: 4, role: 'assistant', final: true, text: '正文完' } })
  bridge.emit('idle', { session_id: 'side-a', replied: true })
  assert.match(await request, /\[DONE\]/)
  await plugin.proactive.drain()
  assert.equal(h.status.text, 'Muse助手 · 在线')
  assert.equal(plugin.proactive.queuedCount(), 0)
  assert.deepEqual(h.notices.map(n => n.body.text), ['提醒', '提醒'])
  assert.equal(await h.deps.stateStore.getLastSeenSeq('side-a'), 4)
  await h.message({ action: 'ready' })
  const snapshot = h.snapshots.at(-1)
  assert.equal(snapshot.recent[0].text, '提醒')
  assert.equal(snapshot.mode, 'side_chat')
  assert.equal(snapshot.port, plugin.server.port)
  assert.equal(snapshot.statePath, h.deps.stateStore.path)
})

test('dispose clears active SSE and RPC deadlines, approval expiry, busy retry and loopback handles', async t => {
  const serverCount = () => process.getActiveResourcesInfo().filter(name => name === 'TCPServerWrap').length
  await delay(0)
  const before = serverCount()
  const startTimer = t.mock.method(globalThis, 'setTimeout')
  const stopTimer = t.mock.method(globalThis, 'clearTimeout')
  const startInterval = t.mock.method(globalThis, 'setInterval')
  const stopInterval = t.mock.method(globalThis, 'clearInterval')
  const h = await launch(t)
  h.blocked = true
  h.bridge.emit('approvals', { pending: [{ ...approval, expires_at_ms: Date.now() + 60000 }] })
  await delay(0)
  await h.plugin.proactive.drain()
  assert.equal(h.plugin.proactive.queuedCount(), 1)
  const sent = once(h.bridge, 'sent')
  const response = chat(h, '')
  await sent
  const deadlines = startTimer.mock.calls.filter(call => call.arguments[1] >= 15000)
  const keepalives = startInterval.mock.calls.filter(call => call.arguments[1] === 5000)
  assert.ok(deadlines.length >= 3)
  assert.equal(keepalives.length, 1)
  assert.equal(serverCount(), before + 1)
  await h.plugin.dispose()
  await response
  await delay(10)
  assert.equal(serverCount(), before)
  for (const timer of deadlines) assert.ok(stopTimer.mock.calls.some(call => call.arguments[0] === timer.result))
  for (const interval of keepalives) assert.ok(stopInterval.mock.calls.some(call => call.arguments[0] === interval.result))
  assert.equal(h.plugin.proactive.queuedCount(), 0)
  assert.deepEqual(h.bridge.eventNames(), [])
})

test('real origin tickets gate the outgoing text and both cleaning settings take effect on the next turn', async t => {
  const h = await launch(t)
  const raw = `[Context: <reminder>Authoritative Local DateTime: 2027-01-02 03:29:35 (Saturday, UTC+8). If the user says "today/this year/latest", use this date context and do not invent an old year.</reminder>

EMOTION SYSTEM — You have a layered emotion system that influences your tone, word choice, and reactions.
...
FATIGUE & SLEEP STATE: 😪 TIRED (fatigue: 30/100)

THREAD ID - Your current thread ID is: examplethread000001. Use this when creating thread-specific files (e.g., .alma/todos-examplethread000001.md).]

[Message sent-at: 2027-01-01 19:29:35 Fri (UTC, UTC+00:00) sender local time (= 2027-01-01T19:29:35.558Z); message time is not event/due/completion time.]
你好！`
  let seq = 3
  h.bridge.on('sent', () => {
    h.bridge.emit('message', { message: { seq: ++seq, role: 'assistant', final: true, text: '收到' } })
    h.bridge.emit('idle', { replied: true })
  })
  const ticket = async () => (await h.emit('chat.system.transform', { threadId: muse.id, providerId: 'muse-ai' })).systemPrompt
  const send = async prompt => {
    h.sent = undefined
    assert.match(await chat(h, prompt, raw), /\[DONE\]/)
    return h.sent.text
  }
  const first = await ticket()
  assert.equal(await send(first), '你好！')
  assert.equal(h.route, muse.id)
  assert.equal(await send(first), raw) // already consumed, despite THREAD ID in the text
  assert.equal(h.route, undefined)
  await h.change('keepTimestampHint', true)
  assert.equal(await send(await ticket()), '[时间: 2027-01-02 03:29:35 (Saturday, UTC+8)]\n你好！')
  await h.change('cleanContext', false)
  assert.equal(await send(await ticket()), raw)
  await h.change('cleanContext', true)
  await h.change('keepTimestampHint', false)
  assert.equal(await send(await ticket()), '你好！')
})

test('settings load cleaning overrides at startup; approval and push channels stop and resume', async t => {
  const h = await launch(t, { configure: host => {
    host.settings.cleanContext = false
    host.settings.keepTimestampHint = true
  } })
  const { plugin, bridge } = h
  await h.change('sessionRoutingMode', 'side_chat')
  await h.change('downloadMedia', false)
  await h.change('defaultNotifyThreadId', 'newthread')
  await h.change('enableApprovals', false)
  await h.change('proactivePush', false)
  await h.change('syncExternalUserMessages', false)
  await h.change('downloadExternalUserMedia', true)
  assert.equal(bridge.sessionRoutingMode, 'side_chat')
  assert.equal(plugin.server.compat.downloadMedia, false)
  assert.equal(plugin.server.compat.cleanContext, false)
  assert.equal(plugin.server.compat.keepTimestampHint, true)
  assert.equal(plugin.proactive.downloadMedia, false)
  assert.equal(plugin.proactive.syncExternalUserMessages, false)
  assert.equal(plugin.proactive.downloadExternalUserMedia, true)
  await h.change('syncExternalUserMessages', true)
  await h.change('downloadExternalUserMedia', false)
  assert.equal(plugin.proactive.syncExternalUserMessages, true)
  assert.equal(plugin.proactive.downloadExternalUserMedia, false)
  await h.change('cleanContext', true)
  await h.change('keepTimestampHint', false)
  assert.equal(plugin.server.compat.cleanContext, true)
  assert.equal(plugin.server.compat.keepTimestampHint, false)
  const push = () => bridge.emit('message', { message: { role: 'assistant', seq: 5, text: '通知', final: true } })
  bridge.emit('approvals', { pending: [approval] })
  push(); await plugin.proactive.drain()
  assert.equal(h.notices.length, 0)
  assert.equal(plugin.approvals.pending.length, 0)
  await h.change('proactivePush', true)
  await h.change('enableApprovals', true)
  push(); await plugin.proactive.drain()
  assert.match(h.notices[0].url, /\/threads\/newthread\/notify$/)
  assert.ok(h.calls.includes('approvals'))
  bridge.emit('approvals', { pending: [approval] })
  assert.equal(plugin.approvals.pending.length, 1)
})

test('MCP orchestration panel keeps Bearer token out of snapshots until reveal, supports rotation and hot-reloads settings', async t => {
  const manifest = JSON.parse(await fs.readFile(new URL('../manifest.json', import.meta.url), 'utf8'))
  const props = manifest.contributes.configuration.properties
  assert.equal(props.mcpEnabled.default, true)
  assert.equal(props.mcpBaseUrl.default, 'https://muse.example.com')

  const h = await launch(t, { configure: host => {
    host.deps.dispatchRunner = async args => ({ stdout: JSON.stringify([{ id: 'thread01', args }]), stderr: '', code: 0, signal: null })
  } })
  const { plugin } = h
  const initialToken = await plugin.mcpStore.getBearerToken()
  const panel = mount(h)
  t.after(() => panel.close())
  await h.processing

  // Passive snapshot must never contain raw Bearer token
  assert.equal(JSON.stringify(h.snapshots).includes(initialToken), false)
  assert.equal(h.snapshots.at(-1).mcp.enabled, true)
  assert.equal(h.snapshots.at(-1).mcp.endpoint, 'https://muse.example.com/mcp')
  assert.equal(panel.byId('mcp_token_box').hidden, true)

  // Explicit reveal shows token, second click hides it locally
  panel.byId('mcp_reveal').onclick()
  await h.processing
  assert.equal(panel.byId('mcp_token_value').textContent, initialToken)
  assert.equal(panel.byId('mcp_token_box').hidden, false)
  assert.equal(panel.byId('mcp_reveal').textContent, '隐藏 Token')
  panel.byId('mcp_reveal').onclick()
  assert.equal(panel.byId('mcp_token_value').textContent, '')
  assert.equal(panel.byId('mcp_token_box').hidden, true)

  // Rotate requires explicit two-step confirmation (A-10), then invalidates old token
  panel.byId('mcp_rotate').onclick()
  assert.match(panel.byId('mcp_rotate').textContent, /确认轮换/)
  assert.equal(panel.byId('mcp_rotate_cancel').hidden, false)
  panel.byId('mcp_rotate_cancel').onclick()
  assert.equal(panel.byId('mcp_rotate_cancel').hidden, true)
  assert.equal(await plugin.mcpStore.getBearerToken(), initialToken)

  panel.byId('mcp_rotate').onclick()
  panel.byId('mcp_rotate').onclick()
  await h.processing
  const rotatedToken = panel.byId('mcp_token_value').textContent
  assert.ok(rotatedToken && rotatedToken !== initialToken)

  const port = plugin.server.port
  const oldAuth = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${initialToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  })
  assert.equal(oldAuth.status, 401)

  const newCall = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${rotatedToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'alma_list_threads', arguments: { limit: 5 } } }),
  })
  assert.equal(newCall.status, 200)
  const newBody = await newCall.json()
  assert.equal(newBody.result.structuredContent.count, 1)

  // Hot-reload mcpBaseUrl and mcpEnabled
  await h.change('mcpBaseUrl', 'https://alt.example.com')
  assert.equal(plugin.mcp.endpointUrl(), 'https://alt.example.com/mcp')
  await h.change('mcpEnabled', false)
  const disabled = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${rotatedToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
  })
  assert.equal(disabled.status, 404)
})

test('corrupt mcp-state.json does not block Muse Provider activation when MCP is disabled or enabled (A-07)', async t => {
  const h = await launch(t, { configure: async host => {
    host.settings.mcpEnabled = false
    await fs.writeFile(path.join(host.deps.downloadDir, 'mcp-state.json'), '{corrupt-json', 'utf8')
  } })
  assert.equal(h.plugin.server.http.listening, true)
  assert.equal(h.plugin.mcp.enabled, false)
  // Hot-enabling with corrupt state fails safely without crashing plugin
  await h.change('mcpEnabled', true)
  assert.equal(h.plugin.mcp.enabled, false)
  assert.ok(h.calls.some(msg => /MCP state initialization failed/.test(msg)))

  // Also test corrupt state when mcpEnabled=true at cold startup
  const h2 = await launch(t, { configure: async host => {
    host.settings.mcpEnabled = true
    await fs.writeFile(path.join(host.deps.downloadDir, 'mcp-state.json'), '{corrupt-json', 'utf8')
  } })
  assert.equal(h2.plugin.server.http.listening, true)
  assert.equal(h2.plugin.mcp.enabled, false)
  assert.ok(h2.calls.some(msg => /MCP state initialization failed/.test(msg)))
})
