import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { notifyThread, discoverMuseBot } from '../core/alma-cli.mjs'
import { ProactiveSync } from '../core/proactive.mjs'
import { ApprovalsManager } from '../core/approvals.mjs'
import { StateStore } from '../core/state.mjs'

const local = 'http://127.0.0.1:23001'
const busy = () => Object.assign(new Error('Busy'), { status: 409 })
const row = (id, extra = {}) => ({ id, title: '发送邮件', action: '发送摘要', summary: '项目周报', revision: 0,
  options: [{ kind: 'allow_once' }, { kind: 'allow_always', scope: 'host' }, { kind: 'deny', scope: null }], ...extra })

async function setup(t, extra = {}) {
  const dir = await fs.mkdtemp(fileURLToPath(new URL('../.muse-push-', import.meta.url)))
  const stateStore = await new StateStore(path.join(dir, 'state.json')).init()
  const bridge = new EventEmitter()
  const notices = [], warnings = [], media = []
  const sync = new ProactiveSync({ bridge, stateStore, downloadDir: dir, defaultNotifyThreadId: 'target01',
    discover: async () => null, notify: async options => { notices.push(options) },
    runner: async argv => media.push(argv), logger: { warn: text => warnings.push(text) }, ...extra })
  const push = (seq, fields = {}, session_id = null) => bridge.emit('message', { session_id,
    message: { seq, role: 'assistant', final: true, push: true, text: `消息${seq}`, ...fields } })
  t.after(async () => {
    await sync.dispose()
    assert.equal(bridge.listenerCount('message'), 0)
    assert.equal(bridge.listenerCount('opened'), 0)
    await fs.rm(dir, { recursive: true, force: true })
  })
  return { sync, bridge, push, stateStore, notices, media, warnings, dir }
}

test('loopback-only notify, request body, redirect blocking, 409 propagation and cached bot priority', async () => {
  let now = 5
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url, options })
    if (options.method === 'POST') return { ok: false, status: 409 }
    return { ok: true, json: async () => ({ bots: [
      { slug: 'muse', id: 'secondary' }, { slug: 'different', id: 'primary', name: 'Muse', model: 'plugin:alma-muse-plugin:muse-ai:muse', dmThreadId: 'thread01' },
    ] }) }
  }
  for (const almaApiBase of ['https://example.test', 'http://localhost.example.test', 'http://127.0.0.1@outside.test', 'file:///etc', 'http://127.0.0.1:8080/x']) {
    await assert.rejects(async () => notifyThread({ threadId: 'thread01', text: 'hi', fetchImpl, almaApiBase }), /loopback/)
    await assert.rejects(discoverMuseBot({ fetchImpl, almaApiBase }), /loopback/)
  }
  assert.equal(calls.length, 0)
  await assert.rejects(notifyThread({ threadId: 'thread01', text: '你好', fetchImpl, almaApiBase: local }), { status: 409 })
  assert.equal(calls[0].url, `${local}/api/threads/thread01/notify`)
  assert.equal(calls[0].options.redirect, 'error')
  assert.deepEqual(JSON.parse(calls[0].options.body), { text: '你好', noContext: false, alert: 'unread' })
  const lookup = () => discoverMuseBot({ fetchImpl, almaApiBase: local, now: () => now })
  assert.deepEqual(await lookup(), { id: 'primary', name: 'Muse', slug: 'different', dmThreadId: 'thread01' })
  await lookup()
  assert.equal(calls.length, 2)
  now += 60000
  await lookup()
  assert.equal(calls.length, 3)
  assert.equal(calls[2].url, `${local}/api/bots`)
  const slug = await discoverMuseBot({ almaApiBase: 'http://[::1]:1234', fetchImpl: async () => ({ ok: true, json: async () => [{ slug: 'muse', id: 'slug-only' }] }) })
  assert.equal(slug.id, 'slug-only')
})

