import { createHash } from 'node:crypto'
import { isMuseChatTarget } from './origin.mjs'

const ACTIVE_WATCH_STATUSES = new Set(['reserved', 'watching'])
const TERMINAL_OUTCOMES = new Set(['completed', 'failed', 'cancelled', 'awaiting_input'])
const NON_STALE_IMMEDIATE_STATUSES = new Set(['done', 'failed', 'cancelled', 'awaiting_input'])

const HERDR_WORKING_WORDS = new Set([
  'working', 'busy', 'running', 'executing', 'active', 'in progress',
  'thinking', 'generating', 'streaming', 'queued', 'starting', 'initializing', 'pending',
])
const HERDR_AWAITING_INPUT_WORDS = new Set([
  'awaiting input', 'waiting input', 'waiting for input', 'needs input', 'need input',
  'input needed', 'input required', 'awaiting approval', 'waiting approval',
  'waiting for approval', 'needs approval', 'approval required', 'awaiting confirmation',
  'awaiting permission', 'waiting for permission', 'needs permission', 'awaiting user',
  'waiting for user', 'waiting', 'paused', 'prompting', 'blocked', 'interactive',
  'idle awaiting input', 'asking', 'permission', 'approval', 'question', 'needs-input',
])
const HERDR_FAILED_WORDS = new Set([
  'failed', 'failure', 'error', 'errored', 'crashed', 'crash', 'fatal',
  'exception', 'timeout', 'timed out', 'dead', 'unhealthy', 'exit error',
])
const HERDR_CANCELLED_WORDS = new Set([
  'cancelled', 'canceled', 'cancel', 'aborted', 'abort', 'interrupted',
  'stopped', 'killed', 'terminated', 'dismissed',
])
const HERDR_DONE_WORDS = new Set(['done', 'finished', 'complete', 'completed', 'succeeded', 'success', 'ok'])
const HERDR_IDLE_WORDS = new Set(['idle', 'ready', 'inactive', 'asleep', 'sleeping'])
const PANE_REUSED_SUMMARY = '原 Herdr 终端会话已关闭，终端号已被其他会话复用，已停止监听以避免串台。'

const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const SEPARATOR_LINE_PATTERN = /^[\s|+\-─═┼┴┬┌┐└┘├┤:]+$/
const MAX_BUFFERED_EVENTS = 64
const EVENT_BUFFER_TTL_MS = 60_000
const MAX_WAKE_ATTEMPTS = 12

function hashText(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex')
}

export function stripAnsi(value) {
  return String(value ?? '').replace(ANSI_PATTERN, '').replace(/\r/g, '')
}

export function sanitizeSummary(value, max = 1000) {
  const cleaned = stripAnsi(value)
    .replace(/\bmuse_mcp_[A-Za-z0-9_-]{8,}\b/g, '[redacted-mcp-token]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, m => `${m.split(/\s+/)[0]} [redacted]`)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted-jwt]')
    .replace(/\b(?:sk|xox[baprs]|ghp|gho|whsec|glpat)[-_][A-Za-z0-9_-]{8,}\b/g, '[redacted-token]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, '[redacted-token]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[redacted-aws-key]')
    .replace(/([?&](?:token|access_token|refresh_token|key|api_key|sig|signature|secret)=)(?!\[redacted)[^&\s]+/gi, '$1[redacted]')
    .replace(/((?:access|refresh|session|auth)?_?token|password|client_secret|secret|api[_-]?key|cookie)\s*[:=]\s*(?!\[redacted)[^&\s]+/gi, '$1=[redacted]')
    .trim()
  if (cleaned.length <= max) return cleaned
  return `…${cleaned.slice(-max)}`
}

function isRetryableSendError(error) {
  const code = String(error?.code ?? '').toLowerCase()
  const msg = String(error?.message ?? '').toLowerCase()
  if (code === 'timeout' || /\btimed?\s*out\b|\btimeout\b/.test(msg)) return false
  return ['stopped', 'exit', 'transport', 'offline', 'econnrefused', 'econnreset', 'epipe'].includes(code)
    || /\b(?:not running|stopped|offline|transport|closed)\b/.test(msg)
}

function normalizeWord(raw) {
  return String(raw ?? '').trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ')
}

export function normalizeHerdrStatus(raw) {
  const norm = normalizeWord(raw)
  if (!norm) return null
  if (HERDR_WORKING_WORDS.has(norm)) return 'working'
  if (HERDR_AWAITING_INPUT_WORDS.has(norm)) return 'awaiting_input'
  if (HERDR_FAILED_WORDS.has(norm)) return 'failed'
  if (HERDR_CANCELLED_WORDS.has(norm)) return 'cancelled'
  if (HERDR_DONE_WORDS.has(norm)) return 'done'
  if (HERDR_IDLE_WORDS.has(norm)) return 'idle'
  const exited = /^(?:exited|exit)(?:\s*\(\s*(\d+)\s*\)|\s+(\d+))$/.exec(norm)
  if (exited) return Number(exited[1] ?? exited[2]) === 0 ? 'done' : 'failed'
  if (/^(?:failed|error)(?:\s*\(\s*\d+\s*\)|\s+\d+)$/.test(norm)) return 'failed'
  return null
}

function mapHerdrToOutcome(status) {
  if (status === 'awaiting_input') return 'awaiting_input'
  if (status === 'failed') return 'failed'
  if (status === 'cancelled') return 'cancelled'
  return 'completed'
}

function isSleepingStatusWord(raw) {
  const norm = normalizeWord(raw)
  return norm === 'asleep' || norm === 'sleeping'
}

function parseLoopbackBase(value) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (url.username || url.password) return null
    const host = url.hostname.toLowerCase()
    if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) return null
    return url
  } catch {
    return null
  }
}

