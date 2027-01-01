import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

const DAY = 24 * 60 * 60 * 1000
const CLOSED_TASK_TTL = 7 * DAY
const MAX_CLOSED_TASKS = 200
const MAX_ACTIVE_TASKS = 100
const TOKEN_PREFIX = 'muse_mcp_'
const ACTIVE_STATUSES = new Set(['reserved', 'watching'])

function taskTarget(task) {
  if (!task || typeof task !== 'object') return null
  return task.kind === 'herdr' ? (task.pane || null) : task.kind === 'thread' ? (task.thread_id || null) : null
}

function supersedeSameTarget(watchedTasks, kind, target, exceptTaskId, nowIso) {
  if (!kind || !target) return
  for (const [id, item] of Object.entries(watchedTasks)) {
    if (id === exceptTaskId || item.kind !== kind) continue
    if (taskTarget(item) !== target) continue
    if (ACTIVE_STATUSES.has(item.status)) {
      item.status = 'superseded'
      item.updated_at = nowIso
    }
    if (item.wake_status === 'pending') {
      item.wake_status = 'superseded'
      item.updated_at = nowIso
    }
  }
}

export function defaultMcpStatePath(home = os.homedir()) {
  return process.env.ALMA_MUSE_MCP_STATE_PATH || path.join(home, '.config', 'alma-muse-plugin', 'mcp-state.json')
}

