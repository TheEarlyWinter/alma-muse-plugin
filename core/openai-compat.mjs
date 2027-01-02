import { randomUUID, timingSafeEqual } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { relayMedia } from './alma-cli.mjs'
import { buildAskUserQuestionArgs, buildUploadedAttachmentPrompt, extractInboundAttachments,
  extractPendingChoiceGroups, extractReplyQuote, formatMuseExtras, hasHatchWidgetMarker,
  resolveChoiceReply, stripHatchWidgetMarkers } from './media-format.mjs'
import { randomToken, resolveSessionKey } from './state.mjs'

const AUTH = 'Muse 的 Cookie 已过期。请更新 ~/.config/muse-cli/cookies.txt，再在控制面板点击「重新连接」或执行 Muse: Reconnect gateway。'
const OFFLINE = '> [Muse 通道提示] Muse 连接持续离线，请检查 muse-cli 和网络后，在控制面板点击「重新连接」；若消息已送达云端，恢复后回复会自动补推。'
const TIMEOUT = '等待 Muse 回复超时，请稍后到 muse.ai 查看。'
const ASK_TOOL = 'AskUserQuestion'
const TOOL_CALL_TTL_MS = 15 * 60 * 1000
const MAX_PENDING_TOOL_CALLS = 256
const channelNote = text => `> [Muse 通道提示] ${text}`
// A 20 MiB image takes ~27 MiB as a data URL, before the Alma envelope.
const MAX_BODY = 32 * 1024 * 1024
const CONTEXT_START = '[Context: <reminder>Authoritative Local DateTime: '
const SENT_AT = /(?:^|\r?\n)\[Message sent-at: (\d{4}-\d\d-\d\d[^\r\n\]]{1,240})\](?:\r?\n|$)/
const TIME_HINT = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?: (?:Mon|Tue|Wed|Thu|Fri|Sat|Sun))?(?: \([^()\r\n\]]+\))?/
const ATTACHMENT_LINE = /^\[Attachment saved: "[^"\r\n]+" \([^\r\n]+\) from the user is at [^\r\n]+ put this path in the task\.\]$/

function endsWithAttachment(text) {
  return ATTACHMENT_LINE.test(text.slice(text.lastIndexOf('\n') + 1))
}

function textPart(part) {
  if (typeof part === 'string') return part
  if (typeof part?.text === 'string' && [undefined, 'text', 'input_text'].includes(part.type)) return part.text
}

function almaPrefix(text, parts) {
  const context = text.startsWith(CONTEXT_START)
  if (!context && !text.startsWith('[Message sent-at: ')) return
  const boundary = SENT_AT.exec(text)
  if (!boundary || (!context && boundary.index !== 0)) return
  let local
  if (context) {
    const prefix = text.slice(0, boundary.index).trimEnd()
    // A single newline is only a separator if the SDK supplied separate parts.
    const splitMemory = parts[0].endsWith(']') && /^## Relevant Memories\r?\n/.test(parts[1])
    const memory = (splitMemory || /\]\r?\n\r?\n## Relevant Memories\r?\n/.test(prefix)) &&
      prefix.endsWith('the other context stores you can search.')
    if (!prefix.includes('</reminder>') || (!prefix.endsWith(']') && !memory)) return
    local = TIME_HINT.exec(prefix.slice(CONTEXT_START.length))?.[0]
  }
  return { end: boundary.index + boundary[0].length, timestamp: local ?? TIME_HINT.exec(boundary[1])?.[0] }
}

// The request handler enables this only after consuming an origin ticket.
// Neither the thread ID nor any other field printed in the text is trusted for routing.
export function cleanAlmaUserText(rawText, { cleanContext = true, keepTimestampHint = false } = {}) {
  const parts = Array.isArray(rawText) ? rawText.map(textPart).filter(t => t !== undefined) : [String(rawText ?? '')]
  const text = parts.join('\n')
  if (cleanContext === false) return text
  const prefix = almaPrefix(text, parts)
  let body = text.slice(prefix?.end ?? 0).trimEnd()
  if (!prefix && !endsWithAttachment(body)) return text
  // A hint can also be the only text part, even without a Context envelope.
  while (endsWithAttachment(body)) body = body.slice(0, body.lastIndexOf('\n') + 1).trimEnd()
  body = body.trimStart()
  return body && keepTimestampHint === true && prefix?.timestamp
    ? `[时间: ${prefix.timestamp}]\n${body}`
    : body
}

// muse-cli 0.3.44 keeps a completed reply in draft while product links
// resolve. SSE cannot retract a placeholder, even when split across appends.
function stableDraft(text) {
  const index = text.search(/\bproduct\b|\b(?:p|pr|pro|prod|produ|produc)$/)
  return index < 0 ? text : text.slice(0, index).trimEnd()
}

export function sliceForSmoothStream(text) {
  if (text.length <= 80) return [text]
  const chars = Array.from(text)
  const size = Math.max(24, Math.ceil(chars.length / Math.min(18, Math.max(4, Math.ceil(chars.length / 40)))))
  const slices = []
  for (let i = 0; i < chars.length; i += size) slices.push(chars.slice(i, i + size).join(''))
  return slices
}

function pendingOptions(choices) {
  return extractPendingChoiceGroups(choices).flatMap(g => g.options)
}

function hasAskUserQuestionTool(body) {
  const choice = body?.tool_choice
  if (choice === 'none') return false
  if (choice && typeof choice === 'object') {
    const forced = choice.function?.name ?? choice.name
    if (forced && forced !== ASK_TOOL) return false
  }
  return Array.isArray(body?.tools) && body.tools.some(tool => (tool?.function?.name ?? tool?.name) === ASK_TOOL)
}

function toolMessageText(message) {
  if (typeof message?.content === 'string') return message.content
  if (Array.isArray(message?.content)) return message.content.map(textPart).filter(t => t !== undefined).join('\n')
  return ''
}