function combinedTimeoutSignal(callerSignal) {
  const timeoutSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(5000)
    : null
  if (!callerSignal) return timeoutSignal ?? undefined
  if (!timeoutSignal) return callerSignal
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([timeoutSignal, callerSignal])
  const controller = new AbortController()
  const onAbort = () => {
    try { controller.abort(callerSignal.reason) } catch { controller.abort() }
  }
  if (callerSignal.aborted) onAbort()
  else callerSignal.addEventListener?.('abort', onAbort, { once: true })
  timeoutSignal.addEventListener?.('abort', onAbort, { once: true })
  return controller.signal
}

export function createHerdrWatcherRunner(runner, { almaApiBase, fetchImpl } = {}) {
  return async (args, options) => {
    if (!Array.isArray(args) || args[0] !== 'herdr' || args[1] !== 'chats') return runner(args, options)
    const baseValue = almaApiBase ?? process.env.ALMA_API_URL ?? 'http://127.0.0.1:23001'
    const baseUrl = parseLoopbackBase(baseValue)
    const doFetch = fetchImpl ?? globalThis.fetch
    if (!baseUrl || typeof doFetch !== 'function' || typeof runner !== 'function') return runner(args, options)
    let rows = null
    try {
      const url = new URL('/api/herdr/workspaces', baseUrl)
      const res = await doFetch(url.href, {
        method: 'GET',
        redirect: 'error',
        signal: combinedTimeoutSignal(options?.signal),
      })
      if (res?.ok) {
        const data = await res.json()
        if (Array.isArray(data?.workspaces)) {
          rows = []
          for (const ws of data.workspaces) {
            if (!ws || typeof ws !== 'object') continue
            const chats = Array.isArray(ws.chats) ? ws.chats : []
            for (const c of chats) {
              if (!c || typeof c !== 'object') continue
              const pane = c.pane_id ?? null
              const status = c.status ?? null
              if (typeof pane !== 'string' || !pane.trim()) continue
              if (typeof status !== 'string' || !status.trim()) continue
              rows.push({
                pane,
                status,
                agent: c.agent ?? null,
                title: c.title ?? null,
                sleeping: c.sleeping === true,
                tab_id: c.tab_id ?? null,
                workspace_id: ws.workspace_id ?? null,
                sessionId: c.tab_id ? [ws.workspace_id, c.tab_id, c.agent ?? ''].join('/') : null,
              })
            }
          }
        }
      }
    } catch {
      rows = null
    }
    if (rows !== null) return { stdout: JSON.stringify(rows), code: 0 }
    return runner(args, options)
  }
}

export function parseHerdrChats(output) {
  const cleaned = stripAnsi(output).trim()
  if (!cleaned) return []
  if (cleaned.startsWith('[') || cleaned.startsWith('{')) {
    try {
      const parsed = JSON.parse(cleaned)
      const list = Array.isArray(parsed)
        ? parsed
        : (parsed.chats ?? parsed.panes ?? parsed.items ?? parsed.sessions ?? null)
      if (Array.isArray(list)) {
        return list.map(item => {
          if (!item || typeof item !== 'object') return null
          const pane = String(item.pane ?? item.pane_id ?? item.paneId ?? item.id ?? '').trim()
          const rawStatus = item.status ?? item.state ?? null
          if (!pane) return null
          const agent = item.agent ?? null
          const tabIdRaw = item.tab_id ?? item.tabId ?? null
          const tabId = tabIdRaw ? String(tabIdRaw) : null
          const explicitSessionId = item.sessionId ?? item.session_id ?? null
          let sessionId = explicitSessionId ? String(explicitSessionId) : null
          if (!sessionId && tabId) {
            const workspaceId = item.workspace_id ?? item.workspaceId ?? null
            sessionId = [workspaceId, tabId, agent ?? ''].join('/')
          }
          const sleeping = item.sleeping === true || isSleepingStatusWord(rawStatus)
          return {
            pane,
            status: normalizeHerdrStatus(rawStatus),
            rawStatus: rawStatus ? String(rawStatus) : null,
            sessionId,
            tabId,
            sleeping,
            agent,
            title: item.title ?? null,
          }
        }).filter(Boolean)
      }
    } catch {}
  }

  const rows = []
  for (const rawLine of cleaned.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line || SEPARATOR_LINE_PATTERN.test(line)) continue
    let sleepingMarker = false
    if (/\s+\[sleeping\]\s*$/i.test(line)) {
      sleepingMarker = true
      line = line.replace(/\s+\[sleeping\]\s*$/i, '').trim()
      if (!line) continue
    }
    // Native Alma Herdr line: "hc:t55 agy idle title..." or "hc:t57 codex waiting for input ..."
    const native = /^(hc:t[\w-]+|t\d+)\s+(agy|codex|claude|opencode|pi|omp|amp|devin|hermes|grok|codebuddy|dim|none)\s+(.+)$/i.exec(line)
    if (native) {
      const [, pane, agent, rest] = native
      const m = /^(waiting for (?:input|approval|permission)|awaiting (?:input|approval|permission)|needs (?:input|approval|permission)|in progress|\S+)(?:\s+(.*))?$/i.exec(rest)
      const rawStatus = m?.[1] ?? ''
      const status = normalizeHerdrStatus(rawStatus)
      if (status) {
        rows.push({
          pane,
          agent,
          status,
          rawStatus,
          title: m?.[2] ?? null,
          sessionId: null,
          tabId: null,
          sleeping: sleepingMarker || isSleepingStatusWord(rawStatus),
        })
      }
      continue
    }
    // Pipe-delimited fallback: "hc:t57 | idle | title"
    if (/[|│]/.test(line)) {
      const cells = line.replace(/^[|│]+|[|│]+$/g, '').split(/[|│]/).map(c => c.trim())
      if (cells.length >= 2) {
        const status = normalizeHerdrStatus(cells[1])
        if (cells[0] && status) {
          rows.push({
            pane: cells[0],
            status,
            rawStatus: cells[1],
            title: cells[2] ?? null,
            agent: null,
            sessionId: null,
            tabId: null,
            sleeping: sleepingMarker || isSleepingStatusWord(cells[1]),
          })
        }
      }
      continue
    }
    // Whitespace fallback: "<pane> <status> [title]"
    const tokens = line.split(/\s+/)
    if (tokens.length >= 2 && /^(?:hc:t[\w-]+|t\d+)$/i.test(tokens[0])) {
      for (let len = Math.min(3, tokens.length - 1); len >= 1; len -= 1) {
        const candidate = tokens.slice(1, 1 + len).join(' ')
        const status = normalizeHerdrStatus(candidate)
        if (status) {
          rows.push({
            pane: tokens[0],
            status,
            rawStatus: candidate,
            title: tokens.slice(1 + len).join(' ') || null,
            agent: null,
            sessionId: null,
            tabId: null,
            sleeping: sleepingMarker || isSleepingStatusWord(candidate),
          })
          break
        }
      }
    }
  }
  return rows
}

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function extractThreadId(input, output) {
  const obj = input && typeof input === 'object' ? input : {}
  const out = output && typeof output === 'object' ? output : {}
  return obj.threadId ?? obj.thread_id ?? obj.thread?.id ?? obj.message?.threadId ?? out.threadId ?? out.thread_id ?? null
}