test('push + external assistant final use per-session persistent dedupe; consumed, stale, nonfinal and user skipped', async t => {
  const { push, notices, sync, stateStore } = await setup(t)
  await stateStore.advanceLastSeenSeq(null, 3)
  push(3)
  push(4, { role: 'user' })
  push(5, { final: false })
  sync.markConsumed('', 6)
  push(6, { push: false })
  push(7); push(7)
  push(8, { push: false })
  push(7, {}, 'side')
  await sync.drain()
  assert.deepEqual(notices.map(n => n.text), ['消息7', '消息8', '消息7'])
  assert.ok(notices.every(n => n.threadId === 'target01' && n.alert === 'unread' && !n.noContext))
  const disk = await new StateStore(stateStore.path).read()
  assert.deepEqual(disk.lastSeenSeqBySession, { main: 8, side: 7 })
  assert.equal(Object.keys(disk.deliveredPushIds).length, 3)
  assert.equal(disk.recentProactive.length, 3)
  await stateStore.transaction(s => { s.lastSeenSeqBySession = {} })
  push(7)
  await sync.drain()
  assert.equal(notices.length, 3, 'second layer still dedupes after lost cursor')
})

test('opened 冷启动只推进游标，不把历史倒灌进 Alma', async t => {
  const { sync, bridge, stateStore, notices } = await setup(t)
  bridge.emit('opened', { session_id: 'fresh', messages: [
    { seq: 2, role: 'assistant', final: true, text: '旧消息' },
    { seq: 5, role: 'user', final: true, text: '用户消息' },
    { seq: 7, role: 'assistant', final: false, text: '未完成' },
  ] })
  await sync.drain()
  assert.equal(notices.length, 0)
  assert.equal(await stateStore.getLastSeenSeq('fresh'), 7)
})

test('opened 按 seq 补齐 assistant push，重启和更新 user 都不误吞', async t => {
  const { sync, bridge, stateStore, notices, dir } = await setup(t)
  await stateStore.advanceLastSeenSeq(null, 10)
  const messages = [
    { seq: 15, role: 'assistant', final: true, text: '消息15', card: {
      title: '需要确认', status: '待处理', subtitle: '风险较低', url: 'https://muse.ai/work/15',
    }, choices: [{ options: ['允许', '拒绝'] }] },
    { seq: 9, role: 'assistant', final: true, text: '消息9' },
    { seq: 11, role: 'user', final: true, text: '用户11' },
    { seq: 12, role: 'assistant', final: true, text: '消息12' },
  ]
  bridge.emit('opened', { session_id: null, messages })
  await sync.drain()
  assert.equal(notices.length, 2)
  assert.equal(notices[0].text, '消息12')
  assert.match(notices[1].text, /消息15/)
  assert.match(notices[1].text, /\[打开链接\]\(https:\/\/muse\.ai\/work\/15\)/)
  assert.match(notices[1].text, /1\. 允许\n2\. 拒绝/)
  assert.equal(await stateStore.getLastSeenSeq(null), 15)

  await stateStore.advanceLastSeenSeq('side', 10)
  bridge.emit('opened', { session_id: 'side', messages: [
    { seq: 9, role: 'assistant', final: true, text: '旧 push' },
    { seq: 11, role: 'user', final: true, text: '更新 user' },
  ] })
  await sync.drain()
  assert.equal(await stateStore.getLastSeenSeq('side'), 10)

  await sync.dispose()
  const restarted = new ProactiveSync({ bridge, stateStore, downloadDir: dir, defaultNotifyThreadId: 'target01',
    discover: async () => null, notify: async options => notices.push(options), runner: async () => {}, logger: { warn() {} } })
  bridge.emit('opened', { session_id: null, messages })
  await restarted.drain()
  assert.equal(notices.length, 2)
  await restarted.dispose()
})

test('opened 补齐遇到 409 会入队，并由 onThreadIdle 按序重试', async t => {
  let blocked = true
  const attempts = []
  const { sync, bridge, stateStore, notices } = await setup(t, {
    notify: async options => {
      attempts.push(options.text)
      if (blocked) throw busy()
      notices.push(options)
    },
  })
  await stateStore.advanceLastSeenSeq(null, 10)
  bridge.emit('opened', { session_id: null, messages: [
    { seq: 12, role: 'assistant', final: true, text: '消息12' },
    { seq: 15, role: 'assistant', final: true, text: '消息15' },
  ] })
  await sync.drain()
  assert.equal(sync.queuedCount(), 2)
  assert.deepEqual(attempts, ['消息12', '消息15'])
  assert.equal(await stateStore.getLastSeenSeq(null), 10)

  blocked = false
  await sync.onThreadIdle('target01')
  assert.equal(sync.queuedCount(), 0)
  assert.deepEqual(attempts, ['消息12', '消息15', '消息12', '消息15'])
  assert.deepEqual(notices.map(notice => notice.text), ['消息12', '消息15'])
  assert.equal(await stateStore.getLastSeenSeq(null), 15)
})