export function generateBearerToken() {
  return `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
}

export function hashBearerToken(token) {
  return createHash('sha256').update(String(token), 'utf8').digest('hex')
}

export function maskBearerToken(token) {
  if (typeof token !== 'string' || !token) return null
  if (token.startsWith(TOKEN_PREFIX) && token.length >= TOKEN_PREFIX.length + 8) {
    const body = token.slice(TOKEN_PREFIX.length)
    return `${TOKEN_PREFIX}${body.slice(0, 4)}••••${body.slice(-4)}`
  }
  if (token.length <= 8) return '••••••••'
  return `${token.slice(0, 4)}••••${token.slice(-4)}`
}

export function verifyTokenHash(candidate, expectedHexHash) {
  if (typeof candidate !== 'string' || !candidate || candidate.length > 256) return false
  if (typeof expectedHexHash !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedHexHash)) return false
  const candidateDigest = createHash('sha256').update(candidate, 'utf8').digest()
  const expectedDigest = Buffer.from(expectedHexHash, 'hex')
  return candidateDigest.length === expectedDigest.length && timingSafeEqual(candidateDigest, expectedDigest)
}

function defaultMcpState(now = Date.now()) {
  const token = generateBearerToken()
  return {
    version: 1,
    bearerToken: token,
    bearerTokenHash: hashBearerToken(token),
    tokenCreatedAt: new Date(now).toISOString(),
    watchedTasks: {},
  }
}

function own(records, key) {
  return records && typeof records === 'object' && Object.hasOwn(records, key) ? records[key] : undefined
}

function timeMs(value) {
  return typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN
}

function taskTimestamp(task) {
  const stamp = timeMs(task?.updated_at ?? task?.created_at)
  return Number.isFinite(stamp) ? stamp : 0
}

function pruneTasks(records, now) {
  const entries = Object.entries(records && typeof records === 'object' && !Array.isArray(records) ? records : {})
    .filter(([id, task]) => typeof id === 'string' && id && task && typeof task === 'object' && !Array.isArray(task))
  const active = []
  const closed = []
  for (const entry of entries) {
    const [, task] = entry
    if (ACTIVE_STATUSES.has(task.status) || task.wake_status === 'pending') {
      active.push(entry)
    } else {
      const stamp = taskTimestamp(task)
      if (stamp <= now && now - stamp < CLOSED_TASK_TTL) closed.push(entry)
    }
  }
  active.sort((a, b) => taskTimestamp(b[1]) - taskTimestamp(a[1]))
  closed.sort((a, b) => taskTimestamp(b[1]) - taskTimestamp(a[1]))
  // Never silently evict active watched tasks; only bound terminal history.
  return Object.fromEntries([...active, ...closed.slice(0, MAX_CLOSED_TASKS)])
}

function normalizeState(raw, now) {
  const validToken = typeof raw?.bearerToken === 'string' && raw.bearerToken.trim().length >= 16
  let bearerToken = validToken ? raw.bearerToken.trim() : null
  let bearerTokenHash = typeof raw?.bearerTokenHash === 'string' && /^[0-9a-f]{64}$/i.test(raw.bearerTokenHash)
    ? raw.bearerTokenHash.toLowerCase()
    : null
  let tokenCreatedAt = typeof raw?.tokenCreatedAt === 'string' && Number.isFinite(Date.parse(raw.tokenCreatedAt))
    ? raw.tokenCreatedAt
    : new Date(now).toISOString()
  let mutated = false

  if (bearerToken) {
    const expectedHash = hashBearerToken(bearerToken)
    if (bearerTokenHash !== expectedHash) {
      bearerTokenHash = expectedHash
      mutated = true
    }
  } else if (!bearerTokenHash) {
    bearerToken = generateBearerToken()
    bearerTokenHash = hashBearerToken(bearerToken)
    tokenCreatedAt = new Date(now).toISOString()
    mutated = true
  }

  return {
    mutated,
    state: {
      version: 1,
      bearerToken,
      bearerTokenHash,
      tokenCreatedAt,
      watchedTasks: pruneTasks(raw?.watchedTasks, now),
    },
  }
}

export class McpStateStore {
  #queue = Promise.resolve()
  #state
  #loading
  #now

  constructor(statePath = defaultMcpStatePath(), { now = Date.now } = {}) {
    this.path = path.resolve(statePath)
    this.#now = now
  }

  init() {
    this.#loading ??= this.#load().catch(error => {
      this.#loading = undefined
      throw error
    })
    return this.#loading
  }

  async #load() {
    await fs.mkdir(path.dirname(this.path), { recursive: true, mode: 0o700 })
    const now = this.#now()
    try {
      const parsed = JSON.parse(await fs.readFile(this.path, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || (parsed.version ?? 1) !== 1) {
        throw new Error('Invalid or unsupported MCP state format')
      }
      const { state, mutated } = normalizeState(parsed, now)
      this.#state = state
      if (mutated) await this.#writeAtomic(this.#state)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw new Error(`Cannot read Alma Muse MCP state: ${error.message}`, { cause: error })
      this.#state = defaultMcpState(now)
      await this.#writeAtomic(this.#state)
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
      const { state: next } = normalizeState(draft, this.#now())
      await this.#writeAtomic(next)
      this.#state = next
      return value
    })
    this.#queue = result.catch(() => {})
    return result
  }

  async #writeAtomic(state) {
    await fs.mkdir(path.dirname(this.path), { recursive: true, mode: 0o700 })
    const temp = `${this.path}.tmp-${process.pid}-${randomBytes(6).toString('base64url')}`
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

  getTokenInfo() {
    return this.read(state => ({
      hasToken: Boolean(state.bearerTokenHash),
      canReveal: Boolean(state.bearerToken),
      maskedToken: maskBearerToken(state.bearerToken),
      createdAt: state.tokenCreatedAt,
      activeWatches: Object.values(state.watchedTasks).filter(task => ACTIVE_STATUSES.has(task.status)).length,
    }))
  }

  getBearerToken() {
    return this.read(state => state.bearerToken)
  }

  async verifyBearerToken(candidate) {
    const expectedHash = await this.read(state => state.bearerTokenHash)
    return verifyTokenHash(candidate, expectedHash)
  }

  rotateBearerToken() {
    return this.transaction(state => {
      const token = generateBearerToken()
      const createdAt = new Date(this.#now()).toISOString()
      state.bearerToken = token
      state.bearerTokenHash = hashBearerToken(token)
      state.tokenCreatedAt = createdAt
      return { token, maskedToken: maskBearerToken(token), createdAt }
    })
  }

  reserveTask(task, { supersedeTarget = false } = {}) {
    if (!task?.task_id || typeof task.task_id !== 'string') throw new TypeError('task_id is required')
    return this.transaction(state => {
      const iso = new Date(this.#now()).toISOString()
      if (supersedeTarget) {
        supersedeSameTarget(state.watchedTasks, task.kind, taskTarget(task), task.task_id, iso)
      }
      const existing = own(state.watchedTasks, task.task_id)
      const activeCount = Object.values(state.watchedTasks).filter(item => ACTIVE_STATUSES.has(item.status)).length
      if (!existing && activeCount >= MAX_ACTIVE_TASKS) {
        throw Object.assign(
          new Error(`Active watch limit (${MAX_ACTIVE_TASKS}) reached. Cancel or finish existing watched tasks first.`),
          { code: 'MCP_WATCH_LIMIT_REACHED', rpcCode: -32006 },
        )
      }
      const record = {
        ...task,
        status: 'reserved',
        round: Number.isInteger(task.round) && task.round >= 1 ? task.round : 1,
        created_at: task.created_at ?? iso,
        updated_at: iso,
      }
      state.watchedTasks[record.task_id] = record
      return record
    })
  }

  bindTask(taskId, patch = {}, { supersedeTarget = false } = {}) {
    return this.transaction(state => {
      const existing = own(state.watchedTasks, taskId)
      if (!existing) return null
      const iso = new Date(this.#now()).toISOString()
      // Only active (reserved/watching) tasks may transition; cancelled/superseded/completed never resurrect.
      const isActive = ACTIVE_STATUSES.has(existing.status)
      const status = isActive ? (patch.status ?? 'watching') : existing.status
      const record = {
        ...existing,
        ...patch,
        task_id: taskId,
        status,
        updated_at: iso,
      }
      if (supersedeTarget && isActive && ACTIVE_STATUSES.has(status)) {
        supersedeSameTarget(state.watchedTasks, record.kind, taskTarget(record), taskId, iso)
      }
      state.watchedTasks[taskId] = record
      return record
    })
  }

  releaseTask(taskId, status = 'dispatch_failed') {
    return this.transaction(state => {
      const existing = own(state.watchedTasks, taskId)
      if (!existing) return null
      const finalStatus = ACTIVE_STATUSES.has(existing.status) ? status : existing.status
      const record = {
        ...existing,
        status: finalStatus,
        updated_at: new Date(this.#now()).toISOString(),
      }
      state.watchedTasks[taskId] = record
      return record
    })
  }

  upsertTask(task) {
    if (!task?.task_id || typeof task.task_id !== 'string') throw new TypeError('task_id is required')
    return this.transaction(state => {
      const iso = new Date(this.#now()).toISOString()
      const existing = own(state.watchedTasks, task.task_id)
      const nextStatus = task.status ?? existing?.status ?? 'watching'
      if (!existing && ACTIVE_STATUSES.has(nextStatus)) {
        const activeCount = Object.values(state.watchedTasks).filter(item => ACTIVE_STATUSES.has(item.status)).length
        if (activeCount >= MAX_ACTIVE_TASKS) {
          throw Object.assign(
            new Error(`Active watch limit (${MAX_ACTIVE_TASKS}) reached. Cancel or finish existing watched tasks first.`),
            { code: 'MCP_WATCH_LIMIT_REACHED', rpcCode: -32006 },
          )
        }
      }
      const record = {
        ...(existing ?? {}),
        ...task,
        round: Number.isInteger(task.round) && task.round >= 1 ? task.round : (existing?.round ?? 1),
        status: nextStatus,
        created_at: existing?.created_at ?? task.created_at ?? iso,
        updated_at: iso,
      }
      state.watchedTasks[record.task_id] = record
      return record
    })
  }

  getTask(taskId) {
    return this.read(state => own(state.watchedTasks, taskId) ?? null)
  }

  listTasks(filterId) {
    return this.read(state => {
      const all = Object.values(state.watchedTasks)
      if (filterId) return all.filter(task => task.task_id === filterId)
      return all.sort((a, b) => taskTimestamp(b) - taskTimestamp(a))
    })
  }

  cancelWatch(taskId) {
    return this.transaction(state => {
      const existing = own(state.watchedTasks, taskId)
      if (!existing) return { found: false, cancelled: false, task: null }
      const wasActive = ACTIVE_STATUSES.has(existing.status)
      const record = wasActive
        ? { ...existing, status: 'cancelled', updated_at: new Date(this.#now()).toISOString() }
        : existing
      state.watchedTasks[taskId] = record
      return { found: true, cancelled: wasActive, task: record }
    })
  }
}