function partsText(parts) {
  if (!Array.isArray(parts)) return null
  const texts = parts.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text)
  return texts.length ? texts.join('\n') : null
}

function extractMessageText(input, output) {
  const obj = input && typeof input === 'object' ? input : {}
  const out = output && typeof output === 'object' ? output : {}
  if (typeof obj.response?.content === 'string') return obj.response.content
  if (typeof out.response?.content === 'string') return out.response.content
  const fromIn = partsText(obj.message?.parts)
  if (fromIn !== null) return fromIn
  const fromOut = partsText(out.message?.parts)
  if (fromOut !== null) return fromOut
  const candidate = obj.message?.text ?? obj.message?.content ?? obj.text ?? out.message?.text ?? out.message?.content ?? out.text
  return typeof candidate === 'string' ? candidate : null
}

function extractErrorText(input, output) {
  const obj = input && typeof input === 'object' ? input : {}
  const out = output && typeof output === 'object' ? output : {}
  const raw = obj.error ?? obj.message?.error ?? obj.response?.error ?? out.error ?? out.response?.error
  if (!raw) return null
  if (typeof raw === 'string') return raw
  if (typeof raw?.message === 'string') return raw.message
  return null
}

function classifyThreadStatus(input, output) {
  const obj = input && typeof input === 'object' ? input : {}
  const out = output && typeof output === 'object' ? output : {}
  const msg = obj.message ?? out.message ?? {}
  if (obj.cancelled === true || obj.canceled === true || obj.aborted === true || msg.cancelled === true || out.cancelled === true) {
    return 'cancelled'
  }
  if (obj.awaitingInput === true || obj.awaiting_input === true || obj.needsInput === true || msg.awaitingInput === true) {
    return 'awaiting_input'
  }
  const fields = [
    obj.status, obj.state, obj.outcome, obj.stopReason, obj.stop_reason, obj.finishReason, obj.finish_reason,
    msg.status, msg.state, msg.stopReason, msg.finishReason,
    out.status, out.state, out.outcome, out.stopReason, out.finishReason,
  ]
  for (const raw of fields) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    const norm = normalizeWord(raw)
    if (HERDR_CANCELLED_WORDS.has(norm) || norm === 'user cancelled' || norm === 'user canceled') return 'cancelled'
    if (HERDR_AWAITING_INPUT_WORDS.has(norm) || norm === 'ask user' || norm === 'requires action') return 'awaiting_input'
    if (HERDR_FAILED_WORDS.has(norm) || norm === 'max retries exceeded') return 'failed'
    if (HERDR_DONE_WORDS.has(norm) || norm === 'stop' || norm === 'end turn') return 'completed'
  }
  if (extractErrorText(obj, out)) return 'failed'
  return 'completed'
}