test('实时主动推送统一渲染 card、链接和编号选项', async t => {
  const { sync, push, notices } = await setup(t, { museWebUrl: 'https://muse.ai' })
  push(21, { text: '实时审批', card: { title: '审批卡片', url: 'https://muse.ai/card/21' },
    choices: [{ options: ['同意', '拒绝'] }] })
  await sync.drain()
  assert.equal(notices.length, 1)
  assert.match(notices[0].text, /实时审批/)
  assert.match(notices[0].text, /\[打开链接\]\(https:\/\/muse\.ai\/card\/21\)/)
  assert.match(notices[0].text, /1\. 同意\n2\. 拒绝/)
})

for (const [mode, alerts] of [
  ['off',    ['unread', 'unread', 'unread', 'unread', 'unread']],
  ['urgent', ['unread', 'notify', 'notify', 'notify', 'unread']],
  ['all',    ['notify', 'notify', 'notify', 'notify', 'notify']],
]) {
  test(`通知模式 ${mode}：普通汇报、标记、关键词、默认审批和非审批提醒`, async t => {
    const events = []
    const { sync, push, notices, stateStore } = await setup(t, {
      systemNotifyMode: mode, onUrgentNotify: event => events.push(event),
    })
    const texts = ['本周汇报已整理', '[URGENT] 查看进度', '紧急：请立即处理', '请确认操作', '例行提醒']
    const reasons = ['normal', 'marker', 'keyword', 'approval', 'normal']
    push(1, { text: texts[0] })
    push(2, { text: texts[1] })
    push(3, { text: texts[2] })
    await sync.remind(texts[3], () => true)
    await sync.remind(texts[4], () => true, { isApproval: false })
    assert.deepEqual(notices.map(n => n.alert), alerts)
    assert.deepEqual(notices.map(n => n.noContext), [false, false, false, true, true])
    assert.deepEqual(events, texts.map((text, i) => ({ text, reason: reasons[i], threadId: 'target01' }))
      .filter((_, i) => alerts[i] === 'notify'))
    const { recentProactive } = await stateStore.read()
    assert.deepEqual(recentProactive.map(m => [m.seq, m.alert]), [[3, alerts[2]], [2, alerts[1]], [1, alerts[0]]])
  })
}

test('非法模式回落 urgent，热切换在下一次投递生效', async t => {
  const { sync, push, notices } = await setup(t, { systemNotifyMode: 'invalid' })
  assert.equal(sync.systemNotifyMode, 'urgent')
  sync.setSystemNotifyMode('off')
  await sync.remind('请确认')
  sync.setSystemNotifyMode('all')
  push(1); await sync.drain()
  sync.setSystemNotifyMode('urgent')
  push(2); await sync.drain()
  sync.setSystemNotifyMode('bad')
  assert.equal(sync.systemNotifyMode, 'urgent')
  await sync.remind('请确认')
  assert.deepEqual(notices.map(n => n.alert), ['unread', 'notify', 'unread', 'notify'])
})

test('实时与离线选项只回传未选组，保留顺序、会话、消息 ID 和观察时间', async t => {
  const observed = []
  const { sync, push, bridge, stateStore } = await setup(t, {
    now: () => 123, onChoicesObserved: (session, info) => observed.push([session, info]),
  })
  const selected = { options: ['已选'], selected: '已选' }
  push(1, { id: 'live', choices: [{ options: ['甲', '乙'] }, selected, { options: [] }, { options: ['丙'] }] }, 'side')
  push(2, { choices: [selected, { options: [] }] }, 'side')
  await sync.drain()
  await stateStore.advanceLastSeenSeq(null, 5)
  const messages = [7, 5, 6].map(seq => ({ seq, role: 'assistant', final: true, choices: [{ options: [`选项${seq}`] }] }))
  bridge.emit('opened', { session_id: '', messages })
  bridge.emit('opened', { session_id: '', messages })
  await sync.drain()
  assert.deepEqual(observed, [
    ['side', { options: ['甲', '乙', '丙'], messageId: 'live', at: 123 }],
    [null, { options: ['选项6'], messageId: null, at: 123 }],
    [null, { options: ['选项7'], messageId: null, at: 123 }],
  ])
})

