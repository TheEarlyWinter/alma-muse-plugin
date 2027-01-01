import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import {
  StateStore, defaultState, defaultStatePath, isNotifyThreadId, latestKnownMuseThread,
  randomToken, resolveSessionKey, sha256,
} from '../core/state.mjs'

async function fixture(t) {
  const dir = await fs.mkdtemp(fileURLToPath(new URL('../.muse-state-', import.meta.url)))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return new StateStore(path.join(dir, 'private', 'state.json'))
}

test('default path and environment override do not access the real home', async t => {
  const store = await fixture(t)
  const home = path.dirname(store.path)
  const original = process.env.ALMA_MUSE_STATE_PATH
  try {
    delete process.env.ALMA_MUSE_STATE_PATH
    assert.equal(defaultStatePath(home), path.join(home, '.config', 'alma-muse-plugin', 'state.json'))
    process.env.ALMA_MUSE_STATE_PATH = store.path
    assert.equal(defaultStatePath(home), store.path)
    assert.equal(new StateStore().path, store.path)
  } finally {
    if (original === undefined) delete process.env.ALMA_MUSE_STATE_PATH
    else process.env.ALMA_MUSE_STATE_PATH = original
  }
  assert.deepEqual(await store.read(), {
    version: 1, lastSeenSeqBySession: {}, deliveredPushIds: {}, notifyIdempotency: {},
    knownMuseThreads: {}, threadSessionMap: {}, recentProactive: [],
  })
  assert.notEqual(defaultState().threadSessionMap, defaultState().threadSessionMap)
})

test('thread and session keys, token shape and SHA-256', () => {
  for (const id of ['thread_1', 't0-abc', 'a'.repeat(101)]) assert.ok(isNotifyThreadId(id))
  for (const id of [null, 123456, 'short', 'a'.repeat(102), '_thread', '../thread', 'bad id']) {
    assert.equal(isNotifyThreadId(id), false)
  }
  for (const id of [null, undefined, '']) assert.equal(resolveSessionKey(id), 'main')
  assert.equal(resolveSessionKey('side-1'), 'side-1')
  assert.match(randomToken(), /^[a-zA-Z0-9_-]{43}$/)
  assert.equal(randomToken(6).length, 8)
  assert.notEqual(randomToken(), randomToken())
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})

test('concurrent cold start, async transactions and reads serialize; state persists atomically', async t => {
  const store = await fixture(t)
  const writes = Array.from({ length: 16 }, (_, i) => store.transaction(async state => {
    const n = state.lastSeenSeqBySession.main ?? 0
    if (i % 3 === 0) await delay(3)
    state.lastSeenSeqBySession.main = n + 1
    return n
  }))
  const snapshot = store.read(state => state.lastSeenSeqBySession)
  assert.deepEqual(await Promise.all(writes), Array.from({ length: 16 }, (_, i) => i))
  assert.deepEqual(await snapshot, { main: 16 })
  assert.equal(await store.init(), store)
  const disk = JSON.parse(await fs.readFile(store.path, 'utf8'))
  assert.deepEqual(disk, await store.read())
  assert.deepEqual(await new StateStore(store.path).read(), disk)
  assert.deepEqual(await fs.readdir(path.dirname(store.path)), ['state.json'])
  if (process.platform !== 'win32') assert.equal((await fs.stat(store.path)).mode & 0o777, 0o600)
})

test('snapshots are isolated; failed mutator or serialization never publishes or poisons the queue', async t => {
  const store = await fixture(t)
  let leaked
  const result = await store.transaction(state => {
    leaked = state
    state.recentProactive.push({ text: '原文' })
    return state.recentProactive
  })
  result[0].text = 'return'
  leaked.recentProactive.length = 0
  const read = await store.read()
  read.recentProactive[0].text = 'read'
  await store.read(state => { state.recentProactive.length = 0 })
  const before = await fs.readFile(store.path, 'utf8')
  await assert.rejects(store.transaction(state => {
    state.recentProactive.length = 0
    throw new Error('rollback')
  }), /rollback/)
  await assert.rejects(store.transaction(state => { state.recentProactive.push({ n: 1n }) }), TypeError)
  assert.equal(await fs.readFile(store.path, 'utf8'), before)
  assert.deepEqual(await fs.readdir(path.dirname(store.path)), ['state.json'])
  assert.deepEqual((await store.read()).recentProactive, [{ text: '原文' }])
  await store.advanceLastSeenSeq(null, 7)
  assert.equal(await store.getLastSeenSeq(''), 7)
})

test('unreadable state is not overwritten; partial version 1 state gets missing defaults', async t => {
  const store = await fixture(t)
  await fs.mkdir(path.dirname(store.path))
  await fs.writeFile(store.path, '{broken')
  await assert.rejects(store.advanceLastSeenSeq(null, 1), /Cannot read Alma Muse state/)
  assert.equal(await fs.readFile(store.path, 'utf8'), '{broken')
  await fs.writeFile(store.path, JSON.stringify({ version: 1, lastSeenSeqBySession: { main: 12 } }))
  assert.deepEqual(await store.read(), { ...defaultState(), lastSeenSeqBySession: { main: 12 } })
})

test('invalid recentProactive in persisted state is reset without losing cursors', async t => {
  const store = await fixture(t)
  await fs.mkdir(path.dirname(store.path))
  await fs.writeFile(store.path, JSON.stringify({ recentProactive: {}, lastSeenSeqBySession: { main: 8 } }))
  assert.deepEqual((await store.read()).recentProactive, [])
  assert.equal(await store.getLastSeenSeq(null), 8)
  await store.appendRecentProactive({ seq: 9 })
  assert.equal((await store.read()).recentProactive[0].seq, 9)
})