function isFinalThreadOutcome(input, output) {
  const obj = input && typeof input === 'object' ? input : {}
  const out = output && typeof output === 'object' ? output : {}
  const msg = obj.message ?? out.message ?? obj
  const role = String(msg?.role ?? obj.role ?? '').toLowerCase()
  if (role === 'user' || role === 'system' || role === 'tool') return false
  const explicitFinal = msg?.isFinal ?? msg?.is_final ?? obj.isFinal ?? obj.is_final ?? out.isFinal ?? out.is_final
  if (explicitFinal === false || msg?.streaming === true || obj.streaming === true) return false
  if (explicitFinal === true) return true
  const text = extractMessageText(obj, out)
  if (typeof text === 'string') return true
  return classifyThreadStatus(obj, out) !== 'completed'
}

export function formatWakeMessage(task, { status, summary }) {
  const kindLabel = task.kind === 'herdr' ? 'Herdr 编程线程' : 'Alma 对话线程'
  const target = task.kind === 'herdr' ? (task.pane || '未知 pane') : (task.thread_id || '未知 thread_id')
  const isPaneReused = status === 'cancelled' && typeof summary === 'string' && summary.includes('已被其他会话复用')
  const actionHint = task.kind === 'herdr'
    ? (isPaneReused
        ? '原终端会话已关闭且终端号已被其他会话复用，请勿读取该终端号当前输出，也不要向其发送指令；请重新创建终端或请示用户。'
        : status === 'awaiting_input'
          ? `该编码线程正在等待交互确认或输入，请先用 alma_herdr_read(pane="${target}") 查看屏幕提示，再决定用 alma_herdr_answer / alma_herdr_send 继续或请示用户。`
          : `请调用 alma_herdr_read(pane="${target}") 核验完整输出与检查结果，再向用户汇报或继续调度。`)
    : `请调用 alma_thread_read(thread_id="${target}") 核验完整回复，再向用户汇报或继续调度。`
  const lines = [
    '[Alma 任务状态回调]',
    `- task_id: ${task.task_id}`,
    `- 类型: ${kindLabel}`,
    `- 目标: ${target}`,
    `- 状态: ${status}`,
    `- 轮次: ${task.round ?? 1}`,
    `- 建议动作: ${actionHint}`,
  ]
  const clean = sanitizeSummary(summary, 900)
  if (clean) {
    lines.push('- 摘要片段:', clean)
  }
  return lines.join('\n')
}

export class McpCompletionWatcher {
  #disposed = false
  #hookDisposables = []
  #pollTimer = null
  #wakeTimer = null
  #polling = false
  #waking = false
  #consecutivePollErrors = 0
  #earlyThreadEvents = []
  #consumedKeys = new Set()

  constructor({
    mcpStore,
    runner,
    bridge,
    mirror = null,
    context = null,
    enabled = true,
    isMainChatBusy = () => false,
    pollIntervalMs = 5000,
    retryBaseMs = 2000,
    retryMaxMs = 60_000,
    readLines = 40,
    now = Date.now,
    logger = null,
    onChange = () => {},
  }) {
    if (!mcpStore) throw new TypeError('mcpStore is required')
    this.mcpStore = mcpStore
    this.runner = runner
    this.bridge = bridge
    this.mirror = mirror
    this.context = context
    this.enabled = enabled !== false
    this.isMainChatBusy = typeof isMainChatBusy === 'function' ? isMainChatBusy : () => false
    this.pollIntervalMs = Math.max(50, Number(pollIntervalMs) || 5000)
    this.retryBaseMs = Math.max(20, Number(retryBaseMs) || 2000)
    this.retryMaxMs = Math.max(this.retryBaseMs, Number(retryMaxMs) || 60_000)
    this.readLines = Math.max(10, Number(readLines) || 40)
    this.now = now
    this.logger = logger
    this.onChange = onChange
  }

  setEnabled(value) {
    this.enabled = value !== false
    if (!this.enabled) {
      this.#stopTimers()
      this.#earlyThreadEvents.length = 0
    } else if (!this.#disposed) {
      void this.#syncPoller()
      void this.#scheduleWakeDrain(0)
    }
    this.onChange()
  }

