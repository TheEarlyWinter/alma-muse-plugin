import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultLatencyPath, LatencyLogger } from '../core/telemetry.mjs'

async function fixture(t, options = {}) {
  const dir = await fs.mkdtemp(fileURLToPath(new URL('../.muse-latency-', import.meta.url)))
  const file = path.join(dir, 'logs', 'latency.jsonl')
  const logger = new LatencyLogger({ ...options, filePath: file })
  t.after(async () => {
    await logger.drain()
    await fs.rm(dir, { recursive: true, force: true })
  })
  return { logger, file }
}

async function readLines(file) {
  const text = await fs.readFile(file, 'utf8')
  assert.ok(text.endsWith('\n'))
  return text.slice(0, -1).split('\n').map(line => JSON.parse(line))
}

test('default path uses the given home or an explicit override without touching user config', () => {
  const saved = process.env.ALMA_MUSE_LATENCY_PATH
  try {
    delete process.env.ALMA_MUSE_LATENCY_PATH
    const home = path.resolve('fake-home')
    assert.equal(defaultLatencyPath(home), path.join(home, '.config', 'alma-muse-plugin', 'latency.jsonl'))
    const override = path.resolve('fake-log.jsonl')
    process.env.ALMA_MUSE_LATENCY_PATH = override
    assert.equal(defaultLatencyPath(home), override)
    const logger = new LatencyLogger()
    assert.equal(logger.filePath, override)
    assert.equal(logger.enabled, true)
    assert.equal(logger.maxBytes, 2 * 1024 * 1024)
  } finally {
    if (saved === undefined) delete process.env.ALMA_MUSE_LATENCY_PATH
    else process.env.ALMA_MUSE_LATENCY_PATH = saved
  }
})

test('on-disk JSONL allowlists metrics, flags and IDs, never messages, paths or raw errors', async t => {
  const { logger, file } = await fixture(t)
  const safe = {
    stage: 'turn_done', request_id: 'req-1', session_key: 'side:session_2', stream: true,
    queue_wait_ms: 0, upload_ms: 1, send_rpc_ms: 2, first_draft_ms: 3, first_body_ms: 4,
    download_ms: 5, total_ms: 6, status: 'ok', error: false, cancelled: false,
    attachments_in: 1, attachments_out: 2, choice_mapped: true, in_reply_to_matched: false,
  }
  const privateText = '私密消息与回复\nprivate-sentinel'
  const entry = logger.record({
    ...safe, ts: privateText, body: privateText, text: privateText, reply: privateText,
    content: privateText, message: { text: privateText }, path: 'D:\\private-sentinel',
    headers: { authorization: privateText }, token: privateText, toJSON: () => privateText,
  })
  assert.equal(new Date(entry.ts).toISOString(), entry.ts)
  assert.deepEqual(entry, { ts: entry.ts, ...safe })
  const invalid = logger.record({
    stage: privateText, request_id: 'sk-private-sentinel', session_key: '/tmp/private-sentinel',
    status: privateText, error: 'Bearer private-sentinel', total_ms: privateText,
    attachments_out: [privateText], attachments_in: Infinity, stream: privateText,
    cancelled: { toJSON: () => privateText }, first_body_ms: NaN,
  })
  assert.deepEqual(invalid, { ts: invalid.ts, error: true })
  const failure = logger.record({ stage: 'turn_done', status: 'error', error: new Error(privateText) })
  assert.equal(failure.error, true)
  const disguised = logger.record({
    stage: 'access_token', request_id: 'req-secret-private-sentinel', session_key: 'side:hatch_sess-private-sentinel',
  })
  assert.deepEqual(disguised, { ts: disguised.ts })
  await logger.drain()
  assert.deepEqual(await readLines(file), [entry, invalid, failure, disguised])
  assert.doesNotMatch(await fs.readFile(file, 'utf8'), /private-sentinel|私密消息与回复/)
  assert.doesNotMatch(JSON.stringify(logger.stats()), /private-sentinel|私密消息与回复/)
})