test('sequence advances monotonically per session, including object-like keys', async t => {
  const store = await fixture(t)
  assert.equal(await store.getLastSeenSeq(null), 0)
  await Promise.all([4, 1, 19, 5, -1, 1.5, NaN, Infinity].map(seq => store.advanceLastSeenSeq(null, seq)))
  await store.advanceLastSeenSeq('side-a', 3)
  await store.advanceLastSeenSeq('__proto__', 9)
  assert.equal(await store.getLastSeenSeq(undefined), 19)
  assert.equal(await store.getLastSeenSeq(''), 19)
  assert.equal(await store.getLastSeenSeq('side-a'), 3)
  assert.equal(await store.getLastSeenSeq('__proto__'), 9)
  assert.equal(await store.getLastSeenSeq('constructor'), 0)
  assert.equal(await new StateStore(store.path).getLastSeenSeq('main'), 19)
})

test('known Muse threads: validation, latest valid timestamp, newest 64 and refresh', async t => {
  const store = await fixture(t)
  assert.equal(latestKnownMuseThread({}), undefined)
  assert.equal(latestKnownMuseThread({
    'no': { lastSeenAt: 9999999 }, validA: { lastSeenAt: 12 },
    validB: { lastSeenAt: new Date(20).toISOString() }, invalid: { lastSeenAt: 'bad' },
  }), 'validB')
  await store.recordMuseThread('../x')
  assert.deepEqual((await store.read()).knownMuseThreads, {})
  await store.transaction(state => {
    for (let i = 0; i < 64; i++) state.knownMuseThreads[`thread${i}`] = { lastSeenAt: 100 + i }
  })
  await store.recordMuseThread('thread64')
  await store.recordMuseThread('thread1')
  const { knownMuseThreads } = await store.read()
  assert.equal(Object.keys(knownMuseThreads).length, 64)
  assert.equal(knownMuseThreads.thread0, undefined)
  assert.equal(knownMuseThreads.thread1.thread_id, 'thread1')
  assert.equal(latestKnownMuseThread(knownMuseThreads), 'thread1')
})

test('notify idempotency: thread matching, 24h expiry, 200 cap and persistence', async t => {
  const store = await fixture(t)
  const now = Date.now()
  await store.transaction(state => {
    for (let i = 0; i < 200; i++) {
      state.notifyIdempotency[`n${i}`] = { createdAt: now - 500 + i, thread_id: 'thread1', message_id: `m${i}` }
    }
    state.notifyIdempotency.expired = { thread_id: 'thread1', createdAt: now - 86400000 }
    state.notifyIdempotency.future = { thread_id: 'thread1', createdAt: now + 86400000 }
  })
  await store.recordNotifyIdempotency('key', 'thread1', 'm-new')
  const rows = (await store.read()).notifyIdempotency
  assert.equal(Object.keys(rows).length, 200)
  for (const id of ['expired', 'future', 'n0', 'constructor']) {
    assert.equal(await store.findNotifyIdempotency(id, 'thread1'), undefined)
  }
  assert.equal(await store.findNotifyIdempotency('key', 'thread2'), undefined)
  const saved = await new StateStore(store.path).findNotifyIdempotency('key', 'thread1')
  assert.equal(saved.message_id, 'm-new')
  assert.equal(saved.thread_id, 'thread1')
})

test('push dedupe retains at most 1000 deliveries for seven days', async t => {
  const store = await fixture(t)
  const now = Date.now()
  await store.transaction(state => {
    for (let i = 0; i < 1000; i++) state.deliveredPushIds[`p${i}`] = { deliveredAt: now - 2000 + i }
    state.deliveredPushIds.old = { deliveredAt: now - 7 * 86400000 }
    state.deliveredPushIds.bad = { deliveredAt: 'bad' }
  })
  await store.recordDeliveredPush('p-new', { seq: 5, threadId: 'thread1' })
  const { deliveredPushIds } = await store.read()
  assert.equal(Object.keys(deliveredPushIds).length, 1000)
  assert.equal(deliveredPushIds['p-new'].seq, 5)
  assert.equal(deliveredPushIds['p-new'].threadId, 'thread1')
  assert.equal(await new StateStore(store.path).hasDeliveredPush('p-new'), true)
  for (const key of ['old', 'bad', 'p0', '__proto__']) assert.equal(await store.hasDeliveredPush(key), false)
  await store.recordDeliveredPush('p-new', { seq: 6, threadId: 'thread2' })
  assert.equal((await store.read()).deliveredPushIds['p-new'].seq, 6)
})

test('Side Chat records and the newest 30 proactive summaries survive reload', async t => {
  const store = await fixture(t)
  assert.equal(await store.getMappedSession('thread1'), undefined)
  await store.setMappedSession('thread1', 'side-1', '标题')
  await store.setMappedSession('thread2', null)
  const row = await store.getMappedSession('thread1')
  assert.equal(typeof row.updatedAt, 'number')
  assert.deepEqual(row, { sessionId: 'side-1', title: '标题', updatedAt: row.updatedAt })
  assert.equal((await store.getMappedSession('thread2')).sessionId, null)
  await Promise.all(Array.from({ length: 32 }, (_, seq) => store.appendRecentProactive({ seq })))
  const reloaded = new StateStore(store.path)
  assert.deepEqual(await reloaded.getMappedSession('thread1'), row)
  assert.deepEqual((await reloaded.read()).recentProactive.map(row => row.seq), Array.from({ length: 30 }, (_, i) => 31 - i))
})