  async start() {
    this.#disposed = false
    if (this.context?.events?.on) {
      this.#listen('chat.message.didReceive', (input, output) => this.#onThreadEvent(input, output, 'didReceive'))
      this.#listen('chat.subagent.didComplete', (input, output) => this.#onThreadEvent(input, output, 'subagent'))
    }
    if (this.bridge?.on) {
      this.bridge.on('connection', this.#onBridgeConnection)
      this.#hookDisposables.push(() => this.bridge.off?.('connection', this.#onBridgeConnection))
    }
    if (this.enabled) {
      try {
        await this.#recoverOnStart()
      } catch {
        this.logger?.warn?.('Muse MCP watcher recovery skipped')
      }
    }
    return this
  }

  #listen(name, handler) {
    const disposable = this.context.events.on(name, (input, output) => {
      if (this.#disposed || !this.enabled) return
      return Promise.resolve(handler(input, output)).catch(() => {
        this.logger?.warn?.(`Muse MCP watcher failed handling ${name}`)
      })
    })
    if (typeof disposable === 'function') this.#hookDisposables.push(disposable)
    else if (disposable?.dispose) this.#hookDisposables.push(() => disposable.dispose())
  }

  onMainChatIdle() {
    if (this.#disposed || !this.enabled) return
    void this.#scheduleWakeDrain(0, { force: true })
  }

  #onBridgeConnection = ({ state } = {}) => {
    if (this.#disposed || !this.enabled) return
    if (state === 'online' || this.bridge?.connectionState === 'online') {
      void this.#scheduleWakeDrain(0, { force: true })
    }
  }

  async #recoverOnStart() {
    await this.mcpStore.transaction(state => {
      const nowIso = new Date(this.now()).toISOString()
      for (const task of Object.values(state.watchedTasks)) {
        if (task.status === 'reserved') {
          task.dispatch_uncertain = true
          task.status = task.pane || task.thread_id ? 'watching' : 'unknown_outcome'
          task.updated_at = nowIso
        }
        // A wake interrupted mid-send may already have reached Muse; never blindly duplicate it.
        if (task.wake_status === 'sending') {
          task.wake_status = 'uncertain'
          task.last_notified_round = task.round ?? 1
          task.updated_at = nowIso
        }
      }
    })
    await this.#syncPoller()
    await this.#scheduleWakeDrain(0)
  }

  async reserveTask(task) {
    const nowMs = this.now()
    const enriched = {
      ...task,
      reserved_at_ms: nowMs,
      min_event_time_ms: nowMs,
      seen_working: false,
      existedBeforeDispatch: Boolean(task.pane || task.thread_id),
    }
    if (task.kind === 'herdr' && this.runner) {
      enriched.baseline = await this.#captureHerdrBaseline(task.pane || null)
      enriched.pane_session_id = task.pane ? (enriched.baseline?.sessionId ?? null) : null
    }
    // Atomically supersede any older active watch or pending wake for the same target.
    const saved = await this.mcpStore.reserveTask(enriched, { supersedeTarget: true })
    this.onChange()
    return saved
  }

  async bindTask(taskId, patch = {}) {
    const bound = await this.mcpStore.bindTask(taskId, {
      ...patch,
      bound_at_ms: this.now(),
    }, { supersedeTarget: true })
    if (!bound) return null
    if (bound.status === 'watching') {
      if (bound.kind === 'thread' && bound.thread_id) {
        await this.#replayBufferedThreadEvents(bound)
      }
      if (bound.kind === 'herdr') {
        await this.#syncPoller()
      }
    }
    this.onChange()
    return bound
  }

  async releaseTask(taskId, status = 'dispatch_failed') {
    const updated = await this.mcpStore.releaseTask(taskId, status)
    await this.#syncPoller()
    this.onChange()
    return updated
  }

  listTasks(filterId) {
    return this.mcpStore.listTasks(filterId)
  }

  async cancelWatch(taskId) {
    const outcome = await this.mcpStore.cancelWatch(taskId)
    if (outcome.found) {
      await this.mcpStore.transaction(state => {
        const record = state.watchedTasks[taskId]
        if (record && record.wake_status === 'pending') {
          record.wake_status = 'cancelled'
          record.updated_at = new Date(this.now()).toISOString()
        }
      })
    }
    await this.#syncPoller()
    this.onChange()
    return outcome
  }

  async #captureHerdrBaseline(pane) {
    try {
      const chats = await this.runner(['herdr', 'chats'], { timeoutMs: 8000 })
      const rows = parseHerdrChats(chats?.stdout ?? '')
      const paneIds = rows.map(row => row.pane)
      const paneSessions = {}
      for (const row of rows) {
        if (row.sessionId) paneSessions[row.pane] = row.sessionId
      }
      if (!pane) {
        return {
          existed: false,
          status: null,
          sleeping: false,
          sessionId: null,
          tabId: null,
          paneIds,
          paneSessions,
          outputHash: null,
        }
      }
      const row = rows.find(item => item.pane === pane)
      let outputHash = null
      try {
        const read = await this.runner(['herdr', 'read', '--pane', pane, '--lines', String(this.readLines)], { timeoutMs: 8000 })
        outputHash = hashText(stripAnsi(read?.stdout ?? ''))
      } catch {}
      return {
        existed: Boolean(row),
        status: row?.status ?? null,
        sleeping: row?.sleeping === true,
        sessionId: row?.sessionId ?? null,
        tabId: row?.tabId ?? row?.tab_id ?? null,
        paneIds,
        paneSessions,
        outputHash,
      }
    } catch {
      return {
        existed: Boolean(pane),
        status: null,
        sleeping: false,
        sessionId: null,
        tabId: null,
        paneIds: [],
        paneSessions: {},
        outputHash: null,
      }
    }
  }

  async #onThreadEvent(input, output, source) {
    if (isMuseChatTarget(input) || isMuseChatTarget(output)) return
    if (source === 'didReceive' && !isFinalThreadOutcome(input, output)) return
    const threadId = extractThreadId(input, output)
    if (!threadId) return

    const nowMs = this.now()
    const obj = input && typeof input === 'object' ? input : {}
    const msg = obj.message ?? output?.message ?? {}
    const eventId = msg.id ?? obj.eventId ?? obj.messageId ?? obj.runId ?? null
    const status = classifyThreadStatus(input, output)
    const summary = extractMessageText(input, output) ?? extractErrorText(input, output) ?? ''
    const eventKey = eventId ? `${source}:${threadId}:${eventId}:${status}` : null
    const eventTimeMs = parseTimestampMs(obj.timestamp ?? obj.createdAt ?? msg.createdAt ?? msg.timestamp)