test('disabled logging is inert and reenabling preserves earlier accepted writes', async t => {
  const { logger, file } = await fixture(t, { enabled: false })
  assert.equal(logger.record({ stage: 'turn_done' }), null)
  await logger.drain()
  await assert.rejects(fs.stat(file), { code: 'ENOENT' })
  assert.deepEqual(logger.stats(), { count: 0, last: null, avgFirstBodyMs: null, avgTotalMs: null })
  logger.setEnabled(true)
  const first = logger.record({ stage: 'turn_done', total_ms: 20 })
  logger.setEnabled(false)
  assert.equal(logger.record({ stage: 'turn_done', total_ms: 400 }), null)
  logger.setEnabled(true)
  const second = logger.record({ stage: 'turn_done', first_body_ms: 0, total_ms: 40 })
  logger.record({ stage: 'turn_start', first_body_ms: 120, total_ms: 80 })
  await logger.drain()
  assert.deepEqual((await readLines(file)).slice(0, 2), [first, second])
  assert.deepEqual(logger.stats(), { count: 2, last: second, avgFirstBodyMs: 0, avgTotalMs: 30 })
  second.total_ms = 800
  logger.lastSummary().total_ms = 900
  assert.equal(logger.lastSummary().total_ms, 40)
})

test('burst writes are ordered and complete, while summary stats use only the latest 50 records', async t => {
  const { logger, file } = await fixture(t)
  const entries = Array.from({ length: 60 }, (_, i) => logger.record({
    stage: 'turn_done', request_id: `r${i}`, first_body_ms: 2 * i, total_ms: 4 * i,
  }))
  await logger.drain()
  assert.deepEqual(await readLines(file), entries)
  assert.deepEqual(logger.stats(), { count: 50, last: entries.at(-1), avgFirstBodyMs: 69, avgTotalMs: 138 })
  logger.record({ stage: 'turn_start' })
  assert.equal(logger.stats().count, 49)
  assert.deepEqual(logger.lastSummary(), entries.at(-1))
})

test('rotate before exceeding maxBytes, replace the single backup and request owner-only file mode', async t => {
  const { logger, file } = await fixture(t)
  const append = t.mock.method(fs, 'appendFile')
  const make = i => logger.record({ stage: 'turn_done', request_id: `r${i}` })
  const first = make(1)
  await logger.drain()
  logger.maxBytes = 2 * (await fs.stat(file)).size
  const second = make(2)
  await logger.drain()
  assert.deepEqual(await readLines(file), [first, second])
  await assert.rejects(fs.stat(`${file}.1`), { code: 'ENOENT' })
  const third = make(3)
  await logger.drain()
  assert.deepEqual(await readLines(`${file}.1`), [first, second])
  assert.deepEqual(await readLines(file), [third])
  const fourth = make(4)
  const fifth = make(5)
  await logger.drain()
  assert.deepEqual(await readLines(`${file}.1`), [third, fourth])
  assert.deepEqual(await readLines(file), [fifth])
  assert.deepEqual((await fs.readdir(path.dirname(file))).sort(), ['latency.jsonl', 'latency.jsonl.1'])
  assert.equal(append.mock.callCount(), 5)
  for (const call of append.mock.calls) assert.equal(call.arguments[2].mode, 0o600)
  if (process.platform !== 'win32') {
    for (const name of [file, `${file}.1`]) assert.equal((await fs.stat(name)).mode & 0o777, 0o600)
  }
})

test('one failed append does not block later turns', async t => {
  const { logger, file } = await fixture(t)
  t.mock.method(fs, 'appendFile', async () => { throw new Error('simulated disk error') }, { times: 1 })
  logger.record({ stage: 'turn_start' })
  const second = logger.record({ stage: 'turn_done', status: 200, total_ms: 2.7 })
  await logger.drain()
  assert.deepEqual(await readLines(file), [second])
  assert.equal(second.total_ms, 3)
})
