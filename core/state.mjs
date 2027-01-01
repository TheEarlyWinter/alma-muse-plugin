import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'

const DAY = 24 * 60 * 60 * 1000
const PUSH_TTL = 7 * DAY
const MAX_PUSHES = 1000
const MAX_NOTICES = 200
const MAX_THREADS = 64
const MAX_RECENT = 30

export function isNotifyThreadId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{5,100}$/.test(value)
}

export function resolveSessionKey(sessionId) {
  return sessionId == null || sessionId === '' ? 'main' : sessionId
}

export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url')
}

export function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

export function defaultStatePath(home = os.homedir()) {
  return process.env.ALMA_MUSE_STATE_PATH || path.join(home, '.config', 'alma-muse-plugin', 'state.json')
}

export function defaultState() {
  return {
    version: 1,
    lastSeenSeqBySession: {},
    deliveredPushIds: {},
    notifyIdempotency: {},
    knownMuseThreads: {},
    threadSessionMap: {},
    recentProactive: [],
  }
}

function own(records, key) {
  return Object.hasOwn(records, key) ? records[key] : undefined
}

function timeMs(value) {
  return typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN
}

function fresh(value, now, ttl) {
  const stamp = timeMs(value)
  return stamp <= now && now - stamp < ttl
}

function newest(records, field, limit, valid) {
  return Object.entries(records ?? {})
    .filter(([key, row]) => valid(key, row?.[field]))
    .sort((a, b) => timeMs(b[1][field]) - timeMs(a[1][field]))
    .slice(0, limit)
}

function known(records, limit) {
  return newest(records, 'lastSeenAt', limit, (key, at) => isNotifyThreadId(key) && Number.isFinite(timeMs(at)))
}

export function latestKnownMuseThread(knownMuseThreads) {
  return known(knownMuseThreads, 1)[0]?.[0]
}

// Place the updated record first even when two records have the same timestamp.
function upsert(records, key, row) {
  delete records[key]
  return { [key]: row, ...records }
}

function prune(state, now) {
  state.knownMuseThreads = Object.fromEntries(known(state.knownMuseThreads, MAX_THREADS))
  state.deliveredPushIds = Object.fromEntries(newest(state.deliveredPushIds, 'deliveredAt', MAX_PUSHES,
    (_, at) => fresh(at, now, PUSH_TTL)))
  state.notifyIdempotency = Object.fromEntries(newest(state.notifyIdempotency, 'createdAt', MAX_NOTICES,
    (_, at) => fresh(at, now, DAY)))
  state.recentProactive = Array.isArray(state.recentProactive) ? state.recentProactive.slice(0, MAX_RECENT) : []
  return state
}

export class StateStore {
  #queue = Promise.resolve()
  #state
  #loading

  constructor(statePath = defaultStatePath()) {
    this.path = path.resolve(statePath)
  }

  init() {
    // Concurrent first reads/writes must not load separate snapshots.
    this.#loading ??= this.#load().catch(error => {
      this.#loading = undefined
      throw error
    })
    return this.#loading
  }

  async #load() {
    await fs.mkdir(path.dirname(this.path), { recursive: true, mode: 0o700 })
    try {
      const parsed = JSON.parse(await fs.readFile(this.path, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || (parsed.version ?? 1) !== 1) {
        throw new Error('Invalid or unsupported state format')
      }
      this.#state = prune({ ...defaultState(), ...parsed }, Date.now())
    } catch (error) {
      if (error?.code !== 'ENOENT') throw new Error(`Cannot read Alma Muse state: ${error.message}`, { cause: error })
      this.#state = defaultState()
    }
    return this
  }

  async read(selector = state => state) {
    const queued = this.#queue
    await this.init()
    await queued
    return structuredClone(selector(structuredClone(this.#state)))
  }

  transaction(mutator) {
    const result = this.#queue.then(async () => {
      await this.init()
      const draft = structuredClone(this.#state)
      const value = structuredClone(await mutator(draft))
      const next = prune(structuredClone(draft), Date.now())
      await this.#writeAtomic(next)
      this.#state = next
      return value
    })
    // A failed draft is never published; later requests can still commit.
    this.#queue = result.catch(() => {})
    return result
  }

  async #writeAtomic(state) {
    await fs.mkdir(path.dirname(this.path), { recursive: true, mode: 0o700 })
    const temp = `${this.path}.tmp-${process.pid}-${randomToken(6)}`
    const handle = await fs.open(temp, 'wx', 0o600)
    try {
      try {
        await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await fs.rename(temp, this.path)
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {})
      throw error
    }
    await fs.chmod(this.path, 0o600).catch(() => {})
  }

  async recordMuseThread(threadId) {
    if (!isNotifyThreadId(threadId)) return
    await this.transaction(state => {
      state.knownMuseThreads = upsert(state.knownMuseThreads, threadId, { thread_id: threadId, lastSeenAt: Date.now() })
    })
  }

  getLastSeenSeq(sessionId) {
    return this.read(state => own(state.lastSeenSeqBySession, resolveSessionKey(sessionId)) ?? 0)
  }

  advanceLastSeenSeq(sessionId, seq) {
    const key = resolveSessionKey(sessionId)
    return this.transaction(state => {
      const previous = own(state.lastSeenSeqBySession, key) ?? 0
      if (!Number.isSafeInteger(seq) || seq <= previous) return previous
      state.lastSeenSeqBySession = { ...state.lastSeenSeqBySession, [key]: seq }
      return seq
    })
  }

  hasDeliveredPush(key) {
    return this.read(state => fresh(own(state.deliveredPushIds, key)?.deliveredAt, Date.now(), PUSH_TTL))
  }

  recordDeliveredPush(key, { seq, threadId, deliveredAt = Date.now() } = {}) {
    return this.transaction(state => {
      state.deliveredPushIds = upsert(state.deliveredPushIds, key, { seq, threadId, deliveredAt })
    })
  }

  findNotifyIdempotency(key, threadId) {
    return this.read(state => {
      const row = own(state.notifyIdempotency, key)
      return row && row.thread_id === threadId && fresh(row.createdAt, Date.now(), DAY) ? row : undefined
    })
  }

  recordNotifyIdempotency(key, threadId, messageId) {
    return this.transaction(state => {
      state.notifyIdempotency = upsert(state.notifyIdempotency, key, {
        thread_id: threadId, message_id: messageId, createdAt: Date.now(),
      })
    })
  }

  getMappedSession(threadId) {
    return this.read(state => own(state.threadSessionMap, threadId))
  }

  setMappedSession(threadId, sessionId, title) {
    return this.transaction(state => {
      const row = { sessionId: sessionId || null, updatedAt: Date.now() }
      if (typeof title === 'string') row.title = title
      state.threadSessionMap = { ...state.threadSessionMap, [threadId]: row }
      return row
    })
  }

  appendRecentProactive(entry) {
    // Control panel order: newest first.
    return this.transaction(state => { state.recentProactive.unshift(entry) })
  }
}