    if (eventKey && this.#consumedKeys.has(eventKey)) return

    const meta = { threadId, source, status, summary, eventKey, eventTimeMs, receivedAtMs: nowMs }
    const tasks = await this.mcpStore.listTasks()
    const matching = tasks
      .filter(task => task.kind === 'thread' && task.status === 'watching' && task.thread_id === threadId)
      .sort((a, b) => (a.min_event_time_ms ?? 0) - (b.min_event_time_ms ?? 0))

    if (matching.length > 0) {
      for (const task of matching) {
        if (this.#isHistoricalEvent(meta, task)) continue
        await this.#completeAndEnqueueWake(task, status, summary, eventKey)
        return
      }
      return
    }

    // Buffer briefly only if a thread dispatch is currently in 'reserved' state awaiting thread_id.
    const hasReservedThread = tasks.some(task => task.kind === 'thread' && task.status === 'reserved')
    if (hasReservedThread) {
      this.#pruneEarlyBuffer(nowMs)
      this.#earlyThreadEvents.push(meta)
      if (this.#earlyThreadEvents.length > MAX_BUFFERED_EVENTS) this.#earlyThreadEvents.shift()
    }
  }

  #pruneEarlyBuffer(nowMs) {
    this.#earlyThreadEvents = this.#earlyThreadEvents.filter(item => nowMs - item.receivedAtMs < EVENT_BUFFER_TTL_MS)
  }

  async #replayBufferedThreadEvents(task) {
    this.#pruneEarlyBuffer(this.now())
    const idx = this.#earlyThreadEvents.findIndex(item => item.threadId === task.thread_id && !this.#isHistoricalEvent(item, task))
    if (idx === -1) return
    const [meta] = this.#earlyThreadEvents.splice(idx, 1)
    await this.#completeAndEnqueueWake(task, meta.status, meta.summary, meta.eventKey)
  }

  #isHistoricalEvent(meta, task) {
    if (meta.eventKey && this.#consumedKeys.has(meta.eventKey)) return true
    const minMs = typeof task.min_event_time_ms === 'number' ? task.min_event_time_ms : null
    if (minMs !== null) {
      if (meta.eventTimeMs !== null && meta.eventTimeMs < minMs - 1000) return true
      if (meta.receivedAtMs < minMs) return true
    }
    return false
  }

  async #completeAndEnqueueWake(task, status, summary, eventKey = null) {
    if (eventKey) {
      this.#consumedKeys.add(eventKey)
      if (this.#consumedKeys.size > 512) this.#consumedKeys.delete(this.#consumedKeys.values().next().value)
    }
    const outcome = TERMINAL_OUTCOMES.has(status) ? status : 'completed'
    const cleanSummary = sanitizeSummary(summary, 900)
    const wakeMessage = formatWakeMessage(task, { status: outcome, summary: cleanSummary })
    let shouldWake = false

    await this.mcpStore.transaction(state => {
      const current = state.watchedTasks[task.task_id]
      if (!current || !ACTIVE_WATCH_STATUSES.has(current.status)) return
      const round = current.round ?? 1
      if (Number.isInteger(current.last_notified_round) && current.last_notified_round >= round) {
        current.status = outcome
        current.updated_at = new Date(this.now()).toISOString()
        return
      }
      const nowMs = this.now()
      current.status = outcome
      current.outcome_status = outcome
      if (current.kind === 'herdr' || task.kind === 'herdr') {
        const lastSessionId = current.pane_session_id ?? task.pane_session_id
          ?? current.baseline?.sessionId ?? task.baseline?.sessionId ?? null
        if (lastSessionId) current.last_pane_session_id = lastSessionId
      }
      current.summary = cleanSummary
      current.completed_at = new Date(nowMs).toISOString()
      current.updated_at = current.completed_at
      current.wake_status = 'pending'
      current.wake_payload = wakeMessage
      current.wake_attempts = 0
      current.next_wake_at = nowMs
      shouldWake = true
    })

    await this.#syncPoller()
    this.onChange()
    if (shouldWake && this.enabled && !this.#disposed) {
      await this.#drainPendingWakes()
    }
  }

  async #syncPoller() {
    if (this.#disposed || !this.enabled || !this.runner) {
      this.#clearPollTimer()
      return
    }
    const tasks = await this.mcpStore.listTasks()
    const hasHerdrWatches = tasks.some(task => task.kind === 'herdr' && task.status === 'watching' && task.pane)
    if (!hasHerdrWatches) {
      this.#consecutivePollErrors = 0
      this.#clearPollTimer()
      return
    }
    if (!this.#pollTimer) {
      const delayMs = this.#consecutivePollErrors > 0
        ? Math.min(this.retryMaxMs, this.pollIntervalMs * (2 ** Math.min(this.#consecutivePollErrors, 4)))
        : this.pollIntervalMs
      this.#pollTimer = setTimeout(() => {
        this.#pollTimer = null
        void this.pollHerdrOnce()
      }, delayMs)
      this.#pollTimer.unref?.()
    }
  }

