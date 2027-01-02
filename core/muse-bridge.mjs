import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { MUSE_GATEWAY_HELPER_PY } from './muse-gateway-helper.mjs'
import { randomToken } from './state.mjs'

const UPLOAD_ROOT = 'workspace/your_files/alma_uploads/'

function uploadName(filename) {
  const name = path.win32.basename(String(filename)).normalize('NFKC')
    .replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/\.{2,}/g, '.').replace(/^\.+|\.+$/g, '')
  // Limit the UTF-8 filename length without cutting off the extension.
  return Array.from(name).slice(-56).join('') || 'attachment.bin'
}

function validUploadPath(value) {
  return typeof value === 'string' && value.startsWith(UPLOAD_ROOT) && !value.includes('..') &&
    !/[\\\[\]\x00-\x1f\x7f]/.test(value) && value.split('/').every(part => part && part !== '.')
}

export class MuseBridgeError extends Error {
  constructor(message, { kind = 'internal', status, code } = {}) {
    super(message)
    this.name = 'MuseBridgeError'
    this.kind = kind
    this.status = status
    this.code = code
  }
}

export function resolveMusePython({
  pythonPath, env = process.env, platform = process.platform, home = os.homedir(), existsImpl = existsSync,
} = {}) {
  const candidates = [pythonPath, env.ALMA_MUSE_PYTHON]
  if (platform === 'win32') {
    for (const root of [env.APPDATA, env.LOCALAPPDATA]) {
      if (root) candidates.push(path.win32.join(root, 'uv', 'tools', 'muse-cli', 'Scripts', 'python.exe'))
    }
  } else {
    for (const root of [path.posix.join(home, '.local', 'share'), env.XDG_DATA_HOME]) {
      if (root) candidates.push(path.posix.join(root, 'uv', 'tools', 'muse-cli', 'bin', 'python'))
    }
  }
  const file = candidates.find(candidate => typeof candidate === 'string' && candidate.trim() && existsImpl(candidate))
  if (!file) {
    throw new Error('Muse Python not found. Install with `uv tool install muse-cli==0.3.44` or set musePythonPath / ALMA_MUSE_PYTHON to the Python executable.')
  }
  return file
}