function parseAskUserQuestionResult(message, pending) {
  const raw = toolMessageText(message).trim()
  if (!raw) return { skipped: true, noWindow: false, text: '' }
  let parsed
  try { parsed = JSON.parse(raw) } catch { return { skipped: false, noWindow: false, text: raw } }
  if (!parsed || typeof parsed !== 'object') return { skipped: true, noWindow: false, text: '' }
  const msg = typeof parsed.message === 'string' ? parsed.message : ''
  const noWindow = /no interactive window/i.test(msg)
  const answers = parsed.answers && typeof parsed.answers === 'object' ? parsed.answers : {}
  const picked = []
  for (const q of pending?.questions ?? []) {
    const val = answers[q.question]
    if (typeof val === 'string' && val.trim()) picked.push(val.trim())
  }
  if (!picked.length) {
    for (const val of Object.values(answers)) {
      if (typeof val === 'string' && val.trim()) picked.push(val.trim())
    }
  }
  if (parsed.skipped === true || !picked.length) return { skipped: true, noWindow, text: '' }
  return { skipped: false, noWindow: false, text: picked.join('\n') }
}

function formatFallbackOptions(options) {
  return options.map((text, i) => `${i + 1}. ${text}`).join('\n')
}

const contentParts = user => Array.isArray(user?.content) ? user.content : [user?.content]

export function lastUserText(messages, options) {
  const user = messages.findLast(m => m?.role === 'user')
  return userBody(user, contentParts(user), options)
}

function userBody(user, parts, { cleanContext = false, keepTimestampHint = false } = {}) {
  let media = Boolean(user?.attachments?.length) || parts.some(p => p && textPart(p) === undefined)
  if (cleanContext && !media) {
    // Some Alma requests contain only a saved-path hint, with no media part.
    const last = parts.findLast(p => textPart(p)?.trimEnd())
    media = endsWithAttachment(textPart(last)?.trimEnd() ?? '')
  }
  const text = cleanAlmaUserText(parts, { cleanContext, keepTimestampHint })
  return { text: text.trim(), media }
}

export function json(res, status, body) {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function authorized(header, key) {
  const input = Buffer.from(String(header ?? ''))
  const expected = Buffer.from(`Bearer ${key}`)
  return Boolean(key) && input.length === expected.length && timingSafeEqual(input, expected)
}

async function readBody(req) {
  const buffers = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > MAX_BODY) throw new RangeError('Request body too large')
    buffers.push(bytes)
  }
  const body = JSON.parse(Buffer.concat(buffers).toString('utf8'))
  if (!Array.isArray(body?.messages)) throw new TypeError('Missing messages')
  return body
}

// Node 20.0–20.2 do not have AbortSignal.any. Detach the parent listener
// explicitly when a turn (or its shorter reconnect attempt) finishes.
function withDeadline(parent, ms) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  if (parent.aborted) cancel()
  else parent.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(cancel, ms)
  return { signal: controller.signal, abort: cancel, dispose() {
    clearTimeout(timer)
    parent.removeEventListener('abort', cancel)
  } }
}