  async pollHerdrOnce() {
    if (this.#disposed || !this.enabled || !this.runner || this.#polling) return
    this.#polling = true
    try {
      const allTasks = await this.mcpStore.listTasks()
      const tasks = allTasks
        .filter(task => task.kind === 'herdr' && task.status === 'watching' && task.pane)
      if (!tasks.length) return

      let chatsOutput
      try {
        const res = await this.runner(['herdr', 'chats'], { timeoutMs: 10000 })
        if (res?.code && res.code !== 0) throw new Error(res.stderr || `herdr chats exited ${res.code}`)
        chatsOutput = res?.stdout ?? ''
        this.#consecutivePollErrors = 0
      } catch {
        this.#consecutivePollErrors += 1
        this.logger?.warn?.('Muse MCP watcher failed to poll herdr chats')
        return
      }

      const rows = parseHerdrChats(chatsOutput)
      const byPane = new Map(rows.map(row => [row.pane, row]))

      for (const task of tasks) {
        const row = byPane.get(task.pane)
        if (!row) continue

        const rowSessionId = row.sessionId ?? null
        const existedBefore = Boolean(task.existedBeforeDispatch)
        const lockedSessionId = task.pane_session_id
          ?? (existedBefore ? (task.baseline?.sessionId ?? null) : null)

        // Pane-ID reuse: a locked identity now points at a different session.
        // Never read that pane: its output belongs to another session/project.
        if (lockedSessionId && rowSessionId && rowSessionId !== lockedSessionId) {
          await this.#completeAndEnqueueWake(task, 'cancelled', PANE_REUSED_SUMMARY)
          continue
        }

        if (!existedBefore && rowSessionId) {
          const staleSessionIds = new Set()
          const preDispatchSessionId = task.baseline?.paneSessions?.[task.pane]
          if (preDispatchSessionId) staleSessionIds.add(preDispatchSessionId)
          if (typeof task.baseline?.sessionId === 'string' && task.baseline.sessionId) {
            staleSessionIds.add(task.baseline.sessionId)
          }
          for (const other of allTasks) {
            if (other.task_id === task.task_id) continue
            if (other.kind !== 'herdr' || other.pane !== task.pane) continue
            if (!TERMINAL_OUTCOMES.has(other.status) && other.status !== 'superseded') continue
            const previousSessionId = other.last_pane_session_id
              ?? other.lastPaneIdentity?.sessionId ?? other.pane_session_id ?? null
            if (previousSessionId) staleSessionIds.add(previousSessionId)
          }
          if (staleSessionIds.has(rowSessionId)) continue
          if (!lockedSessionId) {
            await this.mcpStore.bindTask(task.task_id, { pane_session_id: rowSessionId })
            task.pane_session_id = rowSessionId
          }
        } else if (rowSessionId && !task.pane_session_id) {
          const sessionToLock = lockedSessionId ?? rowSessionId
          await this.mcpStore.bindTask(task.task_id, { pane_session_id: sessionToLock })
          task.pane_session_id = sessionToLock
        }

        if (!row.status) continue

        if (row.status === 'working') {
          if (!task.seen_working) {
            await this.mcpStore.bindTask(task.task_id, { seen_working: true })
            task.seen_working = true
          }
          continue
        }

        // Determine whether this non-working status reflects completion of THIS round or stale pre-start state.
        let finished = false
        let rawOutput = null
        if (task.seen_working) {
          finished = true
        } else if (row.status === 'idle' && row.sleeping === true) {
          // Sleeping idle before ever working: keep watching. For an existing
          // pane, only an output-hash change signals a fast turn that already
          // completed and went back to sleep between poll ticks.
          if (existedBefore && task.baseline?.outputHash) {
            rawOutput = await this.#readHerdrTail(task.pane)
            if (rawOutput !== null && hashText(stripAnsi(rawOutput)) !== task.baseline.outputHash) {
              finished = true
            }
          }
        } else if (NON_STALE_IMMEDIATE_STATUSES.has(row.status)) {
          if (!task.existedBeforeDispatch || task.baseline?.status !== row.status) {
            finished = true
          }
        } else if (row.status === 'idle' && task.existedBeforeDispatch && task.baseline?.outputHash) {
          // Existing pane stayed idle between poll ticks: check if pane output hash changed.
          rawOutput = await this.#readHerdrTail(task.pane)
          if (rawOutput !== null && hashText(stripAnsi(rawOutput)) !== task.baseline.outputHash) {
            finished = true
          }
        }

        if (!finished) continue

        if (rawOutput === null) rawOutput = await this.#readHerdrTail(task.pane)
        const outcome = mapHerdrToOutcome(row.status)
        await this.#completeAndEnqueueWake(task, outcome, rawOutput ?? '')
      }
    } finally {
      this.#polling = false
      await this.#syncPoller()
    }
  }

  async #readHerdrTail(pane) {
    try {
      const res = await this.runner(['herdr', 'read', '--pane', pane, '--lines', String(this.readLines)], { timeoutMs: 10000 })
      if (res?.code && res.code !== 0) return null
      return res?.stdout ?? ''
    } catch {
      return null
    }
  }