// Drop a sensitive diagnostic as a unit: e.g. a Cookie header can contain many values.
const SENSITIVE = /hatch_sess|datr\s*=|cookie|token|authorization|bearer\s|api[_-]?key|password|secret|sessionid\s*=|\bsk-[\w-]{12,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/i
function diagnostic(line) {
  return SENSITIVE.test(line) ? '[redacted]' : line.slice(0, 4096)
}

function lines(stream, onLine) {
  const decoder = new StringDecoder('utf8')
  let tail = ''
  stream.on('data', chunk => {
    const parts = (tail + decoder.write(chunk)).split('\n')
    tail = parts.pop()
    for (const part of parts) onLine(part.replace(/\r$/, ''))
  })
  stream.on('end', () => {
    tail += decoder.end()
    if (tail) onLine(tail)
  })
}

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function stoppedError() {
  return new MuseBridgeError('Muse bridge is stopped', { kind: 'stopped' })
}

async function waitForExit(run, ms) {
  if (run.done) return true
  let timer
  try {
    return await Promise.race([
      run.exited.promise.then(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), ms) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export class MuseBridgeClient extends EventEmitter {
  connectionState = 'stopped'
  connectionDetail = null
  vmId = null
  identity = null
  currentSessionId = null
  bridgeVersion = null

  #run
  #nextId = 1
  #stopTask
  #stopEpoch = 0
  #retryTimer
  #attempt = 0
  #resume = { initialSessionId: null, initialLimit: 40 }
  #stderr = []
  #helpers = new Set()
  #watch
  #sideChatsInFlight = new Map()
  #options

  constructor({
    command, args = ['-m', 'muse_cli.bridge'], pythonPath, env = process.env, cwd,
    helperCommand, helperArgs = ['-c', MUSE_GATEWAY_HELPER_PY],
    rpcTimeoutMs = 30000, readyTimeoutMs = 15000, autoReconnect = true,
    reconnectBaseMs = 1000, reconnectMaxMs = 30000, sessionRoutingMode = 'main', stateStore, logger,
  } = {}) {
    super()
    this.#options = {
      command, args, pythonPath, helperCommand, helperArgs, cwd, rpcTimeoutMs, readyTimeoutMs, autoReconnect,
      reconnectBaseMs, reconnectMaxMs, logger,
      env: { ...env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', MUSE_NO_UPDATE_CHECK: '1' },
    }
    this.sessionRoutingMode = sessionRoutingMode
    this.stateStore = stateStore
  }

  get child() { return this.#run?.child ?? null }
  get pendingCount() { return this.#run?.pending.size ?? 0 }
  get stderrTail() { return this.#stderr.slice() }

  start({ autoConnect = true, autoOpen = true, initialSessionId = null, initialLimit = 40 } = {}) {
    if (this.#stopTask) return Promise.reject(stoppedError())
    if (this.#run) return this.#run.starting
    clearTimeout(this.#retryTimer)
    const { command, args, pythonPath, cwd, env } = this.#options
    let child
    try {
      const file = command || resolveMusePython({ pythonPath, env })
      child = spawn(file, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], cwd, env })
    } catch (error) {
      return Promise.reject(error)
    }
    this.#resume = { initialSessionId, initialLimit }
    this.connectionState = 'starting'
    this.connectionDetail = this.currentSessionId = this.bridgeVersion = this.vmId = this.identity = null
    // All promises, timers and queued session operations belong to exactly one child.
    const run = this.#run = {
      child, ready: deferred(), exited: deferred(), pending: new Map(), serial: Promise.resolve(),
      tracker: 'closed', stopping: false, done: false, authNeeded: false,
    }
    lines(child.stdout, line => this.#receive(run, line))
    lines(child.stderr, line => {
      this.#stderr.push(diagnostic(line))
      if (this.#stderr.length > 64) this.#stderr.shift()
    })
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      stream.on('error', () => {
        if (run.done || run.stopping) return
        this.#rejectAll(run, new MuseBridgeError('Muse bridge pipe failed', { kind: 'transport' }))
        child.kill('SIGKILL')
      })
    }
    child.on('error', error => {
      if (!child.pid) this.#exit(run, new MuseBridgeError('Cannot spawn Muse bridge', { kind: 'spawn', code: error.code }))
      else this.#options.logger?.warn?.('Muse bridge process error')
    })
    child.once('exit', (code, signal) => this.#exit(run, new MuseBridgeError(
      `Muse bridge exited (${signal ?? code})`, { kind: 'exit', code },
    )))
    run.starting = this.#boot(run, autoConnect, autoOpen, initialSessionId, initialLimit)
    return run.starting
  }

  async #boot(run, autoConnect, autoOpen, sessionId, limit) {
    const timer = setTimeout(() => run.ready.reject(new MuseBridgeError('Muse bridge ready timeout', {
      kind: 'timeout',
    })), this.#options.readyTimeoutMs)
    try {
      await run.ready.promise
      clearTimeout(timer)
      if (run.stopping || run.done) throw stoppedError()
      if (autoConnect) await this.connect()
      if (autoOpen) await this.ensureSessionOpen(sessionId, { limit })
      if (run.stopping || run.done) throw stoppedError()
      this.#attempt = 0
      return this
    } catch (error) {
      // A failed startup must not strand an unusable child. Auth requires user action instead.
      if (!run.done && !run.stopping && !run.authNeeded) {
        run.child.kill('SIGKILL')
        await run.exited.promise
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  #connection(run, data) {
    if (data.state === 'auth_needed') run.authNeeded = true
    if (data.state === 'online') run.authNeeded = false
    this.connectionState = data.state
    this.connectionDetail = data.detail == null ? null : diagnostic(String(data.detail))
    this.emit('connection', { ...data, detail: this.connectionDetail })
  }

  #receive(run, line) {
    if (run.done || this.#run !== run || !line.trim()) return
    let packet
    try {
      packet = JSON.parse(line)
    } catch {
      // Never log the malformed line: it may include authentication data.
      const logger = this.#options.logger ?? console
      logger.warn?.('Ignored malformed Muse bridge JSON')
      return
    }
    if (!packet || typeof packet !== 'object') return
    const { event, data, id, result, error } = packet
    if (typeof event === 'string') {
      if (run.stopping) return
      if (event === 'ready') {
        this.bridgeVersion = data?.version ?? null
        run.ready.resolve(data)
      }
      if (event === 'connection' && data?.state) return this.#connection(run, data)
      if ((event === 'message' || event === 'draft') && this.connectionState !== 'online' && !run.authNeeded) {
        this.#connection(run, { state: 'online', detail: null })
      }
      if (event === 'log' && SENSITIVE.test(JSON.stringify(data) ?? '')) {
        return this.emit('log', { level: 'warn', text: '[redacted]' })
      }
      if (event !== 'error' || this.listenerCount('error')) this.emit(event, data)
      return
    }
    const pending = run.pending.get(id)
    if (!pending) return // Late response to a timed-out or cancelled request.
    if (error) {
      const reason = new MuseBridgeError(diagnostic(String(error.message ?? 'Bridge error')), error)
      if (reason.kind === 'auth' && !run.authNeeded) {
        this.#connection(run, { state: 'auth_needed', detail: reason.message })
      }
      pending.finish(reason)
      return
    }
    const { method, params } = pending
    if (['connect', 'status', 'ping', 'open', 'new_chat', 'send', 'history', 'approvals'].includes(method)
        && this.connectionState !== 'online' && !run.authNeeded && !run.stopping) {
      this.#connection(run, { state: 'online', detail: null })
    }
    if (method === 'connect' || method === 'status') {
      this.vmId = result?.vm_id ?? null
      this.identity = result?.identity ?? null
      // connect.chat is the CLI's saved selection, not an open Tracker.
    }
    if ((method === 'open' || method === 'new_chat') && result?.chat) {
      this.currentSessionId = result.chat.session_id ?? null
      run.tracker = 'open'
      this.#resume = { initialSessionId: this.currentSessionId, initialLimit: params.limit ?? 40 }
    }
    pending.finish(null, result)
    if (method === 'open') {
      this.emit('opened', {
        session_id: this.currentSessionId,
        messages: Array.isArray(result?.messages) ? result.messages : [],
      })
    }
  }

  call(method, params = {}, { timeoutMs = this.#options.rpcTimeoutMs } = {}) {
    const run = this.#run
    if (!run || run.stopping || run.done) return Promise.reject(stoppedError())
    return this.#request(run, method, params, timeoutMs)
  }

  #request(run, method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = this.#nextId++
      const line = JSON.stringify({ id, method, params }) + '\n'
      const finish = (error, value) => {
        if (!run.pending.delete(id)) return
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(value)
      }
      const timer = setTimeout(() => {
        // Timing out a local promise cannot cancel a switch already sent to Python.
        if (method === 'open' || method === 'new_chat') run.tracker = 'uncertain'
        finish(new MuseBridgeError(`Muse bridge RPC timed out: ${method}`, { kind: 'timeout' }))
      }, timeoutMs)
      run.pending.set(id, { method, params, finish })
      const writeFailed = () => finish(new MuseBridgeError('Cannot write Muse bridge request', { kind: 'transport' }))
      try {
        run.child.stdin.write(line, 'utf8', error => { if (error) writeFailed() })
      } catch {
        writeFailed()
      }
    })
  }

  #rejectAll(run, error) {
    run.ready.reject(error)
    for (const pending of run.pending.values()) pending.finish(error)
  }

  #exit(run, error) {
    if (run.done) return
    run.done = true
    run.exited.resolve()
    this.#rejectAll(run, error)
    if (this.#run !== run) return
    this.#run = undefined
    this.currentSessionId = null
    if (run.stopping || run.authNeeded) return
    const { autoReconnect, reconnectBaseMs, reconnectMaxMs, logger } = this.#options
    if (autoReconnect) {
      const delay = Math.min(reconnectMaxMs, reconnectBaseMs * 2 ** this.#attempt++)
      this.#retryTimer = setTimeout(() => {
        this.#retryTimer = undefined
        this.start(this.#resume).catch(() => logger?.warn?.('Muse bridge restart failed'))
      }, delay)
    }
    this.#connection(run, { state: 'offline', detail: error.message })
  }

  async reconnect() {
    const stopping = this.stop()
    const epoch = this.#stopEpoch
    await stopping
    if (epoch !== this.#stopEpoch) throw stoppedError()
    return this.start(this.#resume)
  }

  // Prefer lightweight in-process probe/connect over killing the Python bridge
  // when the gateway merely hit a transient poll failure or sleeping VM.
  async ensureConnected() {
    if (this.connectionState === 'auth_needed') {
      throw new MuseBridgeError('Muse authentication required', { kind: 'auth' })
    }
    if (this.connectionState === 'online' && this.#run && !this.#run.done && !this.#run.stopping) {
      return this
    }
    const run = this.#run
    if (run && !run.done && !run.stopping) {
      if (this.connectionState === 'starting' || this.connectionState === 'connecting') {
        try {
          await run.starting
          if (this.connectionState === 'online') return this
        } catch (error) {
          if (error?.kind === 'auth' || this.connectionState === 'auth_needed') throw error
        }
      }
      if (this.#run === run && !run.done && !run.stopping) {
        try {
          await this.connect()
          if (this.connectionState === 'online') return this
        } catch (error) {
          if (error?.kind === 'auth' || this.connectionState === 'auth_needed') throw error
        }
      }
    }
    return this.reconnect()
  }

  stop() {
    this.#watch?.controller.abort()
    this.#watch = undefined
    this.#stopEpoch++
    clearTimeout(this.#retryTimer)
    this.#retryTimer = undefined
    this.#attempt = 0
    this.connectionState = 'stopped'
    this.connectionDetail = this.currentSessionId = this.vmId = this.identity = this.bridgeVersion = null
    if (this.#stopTask) return this.#stopTask
    const run = this.#run
    if (!run && !this.#helpers.size) return Promise.resolve()
    const tasks = []
    for (const helper of this.#helpers) {
      helper.abort(stoppedError())
      tasks.push(helper.closed.promise)
    }
    if (run) {
      run.stopping = true
      this.#rejectAll(run, stoppedError())
      tasks.push(this.#shutdown(run))
    }
    this.#stopTask = Promise.all(tasks).then(() => {}).finally(() => { this.#stopTask = undefined })
    return this.#stopTask
  }

  async #shutdown(run) {
    // EOF follows the buffered shutdown line. The ACK alone does not prove process exit.
    this.#request(run, 'shutdown', {}, 2000).catch(() => {})
    run.child.stdin.end()
    if (await waitForExit(run, 2000)) return
    run.child.kill('SIGTERM')
    if (await waitForExit(run, 1000)) return
    run.child.kill('SIGKILL')
    await run.exited.promise
  }

  async resolveSessionForThread(almaThreadId, { dmThreadId = null, title = null, autoCreate = false } = {}) {
    if (this.sessionRoutingMode !== 'side_chat' || !almaThreadId || (dmThreadId && almaThreadId === dmThreadId)) return null
    if (autoCreate !== true) return (await this.stateStore?.getMappedSession(almaThreadId))?.sessionId || null

    // Share the lookup as well as creation: a slow stale miss must not start a second chat.
    const pending = this.#sideChatsInFlight.get(almaThreadId)
    if (pending) return pending
    const task = this.#getOrCreateSideChat(almaThreadId, title)
    this.#sideChatsInFlight.set(almaThreadId, task)
    try {
      return await task
    } finally {
      this.#sideChatsInFlight.delete(almaThreadId)
    }
  }

  async #getOrCreateSideChat(almaThreadId, title) {
    const mapping = await this.stateStore?.getMappedSession(almaThreadId)
    if (mapping?.sessionId) return mapping.sessionId
    const res = await this.newChat(title || ('Alma ' + almaThreadId.slice(-8)))
    const sid = res?.chat?.session_id
    // A malformed creation result must not silently route a private turn to main.
    if (typeof sid !== 'string' || !sid.trim()) throw new MuseBridgeError('Missing Muse side chat session ID', { kind: 'gateway' })
    await this.stateStore?.setMappedSession(almaThreadId, sid, res.chat.title || title)
    return sid
  }

  // bridge.py has one active Tracker. Keep each switch + send indivisible with
  // respect to other session-dependent operations, but allow unrelated parallel RPCs.
  #inSession(operation) {
    const run = this.#run
    if (!run || run.stopping) return Promise.reject(stoppedError())
    const result = run.serial.then(() => {
      if (run.done || run.stopping || this.#run !== run) throw stoppedError()
      return operation(run)
    })
    run.serial = result.catch(() => {})
    return result
  }

  #ensure(run, sessionId, limit, force) {
    const sid = sessionId === '' ? null : sessionId
    if (!force && run.tracker === 'open' && this.currentSessionId === sid) return null
    return this.call('open', { session_id: sid, limit })
  }

  ensureSessionOpen(sessionId = null, { limit = 40, force = false } = {}) {
    return this.#inSession(run => this.#ensure(run, sessionId, limit, force))
  }

  connect() { return this.call('connect') }
  status() { return this.call('status') }
  ping() { return this.call('ping') }
  sessions({ archived = false } = {}) { return this.call('sessions', { archived }) }
  approvals() { return this.call('approvals') }

  open(sessionId = null, limit = 40) {
    return this.ensureSessionOpen(sessionId, { limit, force: true })
  }

  #withChat(sessionId, operation) {
    return this.#inSession(async run => {
      if (sessionId !== undefined || run.tracker === 'uncertain') {
        const target = sessionId === undefined ? this.currentSessionId : sessionId
        await this.#ensure(run, target, 40, false)
      }
      if (run.done || run.stopping) throw stoppedError()
      return operation()
    })
  }

  history({ limit = 40, beforeSeq, sessionId } = {}) {
    return this.#withChat(sessionId, () => this.call('history', { limit, before_seq: beforeSeq }))
  }

  newChat(title) {
    return this.#inSession(() => this.call('new_chat', { title }))
  }

  send({ text, inReplyTo, sessionId }) {
    // m_send accepts only text and in_reply_to, and reads need_chat() for its target.
    return this.#withChat(sessionId, () => this.call('send', { text, in_reply_to: inReplyTo }))
  }

  download({ path, dir, byteLen }) {
    return this.call('download', { path, dir, byte_len: byteLen })
  }

  // Reuse only the transport. Never carry text or callbacks across turns.
  warmMain() {
    if (!this.#watch) this.#subscription(null)
  }

  #subscription(sessionId) {
    if (this.#watch?.sessionId === sessionId && Date.now() < this.#watch.reuseUntil) return this.#watch
    this.#watch?.controller.abort()
    const watch = { sessionId, controller: new AbortController(), ready: deferred(),
      reuseUntil: Date.now() + 145000 }
    this.#watch = watch
    const idle = () => {
      clearTimeout(watch.timer)
      watch.timer = setTimeout(() => {
        if (this.#watch === watch) this.#watch = undefined
        watch.controller.abort()
      }, 90000)
      watch.timer.unref?.()
    }
    watch.idle = idle
    idle()
    watch.done = this.#gateway({ op: 'watch', session_id: sessionId }, 185000, {
      signal: watch.controller.signal, onRecord: row => {
        if (row.event === 'ready' && row.session_id === sessionId) watch.ready.resolve(true)
        else watch.receive?.(row)
      },
    }).catch(() => {}).finally(() => {
      watch.ready.resolve(false)
      clearTimeout(watch.timer)
      if (this.#watch === watch) this.#watch = undefined
    })
    return watch
  }

  async waitForWatch(sessionId, timeoutMs = 4000) {
    const watch = this.#watch
    if (!watch || watch.sessionId !== sessionId) return false
    let timer
    try {
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs) })
      return await Promise.race([watch.ready.promise, timeout]) && this.#watch === watch
    } finally {
      clearTimeout(timer)
    }
  }

  watchReply(sessionId, signal, onRecord) {
    if (signal.aborted) return
    const watch = this.#subscription(sessionId)
    clearTimeout(watch.timer)
    const buffers = new Map()
    const append = record => {
      if (record.event !== 'append' || record.session_id !== sessionId || typeof record.text !== 'string') return
      if (!buffers.has(record.id) && buffers.size >= 8) return
      const text = (buffers.get(record.id) ?? '') + record.text
      if (text.length > 65536) return
      buffers.set(record.id, text)
      onRecord({ ...record, event: 'snapshot', text: text.trimStart() })
    }
    watch.receive = append
    const detach = () => {
      if (watch.receive !== append) return
      watch.receive = undefined
      if (this.#watch === watch) watch.idle()
    }
    signal.addEventListener('abort', detach, { once: true })
    return watch.done.finally(() => signal.removeEventListener('abort', detach))
  }

  async #gateway(request, timeoutMs, { signal, onRecord } = {}) {
    if (signal?.aborted) return
    if (this.#stopTask) throw stoppedError()
    const { helperCommand, helperArgs, pythonPath, env, cwd } = this.#options
    const input = JSON.stringify(request)
    let child
    try {
      const file = helperCommand || resolveMusePython({ pythonPath, env })
      child = spawn(file, helperArgs, {
        shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], cwd,
        env: { ...env, PYTHONDONTWRITEBYTECODE: '1' },
      })
    } catch (error) {
      throw new MuseBridgeError('Cannot spawn Muse gateway helper', { kind: 'spawn', code: error.code })
    }
    let failure, output = ''
    const abort = error => {
      if (failure) return
      failure = error
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    const job = { abort, closed: deferred() }
    this.#helpers.add(job)
    const stop = () => abort(stoppedError())
    signal?.addEventListener('abort', stop, { once: true })
    const timer = setTimeout(() => abort(new MuseBridgeError('Muse gateway helper timed out', { kind: 'timeout' })), timeoutMs)
    child.once('close', code => job.closed.resolve(code))
    child.on('error', error => abort(new MuseBridgeError('Muse gateway helper failed', { kind: 'spawn', code: error.code })))
    const pipeFailed = () => abort(new MuseBridgeError('Muse gateway helper pipe failed', { kind: 'transport' }))
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', pipeFailed)
    // Never log raw helper output. Drain stderr and bound the single JSON reply.
    child.stderr.resume()
    child.stdout.setEncoding('utf8').on('data', text => {
      if (failure) return
      output += text
      if (onRecord) {
        let end
        while ((end = output.indexOf('\n')) >= 0) {
          const line = output.slice(0, end)
          output = output.slice(end + 1)
          try {
            const record = JSON.parse(line)
            if (record.event) onRecord(record)
          } catch { return pipeFailed() }
        }
      }
      if (output.length > 65536) abort(new MuseBridgeError('Oversized Muse gateway reply'))
    })
    try {
      child.stdin.end(input, 'utf8')
    } catch {
      pipeFailed()
    }
    const code = await job.closed.promise
    signal?.removeEventListener('abort', stop)
    clearTimeout(timer)
    this.#helpers.delete(job)
    if (failure) throw failure
    if (onRecord) return
    let response
    try {
      response = JSON.parse(output)
    } catch {
      throw new MuseBridgeError('Invalid Muse gateway helper reply')
    }
    if (response?.ok === false) {
      const kind = ['auth', 'gateway', 'timeout'].includes(response.error?.kind) ? response.error.kind : 'internal'
      throw new MuseBridgeError(diagnostic(String(response.error?.message ?? 'Muse gateway request failed')), { kind })
    }
    if (code !== 0 || response?.ok !== true) throw new MuseBridgeError('Muse gateway helper failed', { code })
    return response
  }

  async uploadFile({ filename = 'attachment.bin', mimeType = 'application/octet-stream', dataBase64, remotePath, timeoutMs } = {}) {
    // MIME is used by the caller's attachment prompt, not by fs.write.
    const target = remotePath ?? `${UPLOAD_ROOT}${Date.now()}-${randomToken(4)}-${uploadName(filename)}`
    if (!validUploadPath(target) || typeof dataBase64 !== 'string') {
      throw new MuseBridgeError('Invalid Muse upload path or data', { kind: 'bad_request' })
    }
    const approxBytes = Math.floor((dataBase64.length * 3) / 4)
    const chunks = Math.max(1, Math.ceil(approxBytes / 46080))
    const effectiveTimeoutMs = timeoutMs ?? Math.min(180000, Math.max(60000, chunks * 600 + 30000))
    const res = await this.#gateway({ op: 'upload', path: target, data_base64: dataBase64 }, effectiveTimeoutMs)
    const uploaded = typeof res.path === 'string' ? res.path.replace(/^\/+/, '') : ''
    if (uploaded !== target || !Number.isSafeInteger(res.bytes_written) || res.bytes_written < 0) {
      throw new MuseBridgeError('Invalid Muse upload result', { kind: 'gateway' })
    }
    return { path: uploaded, bytesWritten: res.bytes_written }
  }

  async cancelChat({ sessionId = null, timeoutMs = 15000 } = {}) {
    const res = await this.#gateway({ op: 'cancel', session_id: sessionId || undefined }, timeoutMs)
    return { cancelled: Boolean(res.cancelled), message_id: res.message_id ?? null }
  }

  approvalDecide({ id, decision, revision, scope }) {
    return this.call('approval_decide', { id, decision, revision, scope })
  }
}