function cancellable(task, signal) {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
    Promise.resolve(task).then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

// Only numeric measurements and routing metadata belong in a telemetry record.
// In particular, don't spread the turn, the outbound request or any RPC results.
class TurnTiming {
  #enqueued = performance.now()
  session_key = resolveSessionKey(null)
  queue_wait_ms = 0
  upload_ms = 0
  send_rpc_ms = 0
  first_draft_ms = null
  first_body_ms = null
  download_ms = 0

  elapsed() { return performance.now() - this.#enqueued }
  async measure(field, task) {
    const start = performance.now()
    try { return await task() }
    finally { this[field] += performance.now() - start }
  }
}

// Output is serialized separately from bridge events so slicing cannot reorder
// drafts or make a fast idle event truncate a long response.
class Completion {
  #queue = Promise.resolve()
  #text = ''
  #timer
  constructor(res, stream, signal, smooth, keepAliveMs) {
    Object.assign(this, { res, stream, signal, smooth })
    this.meta = { id: `chatcmpl-${randomUUID()}`, model: 'muse', created: Math.floor(Date.now() / 1000) }
    if (stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' })
      this.chunk({ role: 'assistant' })
      this.#timer = setInterval(() => this.write(': keepalive\n\n'), keepAliveMs)
    }
  }
  get hasText() { return this.#text.length > 0 }
  write(data) {
    if (!this.signal.aborted && !this.res.writableEnded && !this.res.destroyed) this.res.write(data)
  }
  chunk(delta, finish_reason = null) {
    const frame = { ...this.meta, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] }
    this.write(`data: ${JSON.stringify(frame)}\n\n`)
  }
  add(text, onFirstChunk) {
    if (!text || this.signal.aborted) return
    this.#text += text
    if (!this.stream) return onFirstChunk?.()
    this.#queue = this.#queue.then(async () => {
      const slices = this.smooth ? sliceForSmoothStream(text) : [text]
      for (const [i, content] of slices.entries()) {
        if (this.signal.aborted) return
        if (i) await sleep(12, null, { signal: this.signal })
        this.chunk({ content })
        if (i === 0) onFirstChunk?.()
      }
    }).catch(() => {})
  }
  note(text) { if (text) this.add((this.#text ? '\n\n' : '') + text) }
  async finish(toolCall = null) {
    await this.#queue
    if (this.signal.aborted || this.res.destroyed || this.res.writableEnded) return
    if (toolCall) {
      const encoded = JSON.stringify(toolCall.args)
      if (!this.stream) {
        return json(this.res, 200, { ...this.meta, object: 'chat.completion', choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: this.#text || null,
            tool_calls: [{ id: toolCall.id, type: 'function', function: { name: toolCall.name, arguments: encoded } }],
          },
          finish_reason: 'tool_calls',
        }] })
      }
      this.chunk({
        tool_calls: [{ index: 0, id: toolCall.id, type: 'function', function: { name: toolCall.name, arguments: encoded } }],
      })
      this.chunk({}, 'tool_calls')
      this.res.end('data: [DONE]\n\n')
      return
    }
    if (!this.stream) return json(this.res, 200, { ...this.meta, object: 'chat.completion', choices: [
      { index: 0, message: { role: 'assistant', content: this.#text }, finish_reason: 'stop' },
    ] })
    this.chunk({}, 'stop')
    this.res.end('data: [DONE]\n\n')
  }
  dispose() { clearInterval(this.#timer) }
}

export class OpenAICompatServer {
  #tail = Promise.resolve()
  #clients = new Set()
  #closed = false
  #activeTurn
  #lastChoices = new Map()
  #recentMessages = new Map()
  #pendingToolCalls = new Map()
  activity = { phase: 'idle' }

  constructor({ bridge, stateStore, origins, runner, downloadDir, localApiKey = randomToken(),
    telemetry = null, mirror = null, choiceReplyMapping = true, discoverDmThreadId = null, getThreadTitle = null,
    replyTimeoutSec = 180, smoothStream = true, cleanContext = true, keepTimestampHint = false,
    uploadMedia = true, museWebUrl = 'https://muse.ai', allowedAttachmentRoots,
    downloadMedia = true, settleMs = 1300, keepAliveMs = 5000, reconnectMs = 25000, offlineGraceMs = 20000,
    widgetRetryDelayMs = 450, onConsumedSeq, onTurnStart, onTurnComplete, onActivity, logger }) {
    Object.assign(this, { bridge, stateStore, origins, runner, downloadDir, localApiKey, replyTimeoutSec,
      uploadMedia, museWebUrl, allowedAttachmentRoots, telemetry, mirror, choiceReplyMapping, discoverDmThreadId, getThreadTitle,
      smoothStream, cleanContext, keepTimestampHint, downloadMedia, settleMs, keepAliveMs, reconnectMs, offlineGraceMs,
      widgetRetryDelayMs, onConsumedSeq, onTurnStart, onTurnComplete, onActivity, logger })
    // These two listeners must also see history and pushes between turns.
    bridge.on('message', this.#onMessage)
    bridge.on('opened', this.#onOpened)
  }

  rememberChoices(sessionId, { options, messageId = null, at = Date.now() }) {
    if (!Array.isArray(options) || !options.length) return
    const key = resolveSessionKey(sessionId)
    // Some pushes have message_id but no id. A delivery callback may then
    // contain only options. Recover the alias only for one exact option list.
    if (!messageId) {
      const aliases = this.#recentMessages.get(key)?.filter(m => m.pending?.length === options.length &&
        m.pending.every((option, i) => option === options[i]))
      if (aliases?.length === 1) {
        messageId = aliases[0].id
        delete aliases[0].pending
      }
    }
    this.#lastChoices.set(key, { options: [...options], messageId, at })
  }

  #onMessage = data => this.#rememberMessage(data?.session_id, data?.message)
  #onOpened = data => {
    if (!Array.isArray(data?.messages)) return
    const messages = [...data.messages].sort((a, b) => (a?.seq ?? 0) - (b?.seq ?? 0))
    for (const message of messages) this.#rememberMessage(data.session_id, message)
  }

  #rememberMessage(sessionId, message) {
    const id = message?.message_id ?? message?.id
    if (!id || (message.role && message.role !== 'assistant')) return
    const text = typeof message.text === 'string' ? message.text.replaceAll('\r\n', '\n') : ''
    const entry = { id, text }
    if (message.push && !message.id && message.choices?.length) entry.pending = pendingOptions(message.choices)
    if (!text && !entry.pending?.length) return
    const key = resolveSessionKey(sessionId)
    const recent = this.#recentMessages.get(key) ?? []
    const previous = recent.findIndex(m => m.id === id)
    if (previous !== -1) recent.splice(previous, 1)
    recent.push(entry)
    if (recent.length > 64) recent.shift()
    this.#recentMessages.set(key, recent)
  }

  #quotedId(key, quote) {
    const recent = this.#recentMessages.get(key) ?? []
    // Prefer an exact full message. Never guess between two matching IDs.
    const matches = recent.filter(m => m.text.includes(quote))
    if (matches.length === 1) return matches[0].id
    const exact = matches.filter(m => m.text === quote)
    if (exact.length === 1) return exact[0].id
  }

  async #resolveSession(threadId, signal) {
    const { bridge } = this
    if (bridge.sessionRoutingMode !== 'side_chat' || !threadId) return bridge.resolveSessionForThread(threadId)
    let dmThreadId
    try { dmThreadId = await cancellable(this.discoverDmThreadId?.(), signal) ?? null }
    catch {
      signal.throwIfAborted()
      // If DM discovery failed, don't accidentally create a Side Chat for the bot.
      return bridge.resolveSessionForThread(threadId, { autoCreate: false })
    }
    if (threadId === dmThreadId) return null
    const title = this.getThreadTitle?.(threadId)
    return bridge.resolveSessionForThread(threadId, { dmThreadId, title, autoCreate: true })
  }

  async #outbound({ cleanText, attachmentPrompt, timestamp }, sessionId, inReplyTo, signal) {
    const key = resolveSessionKey(sessionId)
    let sendText = cleanText
    const mapped = this.choiceReplyMapping && resolveChoiceReply(sendText, this.#lastChoices.get(key))
    if (mapped?.matched) {
      sendText = mapped.optionText
      inReplyTo ??= mapped.messageId
      this.#lastChoices.delete(key)
    } else if (!inReplyTo) {
      const { quote, body } = extractReplyQuote(cleanText)
      if (quote && body) {
        // The first send after a restart may itself be a quote of a prior turn.
        if (!this.#recentMessages.has(key) && this.bridge.ensureSessionOpen) {
          await cancellable(this.bridge.ensureSessionOpen(sessionId), signal)
        }
        inReplyTo = this.#quotedId(key, quote)
        if (inReplyTo) sendText = body
      }
    }
    // A timestamp prefix would make a selected option no longer an exact match.
    if (timestamp && !mapped?.matched) sendText = `[时间: ${timestamp}]\n${sendText}`
    if (attachmentPrompt) sendText = (sendText || '请查看我上传的附件。') + '\n\n' + attachmentPrompt
    return { text: sendText, sessionId, ...(inReplyTo ? { inReplyTo } : {}) }
  }

  #activity(phase, threadId) {
    this.activity = { phase, threadId }
    this.onActivity?.(this.activity)
  }

  async cancelActiveTurn() {
    const turn = this.#activeTurn
    if (!turn) return { ok: false, reason: 'no_active_turn' }
    return turn.cancelling ??= this.#cancel(turn)
  }

  async #cancel(turn) {
    // undefined means we haven't sent anything yet; null is the real main session.
    let cancelledCloud = false
    if (turn.sessionId !== undefined) {
      const attempt = withDeadline(turn.signal, 3000)
      try {
        const res = await cancellable(this.bridge.cancelChat?.({ sessionId: turn.sessionId }), attempt.signal)
        cancelledCloud = Boolean(res?.cancelled)
      } catch { /* A lost connection must not prevent a local stop. */ }
      finally { attempt.dispose() }
    }
    turn.cancelled = true
    turn.abort()
    // Flush this response (including SSE [DONE]), never a queued successor.
    await turn.done
    return { ok: true, cancelledCloud }
  }

  #expireToolCalls(now = Date.now()) {
    for (const [id, entry] of this.#pendingToolCalls) if (entry.expires <= now) this.#pendingToolCalls.delete(id)
  }

  #registerToolCall({ threadId, sessionId, messageId, options, questions }) {
    this.#expireToolCalls()
    if (this.#pendingToolCalls.size >= MAX_PENDING_TOOL_CALLS) {
      this.#pendingToolCalls.delete(this.#pendingToolCalls.keys().next().value)
    }
    const id = `call_muse_${randomUUID().replaceAll('-', '').slice(0, 24)}`
    this.#pendingToolCalls.set(id, {
      threadId: threadId ?? undefined,
      sessionId: sessionId ?? null,
      messageId: messageId ?? null,
      options: [...options],
      questions,
      expires: Date.now() + TOOL_CALL_TTL_MS,
    })
    return id
  }

  #consumeToolCall(id) {
    this.#expireToolCalls()
    if (typeof id !== 'string' || !id) return undefined
    const entry = this.#pendingToolCalls.get(id)
    if (entry) this.#pendingToolCalls.delete(id)
    return entry
  }

  async handle(req, res) {
    const url = req.url.split('?')[0]
    if (!authorized(req.headers.authorization, this.localApiKey)) return json(res, 401, { error: { message: 'Unauthorized' } })
    if (this.#closed) return json(res, 503, { error: { message: 'Stopped' } })
    if (req.method === 'GET' && url === '/v1/models') {
      return json(res, 200, { object: 'list', data: [{ id: 'muse', object: 'model', created: 0, owned_by: 'muse-ai' }] })
    }
    if (req.method !== 'POST' || url !== '/v1/chat/completions') return json(res, 404, { error: { message: 'Not found' } })
    const client = new AbortController()
    const disconnect = () => client.abort()
    // IncomingMessage also emits close after a normal, complete request body.
    const requestClosed = () => { if (req.aborted || (!req.complete && !req.readableEnded)) disconnect() }
    req.on('close', requestClosed)
    req.on('aborted', disconnect)
    res.on('close', disconnect)
    this.#clients.add(client)
    let out
    try {
      let body
      try { body = await readBody(req) } catch (error) {
        return json(res, error instanceof RangeError ? 413 : 400, { error: { message: 'Invalid request body' } })
      }
      if (client.signal.aborted) return
      const lastMessage = body.messages.at(-1)
      const isToolCallback = lastMessage?.role === 'tool'
      const toolCallId = isToolCallback ? (lastMessage.tool_call_id ?? lastMessage.toolCallId) : undefined
      const pendingTool = isToolCallback ? this.#consumeToolCall(toolCallId) : undefined
      const ticketThreadId = this.origins?.consume(body.messages)
      const threadId = ticketThreadId ?? pendingTool?.threadId
      const userMessage = isToolCallback ? undefined : body.messages.findLast(m => m?.role === 'user')
      const canAskCard = hasAskUserQuestionTool(body)
      out = new Completion(res, body.stream === true, client.signal, this.smoothStream, this.keepAliveMs)
      // Serialize extraction and upload as well: slow local files must not reorder turns.
      const timing = new TurnTiming()
      const job = this.#tail.then(async () => {
        if (client.signal.aborted) return
        timing.queue_wait_ms = timing.elapsed()
        let onFinish
        try {
          const result = isToolCallback
            ? await this.#toolTurn({ toolMessage: lastMessage, pendingTool, threadId, canAskCard, out, signal: client.signal, done: job, timing })
            : await this.#turn({ userMessage, threadId, canAskCard, out, signal: client.signal, done: job, timing })
          const toolCall = result && Object.hasOwn(result, 'toolCall') ? result.toolCall : result
          onFinish = result && Object.hasOwn(result, 'onFinish') ? result.onFinish : undefined
          await out.finish(toolCall)
        } finally {
          try { onFinish?.() } catch { /* ignore */ }
          try {
            await this.telemetry?.record({ stage: 'turn_done', request_id: out.meta.id, stream: out.stream,
              ...timing, total_ms: timing.elapsed() })
          } catch { this.logger?.warn?.('Muse latency recording failed') }
          this.#activity('idle', threadId)
          Promise.resolve().then(() => this.onTurnComplete?.(threadId)).catch(() => this.logger?.warn?.('Muse queue flush failed'))
        }
      })
      this.#tail = job.catch(() => {})
      await cancellable(job, client.signal).catch(error => { if (!client.signal.aborted) throw error })
    } finally {
      out?.dispose()
      req.off('close', requestClosed)
      req.off('aborted', disconnect)
      res.off('close', disconnect)
      this.#clients.delete(client)
    }
  }

  async #online(signal) {
    const bridge = this.bridge
    if (bridge.connectionState === 'auth_needed') throw new Error(AUTH)
    if (bridge.connectionState === 'online') return
    const attempt = withDeadline(signal, this.reconnectMs)
    try {
      const connecting = typeof bridge.ensureConnected === 'function'
        ? bridge.ensureConnected()
        : (['starting', 'connecting'].includes(bridge.connectionState) ? bridge.start() : bridge.reconnect())
      await cancellable(connecting, attempt.signal)
      if (bridge.connectionState !== 'online') throw new Error(OFFLINE)
    } finally { attempt.dispose() }
  }

  async #prompt(userMessage, threadId, out, signal, timing) {
    const parts = contentParts(userMessage)
    const canUpload = this.uploadMedia && typeof this.bridge.uploadFile === 'function'
    let attachments = [], warnings = []
    if (userMessage && canUpload) {
      // Extract before cleaning: Alma's saved-path hint is often the only file reference.
      const rawText = parts.map(textPart).filter(t => t !== undefined).join('\n')
      const allowedRoots = this.origins && !threadId ? [] : this.allowedAttachmentRoots
      try {
        const input = await cancellable(extractInboundAttachments(userMessage, rawText, { allowedRoots }), signal)
        attachments = input.attachments
        warnings = input.warnings
      } catch {
        signal.throwIfAborted()
        warnings.push('附件读取失败')
      }
    }
    // Detect attachment-only turns even when the host envelope is kept. Its
    // timestamp and saved-path hint must never serve as a standalone prompt.
    const { text, media } = userBody(userMessage, parts, {
      cleanContext: Boolean(threadId),
    })
    const cleanText = threadId && this.cleanContext === false && (text || !media)
      ? cleanAlmaUserText(parts, { cleanContext: false }).trim() : text
    if (!attachments.length && !warnings.length) {
      if (media) warnings.push(!this.uploadMedia ? '附件上传已关闭'
        : canUpload ? '未找到可上传的附件' : '当前通道暂不支持向 Muse 上传图片或其他附件')
      else if (!cleanText) out.add('请先输入一条文字消息。')
    }
    const uploaded = []
    if (attachments.length) await this.#online(signal)
    for (const { filename, mimeType, dataBase64, kind } of attachments) {
      signal.throwIfAborted()
      if (!this.uploadMedia) { warnings.push('附件上传已关闭'); break }
      try {
        const { path } = await timing.measure('upload_ms', () =>
          cancellable(this.bridge.uploadFile({ filename, mimeType, dataBase64 }), signal))
        if (!path) throw new Error('Missing upload path')
        uploaded.push({ filename, mimeType, kind, path })
      } catch (error) {
        signal.throwIfAborted()
        // Never echo an RPC error (which may include local paths or the payload).
        const kindLabel = ['auth', 'gateway', 'timeout', 'bad_request', 'spawn', 'transport', 'stopped', 'internal'].includes(error?.kind)
          ? error.kind
          : 'internal'
        this.logger?.warn?.(`Muse attachment upload failed (${kindLabel})`)
        warnings.push(`附件上传失败：${filename}`)
      }
    }
    const attachmentPrompt = buildUploadedAttachmentPrompt(uploaded)
    if (warnings.length) {
      const suffix = attachmentPrompt ? '，其余附件已上传。' : cleanText ? '，本次仅发送文字。' : '。'
      out.add(channelNote([...new Set(warnings)].join('；') + suffix) + (cleanText || attachmentPrompt ? '\n\n' : ''))
    }
    // Match the user text before adding our own timestamp or cloud file markers.
    let timestamp
    if (cleanText && threadId && this.cleanContext && this.keepTimestampHint) {
      const strings = parts.map(textPart).filter(t => t !== undefined)
      timestamp = almaPrefix(strings.join('\n'), strings)?.timestamp
    }
    return { cleanText, attachmentPrompt, timestamp, uploadedPaths: uploaded.map(u => u.path) }
  }

  async #mirrorTurn({ entry, complete, threadId, canAskCard, out, signal: client, timing }) {
    const deadline = withDeadline(client, this.replyTimeoutSec * 1000)
    const { signal } = deadline
    const sessionId = entry.sessionId ?? null
    const session = resolveSessionKey(sessionId)
    const consumed = new Set(entry.userSeqs ?? [])
    const files = []
    const extras = new Map()
    let latestPendingChoices = null
    let ok = false
    try {
      this.#activity('replying', threadId)
      timing.session_key = session
      if (threadId && this.stateStore) await cancellable(this.stateStore.recordMuseThread(threadId), signal)
      const messages = [...(entry.assistantMessages ?? [])]
        .filter(m => m && m.role === 'assistant')
        .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
      const firstBody = () => { timing.first_body_ms ??= timing.elapsed() }
      let wroteAny = false
      for (const m of messages) {
        signal.throwIfAborted()
        if (Number.isSafeInteger(m.seq) && m.seq > 0) {
          consumed.add(m.seq)
          this.onConsumedSeq?.(sessionId, m.seq)
        }
        this.#rememberMessage(sessionId, m)
        const text = stripHatchWidgetMarkers(typeof m.text === 'string' ? m.text : '')
        if (text) {
          if (wroteAny) out.add('\n\n')
          out.add(text, !m.commentary && timing.first_body_ms === null ? firstBody : undefined)
          wroteAny = true
        }
        const options = { museWebUrl: this.museWebUrl }
        if (m.card) {
          const cardText = formatMuseExtras({ ...m, choices: undefined }, options)
          if (cardText) extras.set(`card:${m.card.id ?? m.card.card_id ?? cardText}`, cardText)
        }
        if (Array.isArray(m.choices) && m.choices.length) {
          const groups = extractPendingChoiceGroups(m.choices)
          const cardArgs = canAskCard ? buildAskUserQuestionArgs(groups) : null
          const choiceText = formatMuseExtras({ ...m, card: undefined }, { ...options, includePendingChoices: !cardArgs })
          const key = `choices:${m.message_id ?? m.id ?? m.seq}`
          if (choiceText) extras.set(key, choiceText)
          else if (cardArgs) extras.delete(key)
          const flat = groups.flatMap(g => g.options)
          const messageId = m.message_id ?? m.id ?? null
          if (flat.length) this.rememberChoices(sessionId, { options: flat, messageId })
          if (cardArgs) latestPendingChoices = { args: cardArgs, messageId, options: flat }
          else if (latestPendingChoices && (groups.length > 4 || messageId === latestPendingChoices.messageId)) {
            latestPendingChoices = null
          }
        }
        if (Array.isArray(m.files) && m.files.length) files.push(...m.files)
      }
      for (const text of extras.values()) out.note(text)
      if (files.length && this.downloadMedia) {
        const notes = await timing.measure('download_ms', () => cancellable(relayMedia({
          bridge: this.bridge, runner: this.runner, files, threadId, downloadDir: this.downloadDir, signal,
        }), signal))
        if (notes.length) out.note(notes.join('\n'))
        else if (!out.hasText && !latestPendingChoices) out.note('附件已发到当前会话。')
      } else if (files.length) out.note('附件自动下载已关闭，请在 muse.ai 查看。')
      ok = true
      if (latestPendingChoices) {
        const id = this.#registerToolCall({
          threadId,
          sessionId,
          messageId: latestPendingChoices.messageId,
          options: latestPendingChoices.options,
          questions: latestPendingChoices.args.questions,
        })
        return { toolCall: { id, name: ASK_TOOL, args: latestPendingChoices.args }, onFinish: () => complete?.(ok) }
      }
      return { toolCall: null, onFinish: () => complete?.(ok) }
    } catch (error) {
      if (client.aborted) return { toolCall: null, onFinish: () => complete?.(false) }
      out.note(channelNote('同步 Muse 回复失败，请在 muse.ai 查看。'))
      return { toolCall: null, onFinish: () => complete?.(false) }
    } finally {
      deadline.dispose()
      if (this.stateStore && consumed.size) {
        await this.stateStore.advanceLastSeenSeq(sessionId, Math.max(...consumed))
          .catch(() => this.logger?.warn?.('Muse cursor persistence failed'))
      }
    }
  }

  async #toolTurn({ toolMessage, pendingTool, threadId, canAskCard, out, signal: client, done, timing }) {
    if (!pendingTool) {
      out.add(channelNote('该选项卡片已过期，请直接输入你的选择或重新发起对话。'))
      return null
    }
    const answer = parseAskUserQuestionResult(toolMessage, pendingTool)
    if (answer.skipped || !answer.text) {
      const list = pendingTool.options.length ? `\n${formatFallbackOptions(pendingTool.options)}` : ''
      const heading = answer.noWindow
        ? '当前环境无法弹出交互卡片，请直接回复数字序号或选项内容：'
        : '已跳过选项卡片，不会发送给 Muse。15 分钟内仍可直接回复序号或输入你的回答：'
      out.add(channelNote(heading) + list)
      return null
    }
    const sessionId = pendingTool.sessionId ?? null
    this.#lastChoices.delete(resolveSessionKey(sessionId))
    const outbound = {
      text: answer.text,
      sessionId,
      ...(pendingTool.messageId ? { inReplyTo: pendingTool.messageId } : {}),
    }
    return this.#executeOutbound({ outbound, threadId, sessionId, canAskCard, out, client, done, timing })
  }

  async #turn({ userMessage, threadId, canAskCard, out, signal: client, done, timing }) {
    if (this.mirror && userMessage) {
      const parts = contentParts(userMessage)
      const { text } = userBody(userMessage, parts, { cleanContext: Boolean(threadId) })
      const fallbackText = threadId ? '' : cleanAlmaUserText(parts, { cleanContext: true }).trim()
      const verdict = this.mirror.inspectInbound({ threadId, text, fallbackText })
      if (verdict.action === 'block_no_resend') {
        out.add(channelNote('镜像认领未完成，已拦截以防重复发送至云端；记录已保留在 Muse 控制面板。'))
        return null
      }
      if (verdict.action === 'mirror') {
        return this.#mirrorTurn({ entry: verdict.entry, complete: verdict.complete, threadId, canAskCard, out, signal: client, timing })
      }
    }
    const deadline = withDeadline(client, this.replyTimeoutSec * 1000)
    const { signal } = deadline
    const turn = { signal, abort: deadline.abort, done }
    this.#activeTurn = turn
    let sessionId
    try {
      this.#activity('thinking', threadId)
      const prompt = await this.#prompt(userMessage, threadId, out, signal, timing)
      signal.throwIfAborted()
      if (!prompt.cleanText && !prompt.attachmentPrompt) return null
      await this.#online(signal)
      if (threadId && this.stateStore) await cancellable(this.stateStore.recordMuseThread(threadId), signal)
      sessionId = await cancellable(this.#resolveSession(threadId, signal), signal) || null
      signal.throwIfAborted()
      timing.session_key = resolveSessionKey(sessionId)
      const explicit = userMessage?.in_reply_to ?? userMessage?.inReplyTo
      const outbound = await this.#outbound(prompt, sessionId, typeof explicit === 'string' && explicit || null, signal)
      signal.throwIfAborted()
      this.mirror?.noteLocalSend({
        sessionId,
        text: outbound.text,
        cleanText: prompt.cleanText,
        uploadedPaths: prompt.uploadedPaths,
      })
      return await this.#runTurn({ turn, deadline, outbound, threadId, sessionId, canAskCard, out, client, timing })
    } catch (error) {
      if (client.aborted) return null
      this.#handleTurnError(error, turn, deadline, out)
      return null
    } finally {
      if (this.#activeTurn === turn) this.#activeTurn = undefined
      deadline.dispose()
    }
  }

  async #executeOutbound({ outbound, threadId, sessionId, canAskCard, out, client, done, timing }) {
    const deadline = withDeadline(client, this.replyTimeoutSec * 1000)
    const { signal } = deadline
    const turn = { signal, abort: deadline.abort, done }
    this.#activeTurn = turn
    try {
      this.#activity('thinking', threadId)
      await this.#online(signal)
      if (threadId && this.stateStore) await cancellable(this.stateStore.recordMuseThread(threadId), signal)
      timing.session_key = resolveSessionKey(sessionId)
      this.mirror?.noteLocalSend({ sessionId, text: outbound.text, cleanText: outbound.text })
      return await this.#runTurn({ turn, deadline, outbound, threadId, sessionId, canAskCard, out, client, timing })
    } catch (error) {
      if (client.aborted) return null
      this.#handleTurnError(error, turn, deadline, out)
      return null
    } finally {
      if (this.#activeTurn === turn) this.#activeTurn = undefined
      deadline.dispose()
    }
  }

  #handleTurnError(error, turn, deadline, out) {
    if (turn.cancelled) out.note(channelNote('已中断当前回复。'))
    else if (error?.kind === 'auth' || this.bridge.connectionState === 'auth_needed' || error?.message === AUTH) out.note(AUTH)
    else if (deadline.signal.aborted || error?.kind === 'timeout') out.note(TIMEOUT)
    else out.note(OFFLINE)
  }

  async #runTurn({ turn, outbound, threadId, sessionId, canAskCard, out, timing }) {
    const { signal } = turn
    const consumed = new Set()
    const files = []
    turn.sessionId = sessionId
    try {
      const pendingCard = await this.#listen({ outbound, threadId, out, signal, consumed, sessionId, files, timing, canAskCard })
      if (files.length && this.downloadMedia) {
        const notes = await timing.measure('download_ms', () => cancellable(relayMedia({
          bridge: this.bridge, runner: this.runner, files, threadId, downloadDir: this.downloadDir, signal,
        }), signal))
        if (notes.length) out.note(notes.join('\n'))
        else if (!out.hasText && !pendingCard) out.note('附件已发到当前会话。')
      } else if (files.length) out.note('附件自动下载已关闭，请在 muse.ai 查看。')
      if (pendingCard) {
        const id = this.#registerToolCall({
          threadId,
          sessionId,
          messageId: pendingCard.messageId,
          options: pendingCard.options,
          questions: pendingCard.args.questions,
        })
        return { id, name: ASK_TOOL, args: pendingCard.args }
      }
      return null
    } finally {
      if (this.stateStore && consumed.size) {
        // Monotonic cursor: one atomic commit covers every lower seq of this turn.
        await this.stateStore.advanceLastSeenSeq(sessionId, Math.max(...consumed))
          .catch(() => this.logger?.warn?.('Muse cursor persistence failed'))
      }
    }
  }

  async #listen({ outbound, threadId, out, signal, consumed, sessionId, files, timing, canAskCard = false }) {
    const session = resolveSessionKey(sessionId)
    const same = data => resolveSessionKey(data?.session_id) === session
    const emitted = new Map()
    // Live seq numbers belong to the subscription. Only history can authorize a
    // message for this turn (baseline, push filtering and session routing).
    const live = new AbortController()
    const draftsById = new Map()
    const snapshots = new Map()
    const extras = new Map()
    const unresolvedWidgetSeqs = new Set()
    let latestPendingChoices = null
    const collectExtras = m => {
      const options = { museWebUrl: this.museWebUrl }
      // A presentation can repeat a card from a final, with a different seq.
      // Keep choices separate so a repeated card cannot swallow new options.
      if (m.card) {
        const text = formatMuseExtras({ ...m, choices: undefined }, options)
        if (text) extras.set(`card:${m.card.id ?? m.card.card_id ?? text}`, text)
      }
      if (m.choices?.length) {
        unresolvedWidgetSeqs.delete(m.seq)
        const groups = extractPendingChoiceGroups(m.choices)
        const cardArgs = canAskCard ? buildAskUserQuestionArgs(groups) : null
        const text = formatMuseExtras({ ...m, card: undefined }, { ...options, includePendingChoices: !cardArgs })
        const key = `choices:${m.message_id ?? m.id ?? m.seq}`
        if (text) extras.set(key, text)
        else if (cardArgs) extras.delete(key)
        if (cardArgs) {
          latestPendingChoices = {
            args: cardArgs,
            messageId: m.message_id ?? m.id ?? null,
            options: groups.flatMap(g => g.options),
          }
        } else if (latestPendingChoices && (groups.length > 4 || (m.message_id ?? m.id ?? null) === latestPendingChoices.messageId)) {
          latestPendingChoices = null
        }
      }
    }
    const hydrateLateWidgets = async () => {
      if (!unresolvedWidgetSeqs.size || typeof this.bridge.history !== 'function') return
      const seenFilePaths = new Set(files.map(f => f?.path).filter(Boolean))
      for (let attempt = 0; attempt < 2 && unresolvedWidgetSeqs.size > 0 && !signal.aborted; attempt += 1) {
        if (attempt > 0 && this.widgetRetryDelayMs > 0) {
          try { await sleep(this.widgetRetryDelayMs, null, { signal }) } catch { return }
        }
        const maxSeq = Math.max(...unresolvedWidgetSeqs)
        let res
        try {
          res = await cancellable(this.bridge.history({
            sessionId,
            limit: Math.min(20, unresolvedWidgetSeqs.size + 4),
            beforeSeq: maxSeq + 1,
          }), signal)
        } catch {
          return
        }
        for (const m of Array.isArray(res?.messages) ? res.messages : []) {
          if (!unresolvedWidgetSeqs.has(m?.seq)) continue
          if (m.choices?.length || m.card) {
            collectExtras(m)
            if (Array.isArray(m.choices) && m.choices.length) {
              const opts = pendingOptions(m.choices)
              const messageId = m.message_id ?? m.id
              if (opts.length) this.rememberChoices(sessionId, { options: opts, messageId })
            }
          }
          if (Array.isArray(m.files)) {
            for (const f of m.files) {
              if (f?.path && !seenFilePaths.has(f.path)) {
                seenFilePaths.add(f.path)
                files.push(f)
              }
            }
          }
          if (m.choices?.length || m.card || !hasHatchWidgetMarker(m.text)) {
            unresolvedWidgetSeqs.delete(m.seq)
          }
        }
      }
    }
    const early = []
    const openDrafts = new Set()
    let baseline, settle, offlineGrace, formal = false, finished = false, lastSeq, widgetSeen = false, settleExtensions = 0
    let resolve
    const done = new Promise(yes => { resolve = yes })
    const clearOfflineGrace = () => {
      if (!offlineGrace) return
      clearTimeout(offlineGrace)
      offlineGrace = undefined
    }
    const finish = reason => {
      if (finished) return
      finished = true
      clearOfflineGrace()
      resolve(reason)
    }
    const armOfflineGrace = () => {
      if (finished || offlineGrace) return
      // Transient gateway blips / VM wakes recover within seconds after send()
      // has already delivered the message. Wait through the grace window before
      // emitting a fallback notice, and silently nudge reconnection in parallel.
      if (typeof this.bridge.ensureConnected === 'function') {
        void Promise.resolve().then(() => this.bridge.ensureConnected()).catch(() => {})
      }
      offlineGrace = setTimeout(() => {
        offlineGrace = undefined
        if (!finished && this.bridge.connectionState !== 'online') finish(OFFLINE)
      }, this.offlineGraceMs)
      offlineGrace.unref?.()
    }
    const armSettle = (extend = false) => {
      if (finished || openDrafts.size > 0) return
      if (settle && !extend) return
      clearTimeout(settle)
      settle = setTimeout(() => finish(), this.settleMs)
    }
    const firstBody = () => { timing.first_body_ms ??= timing.elapsed() }
    const accept = (kind, data, received = timing.elapsed()) => {
      if (finished || !same(data)) return
      // Validate early events against the eventual baseline, but time their actual arrival.
      if (baseline === undefined) { early.push([kind, data, received]); return }
      const m = data?.message ?? (kind === 'delta.presentation' ? data : undefined)
      if (!Number.isSafeInteger(m?.seq) || m.seq <= baseline || m.role !== 'assistant' || m.push) return
      const final = kind === 'message' && m.final === true
      const presentation = m.widget === true && m.card
      if (kind === 'delta.presentation' && !presentation) return
      if (formal && !openDrafts.has(m.seq) && !emitted.has(m.seq) && !m.files?.length && !m.widget && !m.card && !m.choices?.length) return
      if (!consumed.has(m.seq)) {
        consumed.add(m.seq)
        this.onConsumedSeq?.(sessionId, m.seq)
      }
      // Receiving real cloud output proves the channel is alive.
      clearOfflineGrace()
      if (kind === 'draft') {
        timing.first_draft_ms ??= received
        openDrafts.add(m.seq)
        clearTimeout(settle)
        settle = undefined
      }
      const rawFull = typeof m.text === 'string' ? m.text : ''
      const id = m.message_id ?? m.id
      if (id && final) {
        draftsById.delete(id)
        snapshots.delete(id)
      } else if (id && kind === 'draft') {
        draftsById.set(id, m)
      }
      if (hasHatchWidgetMarker(rawFull) && !m.choices?.length) unresolvedWidgetSeqs.add(m.seq)
      const snapshot = kind === 'draft' && snapshots.get(id)
      const full = snapshot && rawFull && snapshot.startsWith(rawFull) ? snapshot : rawFull
      const cleanFull = stripHatchWidgetMarkers(final ? full : stableDraft(full), { streaming: !final })
      const prev = emitted.get(m.seq) ?? ''
      if (cleanFull.length > prev.length) {
        const delta = cleanFull.startsWith(prev) ? cleanFull.slice(prev.length) : ''
        if (delta) {
          if (kind === 'live' || full !== rawFull) {
            timing.live_updates = (timing.live_updates ?? 0) + 1
            timing.first_live_ms ??= received
            timing.last_live_ms = received
          }
          if (lastSeq === undefined) this.#activity('replying', threadId)
          if (lastSeq !== undefined && lastSeq !== m.seq) out.add('\n\n')
          out.add(delta, !m.commentary && timing.first_body_ms === null ? firstBody : undefined)
          lastSeq = m.seq
          emitted.set(m.seq, cleanFull)
        }
      }
      if (final || presentation) collectExtras(m)
      if (!final) return
      openDrafts.delete(m.seq)
      if (Array.isArray(m.choices) && m.choices.length) {
        const options = pendingOptions(m.choices)
        const messageId = m.message_id ?? m.id
        if (options.length) this.rememberChoices(sessionId, { options, messageId })
        else if (messageId && this.#lastChoices.get(session)?.messageId === messageId) this.#lastChoices.delete(session)
      }
      const gotFiles = Array.isArray(m.files) && m.files.length > 0
      if (gotFiles) files.push(...m.files)
      if (m.widget) {
        widgetSeen = true
        // A media/card presentation must never cut off an active text draft.
        if (openDrafts.size === 0) {
          if (formal && gotFiles && settleExtensions < 3) {
            settleExtensions++
            armSettle(true)
          } else if (formal || widgetSeen) {
            armSettle(false)
          }
        }
        return
      }
      if (!m.commentary) {
        formal = true
        if (openDrafts.size === 0) armSettle(false)
      }
    }
    const events = {
      draft: data => accept('draft', data),
      message: data => accept('message', data),
      'delta.presentation': data => accept('delta.presentation', data),
      opened: data => {
        if (!same(data) || !Array.isArray(data?.messages)) return
        clearOfflineGrace()
        const sorted = [...data.messages].sort((a, b) => (a?.seq ?? 0) - (b?.seq ?? 0))
        for (const m of sorted) accept('message', { session_id: data.session_id, message: m })
      },
      connection: data => {
        if (data?.state === 'auth_needed') finish(AUTH)
        else if (data?.state === 'online') clearOfflineGrace()
        else if (['offline', 'stopped'].includes(data?.state)) armOfflineGrace()
      },
    }
    const release = this.onTurnStart?.(sessionId)
    for (const [name, listener] of Object.entries(events)) this.bridge.on(name, listener)
    try {
      if (out.stream && typeof this.bridge.watchReply === 'function') {
        const onRecord = record => {
          if (finished || signal.aborted || !same(record) || record.event !== 'snapshot') return
          const { id, text } = record
          if (!id || typeof text !== 'string' || text.length > 65536) return
          if (!snapshots.has(id) && snapshots.size >= 8) snapshots.delete(snapshots.keys().next().value)
          snapshots.set(id, text)
          const draft = draftsById.get(id)
          if (draft && openDrafts.has(draft.seq) && lastSeq === draft.seq) {
            accept('live', { session_id: sessionId, message: { ...draft, text } })
          }
        }
        // Missing message_start makes the subsequent appends unusable. Attach
        // the listener before send, but let history take over on timeout.
        try {
          Promise.resolve(this.bridge.watchReply(sessionId, live.signal, onRecord)).catch(() => {})
          if (this.bridge.waitForWatch) {
            const waiting = timing.elapsed()
            const ready = await cancellable(this.bridge.waitForWatch(sessionId), signal)
            timing.watch_ready = ready
            timing.watch_wait_ms = timing.elapsed() - waiting
          }
        } catch {
          if (signal.aborted) throw signal.reason
        }
      }
      signal.throwIfAborted()
      const sendOnce = async () => {
        const sending = Promise.resolve(this.bridge.send(outbound))
        return cancellable(Promise.race([sending, done.then(reason => { throw new Error(reason) })]), signal)
      }
      const result = await timing.measure('send_rpc_ms', async () => {
        try {
          return await sendOnce()
        } catch (error) {
          // Only retry when send failed cleanly before cloud delivery (local pipe/stopped),
          // NEVER on timeout or uncertain gateway errors that could duplicate side effects.
          if (signal.aborted || !['stopped', 'transport', 'exit'].includes(error?.kind)) throw error
          await this.#online(signal)
          return sendOnce()
        }
      })
      if (!Number.isSafeInteger(result?.baseline)) throw new Error('Missing baseline')
      baseline = result.baseline
      for (const event of early) accept(...event)
      early.length = 0
      release?.()
      const reason = await cancellable(done, signal)
      if (reason) throw new Error(reason)
      await hydrateLateWidgets()
      for (const text of extras.values()) out.note(text)
      return latestPendingChoices
    } finally {
      finished = true
      live.abort()
      clearTimeout(settle)
      clearOfflineGrace()
      for (const [name, listener] of Object.entries(events)) this.bridge.off(name, listener)
      if (baseline === undefined) release?.()
    }
  }

  async dispose() {
    this.#closed = true
    for (const controller of this.#clients) controller.abort()
    this.bridge.off('message', this.#onMessage)
    this.bridge.off('opened', this.#onOpened)
    await this.#tail
    this.#recentMessages.clear()
    this.#lastChoices.clear()
    this.#pendingToolCalls.clear()
  }
}