  async #scheduleWakeDrain(delayMs, { force = false } = {}) {
    if (this.#disposed || !this.enabled) return
    if (delayMs <= 0) {
      this.#clearWakeTimer()
      await this.#drainPendingWakes({ force })
      return
    }
    if (this.#wakeTimer) return
    this.#wakeTimer = setTimeout(() => {
      this.#wakeTimer = null
      void this.#drainPendingWakes({ force: false })
    }, delayMs)
    this.#wakeTimer.unref?.()
  }

  async #drainPendingWakes({ force = false } = {}) {
    if (this.#disposed || !this.enabled || !this.bridge || this.#waking) return
    this.#waking = true
    try {
      const tasks = (await this.mcpStore.listTasks())
        .filter(task => task.wake_status === 'pending' && typeof task.wake_payload === 'string' && task.wake_payload)
        .sort((a, b) => (a.next_wake_at ?? 0) - (b.next_wake_at ?? 0))

      if (!tasks.length) return

      const nowMs = this.now()
      let nextDelay = null

      for (const task of tasks) {
        if (this.#disposed || !this.enabled) break
        const dueAt = Number(task.next_wake_at ?? 0)
        if (!force && dueAt > nowMs) {
          nextDelay = nextDelay === null ? dueAt - nowMs : Math.min(nextDelay, dueAt - nowMs)
          continue
        }

        // Wait cleanly if an interactive user turn on Muse main session is currently in flight.
        if (this.isMainChatBusy()) {
          nextDelay = nextDelay === null ? this.retryBaseMs : Math.min(nextDelay, this.retryBaseMs)
          continue
        }

        // If bridge is offline, try lightweight reconnect once; otherwise defer until 'connection' online event.
        if (this.bridge.connectionState !== 'online') {
          let reconnected = false
          if (typeof this.bridge.ensureConnected === 'function') {
            try {
              reconnected = Boolean(await this.bridge.ensureConnected({ timeoutMs: 8000 }))
            } catch {}
          }
          if (this.#disposed || !this.enabled) break
          if (this.isMainChatBusy()) {
            nextDelay = nextDelay === null ? this.retryBaseMs : Math.min(nextDelay, this.retryBaseMs)
            continue
          }
          if (!reconnected && this.bridge.connectionState !== 'online') {
            const delay = await this.#markWakeRetry(task.task_id, 'bridge_offline')
            if (delay !== null) nextDelay = nextDelay === null ? delay : Math.min(nextDelay, delay)
            continue
          }
        }

        // Atomically claim pending -> sending right before network send to guard cancel/supersede/disable races.
        let claimedPayload = null
        await this.mcpStore.transaction(state => {
          const current = state.watchedTasks[task.task_id]
          if (!current || current.wake_status !== 'pending') return
          // A user-cancelled watch must never wake; a terminal 'cancelled'
          // outcome (e.g. pane-ID reuse) carries a pending wake that must send.
          if (current.status === 'cancelled' && current.outcome_status !== 'cancelled') return
          const round = current.round ?? 1
          if (Number.isInteger(current.last_notified_round) && current.last_notified_round >= round) {
            current.wake_status = 'sent'
            return
          }
          current.wake_status = 'sending'
          current.updated_at = new Date(this.now()).toISOString()
          claimedPayload = current.wake_payload
        })
        if (!claimedPayload || this.#disposed || !this.enabled) continue

        // Suppress mirroring of the synthetic wake-up prompt as a user bubble in Alma.
        this.mirror?.noteLocalSend({ sessionId: null, text: claimedPayload })

        try {
          await this.bridge.send({ text: claimedPayload, sessionId: null })
          await this.mcpStore.transaction(state => {
            const current = state.watchedTasks[task.task_id]
            if (!current) return
            current.last_notified_round = current.round ?? 1
            current.wake_status = 'sent'
            current.wake_sent_at = new Date(this.now()).toISOString()
            current.updated_at = current.wake_sent_at
          })
          this.onChange()
        } catch (error) {
          if (isRetryableSendError(error)) {
            const delay = await this.#markWakeRetry(task.task_id, 'send_transport_error', { fromSending: true })
            if (delay !== null) nextDelay = nextDelay === null ? delay : Math.min(nextDelay, delay)
          } else {
            // Ambiguous failure (e.g. timeout): message may already have reached Muse; never blindly duplicate.
            await this.mcpStore.transaction(state => {
              const current = state.watchedTasks[task.task_id]
              if (!current) return
              current.last_notified_round = current.round ?? 1
              current.wake_status = 'uncertain'
              current.wake_last_error = 'ambiguous_send_error'
              current.updated_at = new Date(this.now()).toISOString()
            })
            this.onChange()
          }
        }
      }

      if (nextDelay !== null && !this.#disposed && this.enabled) {
        await this.#scheduleWakeDrain(Math.max(20, nextDelay))
      }
    } finally {
      this.#waking = false
    }
  }

  async #markWakeRetry(taskId, reason, { fromSending = false } = {}) {
    let delay = null
    await this.mcpStore.transaction(state => {
      const current = state.watchedTasks[taskId]
      if (!current) return
      if (fromSending ? current.wake_status !== 'sending' : current.wake_status !== 'pending') return
      const attempts = (current.wake_attempts ?? 0) + 1
      current.wake_attempts = attempts
      current.wake_last_error = reason
      const nowMs = this.now()
      current.updated_at = new Date(nowMs).toISOString()
      if (attempts >= MAX_WAKE_ATTEMPTS) {
        current.wake_status = 'failed'
        return
      }
      current.wake_status = 'pending'
      delay = Math.min(this.retryMaxMs, this.retryBaseMs * (2 ** Math.min(attempts - 1, 5)))
      current.next_wake_at = nowMs + delay
    })
    return delay
  }

  #clearPollTimer() {
    if (this.#pollTimer) {
      clearTimeout(this.#pollTimer)
      this.#pollTimer = null
    }
  }

  #clearWakeTimer() {
    if (this.#wakeTimer) {
      clearTimeout(this.#wakeTimer)
      this.#wakeTimer = null
    }
  }

  #stopTimers() {
    this.#clearPollTimer()
    this.#clearWakeTimer()
  }

  dispose() {
    this.#disposed = true
    this.#stopTimers()
    this.#earlyThreadEvents.length = 0
    for (const cleanup of this.#hookDisposables.splice(0)) {
      try { cleanup() } catch {}
    }
  }
}