test('409 重试按新模式投递，宿主与选项回调只在成功后各触发一次', async t => {
  const attempts = [], events = [], observed = []
  const { sync, push, stateStore } = await setup(t, {
    notify: async n => { attempts.push(n.alert); if (attempts.length === 1) throw busy() },
    onUrgentNotify: e => events.push(e.reason), onChoicesObserved: (_, info) => observed.push(info.options),
  })
  push(1, { choices: [{ options: ['红', '蓝'] }] })
  await sync.drain()
  assert.deepEqual(events, [])
  assert.deepEqual(observed, [])
  sync.setSystemNotifyMode('all')
  await sync.onThreadIdle('target01')
  assert.deepEqual(attempts, ['unread', 'notify'])
  assert.deepEqual(events, ['normal'])
  assert.deepEqual(observed, [['红', '蓝']])
  assert.equal((await stateStore.read()).recentProactive[0].alert, 'notify')
})

test('target resolution order, missing target summary and live enable/disable', async t => {
  let bot = { dmThreadId: 'bot-dm1' }
  const { sync, stateStore, push, notices, warnings } = await setup(t, { discover: async () => bot })
  push(1); await sync.drain()
  sync.setDefaultThreadId('')
  push(2); await sync.drain()
  bot = null
  push(3); await sync.drain()
  assert.ok(warnings.length)
  assert.equal((await stateStore.read()).recentProactive[0].status, 'no_target')
  await stateStore.recordMuseThread('latest01')
  push(4); await sync.drain()
  sync.setEnabled(false); push(5); await sync.drain()
  sync.setEnabled(true); sync.setDefaultThreadId('changed1'); push(6); await sync.drain()
  assert.deepEqual(notices.map(n => n.threadId), ['target01', 'bot-dm1', 'latest01', 'changed1'])
})

test('busy delivery retries once on matching thread idle, not after unrelated idle or duplicate event', async t => {
  const attempts = []
  let blocked = true
  const { sync, stateStore, push } = await setup(t, { notify: async n => { attempts.push(n.text); if (blocked) throw busy() } })
  push(1); await sync.drain(); push(1); await sync.drain()
  assert.equal(sync.queuedCount(), 1)
  assert.equal(await stateStore.getLastSeenSeq(null), 0)
  blocked = false
  await sync.onThreadIdle('other001')
  assert.equal(sync.queuedCount(), 1)
  await Promise.all([sync.onThreadIdle('target01'), sync.onThreadIdle('target01')])
  assert.equal(sync.queuedCount(), 0)
  assert.equal(await stateStore.getLastSeenSeq(null), 1)
  assert.deepEqual(attempts, ['消息1', '消息1'])
})

test('busy queue caps at 32 and expires at 30 minutes without dispatching again', async t => {
  let count = 0, now = 100
  const { sync, push, stateStore } = await setup(t, { notify: async () => { count++; throw busy() }, now: () => now })
  for (let i = 1; i <= 34; i++) push(i)
  await sync.drain()
  assert.equal(sync.queuedCount(), 32)
  assert.equal((await stateStore.read()).recentProactive[0].status, 'overflow')
  now += 1800000
  await sync.onThreadIdle('target01')
  assert.equal(sync.queuedCount(), 0)
  assert.equal(count, 34)
  assert.equal((await stateStore.read()).recentProactive[0].status, 'expired')
})

test('timer retries after disabling and re-enabling; proactive attachments use saved file and respect hot switch', async t => {
  let blocked = true
  const { sync, media, push, bridge, dir } = await setup(t, { notify: async () => { if (blocked) throw busy() }, retryMs: 20 })
  const downloads = []
  bridge.download = async args => { downloads.push(args); return { rows: [{ file: path.join(dir, 'audio.ogg') }] } }
  const files = [{ kind: 'audio', path: 'sandbox://a.ogg', byte_len: 5 }]
  push(1); await sync.drain()
  sync.setEnabled(false); sync.setEnabled(true)
  push(2, { files }); await sync.drain()
  blocked = false
  await delay(65); await sync.drain()
  assert.deepEqual(downloads, [{ path: files[0].path, byteLen: 5, dir }])
  assert.deepEqual(media, [['send', 'audio', '--thread', 'target01', path.join(dir, 'audio.ogg')]])
  sync.setDownloadMedia(false)
  push(3, { files }); await sync.drain()
  assert.equal(downloads.length, 1)
})

test('approvals expire on read; observers, reminder dedupe, decision options/scope/revision and enable switch', async t => {
  const { bridge, sync, notices } = await setup(t)
  let now = 1000
  const flags = []
  const approvals = new ApprovalsManager({ bridge, now: () => now, remind: (text, valid, options) => {
    flags.push(options)
    return sync.remind(text, valid, options)
  } })
  t.after(() => approvals.dispose())
  const updates = [], decisions = []
  const observer = approvals.observe(list => updates.push(list.length))
  bridge.approvalDecide = async choice => { decisions.push(choice); return { ok: true } }
  const pending = [row('expired', { expires_at_ms: 900 }), row('a', { expires_at_ms: 1500 }), row('b'), row('c')]
  bridge.emit('approvals', { pending }); bridge.emit('approvals', { pending })
  await delay(0); await sync.drain()
  assert.equal(notices.length, 3)
  assert.deepEqual(flags, [{ isApproval: true }, { isApproval: true }, { isApproval: true }])
  assert.ok(notices.every(n => n.alert === 'notify' && n.noContext && n.text.includes('控制面板') && n.text.includes('发送邮件')))
  assert.deepEqual(approvals.pending.map(a => a.id), ['a', 'b', 'c'])
  now = 1500
  assert.equal(approvals.pending.length, 2)
  await assert.rejects(approvals.decide({ id: 'a', decision: 'deny', revision: 0 }), /过期/)
  await assert.rejects(approvals.decide({ id: 'b', decision: 'allow_always', scope: 'wrong', revision: 0 }), /范围/)
  await assert.rejects(approvals.decide({ id: 'b', decision: 'allow_once', revision: 1 }), { status: 409 })
  assert.equal(decisions.length, 0)
  await approvals.decide({ id: 'b', decision: 'allow_always', scope: 'host', revision: 0 })
  await approvals.decide({ id: 'c', decision: 'deny', revision: 0 })
  assert.deepEqual(decisions.map(d => d.decision), ['allow_always', 'deny'])
  assert.equal(updates.at(-1), 0)
  observer.dispose()
  approvals.setEnabled(false)
  bridge.emit('approvals', { pending })
  assert.equal(approvals.pending.length, 0)
})

test('409 refresh replaces the stale row, prevents in-flight re-click and never silently approves a new revision', async t => {
  const bridge = new EventEmitter()
  const approvals = new ApprovalsManager({ bridge })
  t.after(() => approvals.dispose())
  let refreshes = 0, decisions = 0
  bridge.approvals = async () => ({ pending: [row('x', { revision: ++refreshes })] })
  bridge.approvalDecide = async () => { decisions++; await delay(5); throw busy() }
  await approvals.refresh()
  const choice = { id: 'x', decision: 'allow_once', revision: 1 }
  const first = assert.rejects(approvals.decide(choice), /已变化/)
  await assert.rejects(approvals.decide(choice), /正在处理/)
  await first
  assert.equal(refreshes, 2)
  assert.equal(approvals.pending[0].revision, 2)
  assert.equal(decisions, 1)
})

test('timed approval expiry removes the item and cancels a stale busy reminder', async t => {
  let count = 0
  const { sync, bridge } = await setup(t, { notify: async () => { count++; throw busy() } })
  const approvals = new ApprovalsManager({ bridge, remind: (text, valid) => sync.remind(text, valid) })
  const lengths = []
  approvals.observe(rows => lengths.push(rows.length))
  bridge.emit('approvals', { pending: [row('timed', { expires_at_ms: Date.now() + 80 })] })
  await delay(0); await sync.drain()
  assert.equal(sync.queuedCount(), 1)
  await delay(110)
  assert.deepEqual(lengths, [1, 0])
  await sync.onThreadIdle('target01')
  assert.equal(count, 1)
  assert.equal(sync.queuedCount(), 0)
  approvals.dispose()
  assert.equal(bridge.listenerCount('approvals'), 0)
})

test('0.3.44 side-chat approvals prefer the mapped thread and keep default routing for main', async t => {
  const { bridge, sync, stateStore, notices } = await setup(t)
  await stateStore.setMappedSession('thread01', 'side')
  const approvals = new ApprovalsManager({ bridge, remind: (...args) => sync.remind(...args) })
  t.after(() => approvals.dispose())
  bridge.emit('approvals', { pending: [row('a', { session_id: 'side' }), row('b')] })
  await delay(0)
  await sync.drain()
  assert.deepEqual(notices.map(n => n.threadId), ['thread01', 'target01'])
  assert.ok(notices.every(n => n.noContext))
})
