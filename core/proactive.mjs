import { discoverMuseBot, getThreadRunStatus, notifyThread, relayMedia, sendThreadMessage } from './alma-cli.mjs'
import { classifyUrgency, formatExternalUserMessage, formatMuseExtras,
  hasHatchWidgetMarker, stripHatchWidgetMarkers } from './media-format.mjs'
import { isNotifyThreadId, latestKnownMuseThread, resolveSessionKey } from './state.mjs'

const MAX_QUEUE = 32
const BUSY_TTL = 30 * 60 * 1000
const UNPAIRED_USER_TTL = 30 * 60 * 1000
const MIRROR_CLAIM_TIMEOUT = 15 * 1000
const keyOf = (sessionId, seq) => JSON.stringify([resolveSessionKey(sessionId), seq])
const mirrorUserKeyOf = (sessionId, seq) => JSON.stringify(['mirror_user', resolveSessionKey(sessionId), seq])

function makeBusyError() {
  return Object.assign(new Error('Alma thread is busy'), { status: 409 })
}

function orderOf(item) {
  return Number.isSafeInteger(item?.orderSeq) ? item.orderSeq : 0
}

export class ProactiveSync {
  #work = Promise.resolve()
  #consumed = new Set()
  #pending = new Set()
  #pendingUsers = new Map()
  #quoteSources = new Map()
  #queue = []
  #timer
  #gate
  #controller = new AbortController()
  #generation = 0

  constructor({ bridge, stateStore, runner, downloadDir, enabled = true, defaultNotifyThreadId = '',
    downloadMedia = true, museWebUrl = 'https://muse.ai', notify = notifyThread, discover = discoverMuseBot,
    sendThread = sendThreadMessage, getRunStatus = getThreadRunStatus,
    mirror = null, syncExternalUserMessages = false, downloadExternalUserMedia = false,
    mirrorUnpairedTimeoutMs = UNPAIRED_USER_TTL, mirrorClaimTimeoutMs = MIRROR_CLAIM_TIMEOUT,
    forceMirrorClaimFail = false,
    systemNotifyMode = 'urgent', onChoicesObserved, onUrgentNotify,
    almaApiBase, fetchImpl, logger, now = Date.now, retryMs = 15000, onChange = () => {} }) {
    Object.assign(this, { bridge, stateStore, runner, downloadDir, enabled, defaultNotifyThreadId,
      downloadMedia, museWebUrl, notify, discover, sendThread, getRunStatus,
      mirror, syncExternalUserMessages: Boolean(syncExternalUserMessages),
      downloadExternalUserMedia: Boolean(downloadExternalUserMedia),
      mirrorUnpairedTimeoutMs, mirrorClaimTimeoutMs, forceMirrorClaimFail: Boolean(forceMirrorClaimFail),
      logger, now, retryMs, onChange, onChoicesObserved, onUrgentNotify })
    this.setSystemNotifyMode(systemNotifyMode)
    this.transport = { almaApiBase, fetchImpl, signal: this.#controller.signal }
    bridge.on('message', this.#receive)
    bridge.on('opened', this.#handleOpened)
  }

  setDefaultThreadId(value) { this.defaultNotifyThreadId = value }
  setDownloadMedia(value) { this.downloadMedia = Boolean(value) }
  setDownloadExternalUserMedia(value) { this.downloadExternalUserMedia = Boolean(value) }
  setSyncExternalUserMessages(value) {
    this.syncExternalUserMessages = Boolean(value)
    if (!this.syncExternalUserMessages) this.#clearPendingUsers()
  }
  setSystemNotifyMode(mode) {
    this.systemNotifyMode = ['off', 'urgent', 'all'].includes(mode) ? mode : 'urgent'
  }
  setEnabled(value) {
    this.enabled = Boolean(value)
    if (!this.enabled) {
      this.#generation++
      clearTimeout(this.#timer)
      this.#timer = undefined
      this.#clearPendingUsers()
      this.#queue.length = 0
      this.#pending.clear()
      this.onChange()
    }
  }

  #canMirror() {
    return Boolean(this.syncExternalUserMessages && this.mirror && typeof this.sendThread === 'function')
  }

  #clearPendingUsers() {
    for (const entries of this.#pendingUsers.values()) {
      for (const entry of entries) clearTimeout(entry.timer)
    }
    this.#pendingUsers.clear()
    this.#quoteSources.clear()
  }

  queuedCount() { return this.#queue.length }
  pendingUserCount() {
    let total = 0
    for (const entries of this.#pendingUsers.values()) total += entries.length
    return total
  }
  drain() { return this.#work }

  // While send() is resolving, events may already be buffered in the same stdout
  // chunk. Wait for the chat consumer to apply the baseline before routing them.
  beginTurn(sessionId) {
    this.#gate?.release()
    let release
    const promise = new Promise(resolve => { release = resolve })
    const gate = this.#gate = { session: resolveSessionKey(sessionId), promise, release }
    return () => {
      release()
      if (this.#gate === gate) this.#gate = undefined
    }
  }

  markConsumed(sessionId, seq) {
    this.#consumed.add(keyOf(sessionId, seq))
    if (this.#consumed.size > 2048) this.#consumed.delete(this.#consumed.values().next().value)
  }

  #serialize(fn) {
    const generation = this.#generation
    this.#work = this.#work.then(() => {
      if (generation === this.#generation && this.enabled) return fn()
    }).catch(() => this.logger?.warn?.('Muse notification could not be delivered'))
    return this.#work
  }

  #formatMessage(m) {
    const extras = formatMuseExtras(m, { museWebUrl: this.museWebUrl })
    const cleanText = stripHatchWidgetMarkers(typeof m.text === 'string' ? m.text : '')
    return [cleanText, extras].filter(Boolean).join('\n\n') ||
      (m.files?.length ? 'Muse 发来了附件。' : 'Muse 有一条新消息。')
  }

  async #hydrateMessageWidgets(sessionId, m) {
    if (!hasHatchWidgetMarker(m?.text) || m?.choices?.length || typeof this.bridge?.history !== 'function') return m
    try {
      const res = await this.bridge.history({ sessionId, limit: 4, beforeSeq: m.seq + 1 })
      const fresh = Array.isArray(res?.messages) ? res.messages.find(row => row?.seq === m.seq) : null
      if (fresh && (fresh.choices?.length || fresh.card || fresh.files?.length)) {
        return { ...m, ...fresh }
      }
    } catch {}
    return m
  }

  #makeItem(sessionId, m, key = keyOf(sessionId, m.seq)) {
    const options = Array.isArray(m.choices)
      ? m.choices.flatMap(c => Array.isArray(c?.options) && !c.selected ? c.options : []) : []
    return {
      kind: 'notify',
      orderSeq: m.seq,
      options, messageId: m.id ?? null, isApproval: m.isApproval === true,
      key, sessionId: sessionId || null, seq: m.seq, files: Array.isArray(m.files) ? m.files : [],
      text: this.#formatMessage(m), createdAt: this.now(),
    }
  }

  #rememberSource(sessionId, m) {
    const id = m.message_id ?? m.id
    if (!id || !m.final || !['assistant', 'user'].includes(m.role) || m.widget) return
    const key = JSON.stringify([resolveSessionKey(sessionId), id])
    const text = stripHatchWidgetMarkers(m.text).replace(/\s+/g, ' ').trim()
    const chars = Array.from(text.slice(0, 400))
    const preview = chars.slice(0, 160).join('') + (chars.length > 160 ? '…' : '')
    this.#quoteSources.set(key, { seq: m.seq, role: m.role, preview: preview || (m.files?.length ? '[附件]' : '[非文本消息]') })
    if (this.#quoteSources.size > 256) this.#quoteSources.delete(this.#quoteSources.keys().next().value)
  }

  async #withQuote(sessionId, m) {
    if (!m.reply_to) return m
    const key = JSON.stringify([resolveSessionKey(sessionId), m.reply_to])
    if (!this.#quoteSources.has(key) && typeof this.bridge.history === 'function'
        && resolveSessionKey(this.bridge.currentSessionId) === resolveSessionKey(sessionId)) {
      try {
        const page = await this.bridge.history({ sessionId, beforeSeq: m.seq, limit: 80 })
        const source = page?.messages?.find(row => (row.message_id ?? row.id) === m.reply_to)
        if (source) this.#rememberSource(sessionId, source)
      } catch { /* A missing preview must not prevent the reply from being mirrored. */ }
    }
    const source = this.#quoteSources.get(key)
    return { ...m, quoteSource: source?.seq < m.seq ? source : null }
  }

  #makeMirrorItem(sessionId, users, assistantMessage) {
    const sortedUsers = [...users].sort((a, b) => a.seq - b.seq)
    const userSeqs = sortedUsers.map(u => u.seq)
    const userFiles = sortedUsers.flatMap(u => Array.isArray(u.files) ? u.files : [])
    const userText = formatExternalUserMessage(sortedUsers, { museWebUrl: this.museWebUrl })
    return {
      kind: 'mirror_pair',
      orderSeq: userSeqs[0],
      key: keyOf(sessionId, assistantMessage.seq),
      sessionId: sessionId || null,
      seq: assistantMessage.seq,
      userSeqs,
      userMessages: sortedUsers,
      userFiles,
      userText,
      assistantMessages: [assistantMessage],
      text: this.#formatMessage(assistantMessage),
      createdAt: this.now(),
    }
  }

  #bufferExternalUser(sessionId, message) {
    const sessionKey = resolveSessionKey(sessionId)
    const list = this.#pendingUsers.get(sessionKey) ?? []
    if (list.some(entry => entry.seq === message.seq)) return
    const entry = {
      seq: message.seq,
      sessionId: sessionId || null,
      message,
      receivedAt: this.now(),
      timer: undefined,
    }
    if (Number.isFinite(this.mirrorUnpairedTimeoutMs) && this.mirrorUnpairedTimeoutMs > 0) {
      entry.timer = setTimeout(() => {
        void this.#expirePendingUser(sessionKey, entry.seq)
      }, this.mirrorUnpairedTimeoutMs)
      entry.timer.unref?.()
    }
    list.push(entry)
    list.sort((a, b) => a.seq - b.seq)
    this.#pendingUsers.set(sessionKey, list)
  }

  #takePendingUsersBefore(sessionId, assistantSeq) {
    const sessionKey = resolveSessionKey(sessionId)
    const list = this.#pendingUsers.get(sessionKey)
    if (!list?.length) return []
    const matched = []
    const remaining = []
    for (const entry of list) {
      if (entry.seq < assistantSeq) {
        clearTimeout(entry.timer)
        matched.push(entry.message)
      } else {
        remaining.push(entry)
      }
    }
    if (remaining.length) this.#pendingUsers.set(sessionKey, remaining)
    else this.#pendingUsers.delete(sessionKey)
    return matched
  }

  #expirePendingUser(sessionKey, seq) {
    return this.#serialize(async () => {
      const list = this.#pendingUsers.get(sessionKey)
      if (!list?.length) return
      const idx = list.findIndex(entry => entry.seq === seq)
      if (idx === -1) return
      const [entry] = list.splice(idx, 1)
      clearTimeout(entry.timer)
      if (!list.length) this.#pendingUsers.delete(sessionKey)
      const userKey = mirrorUserKeyOf(entry.sessionId, entry.seq)
      if (await this.stateStore.hasDeliveredPush(userKey)) return
      const formatted = formatExternalUserMessage([entry.message], { museWebUrl: this.museWebUrl })
      await this.stateStore.recordDeliveredPush(userKey, { seq: entry.seq, threadId: null })
      this.mirror?.markMirroredSeq(entry.sessionId, entry.seq)
      await this.stateStore.appendRecentProactive({
        at: this.now(),
        sessionId: entry.sessionId,
        seq: entry.seq,
        threadId: null,
        text: `[Muse 端发出] ${formatted}`.slice(0, 200),
        status: 'sidebar_only',
        notes: ['超过等待时限未收到 Muse 回复，已仅保留在侧栏记录。'],
        alert: 'unread',
      })
      this.onChange()
    })
  }

  #handleOpened = ({ session_id: sessionId, messages } = {}) => {
    if (!this.enabled || !Array.isArray(messages)) return
    return this.#serialize(async () => {
      const lastSeen = await this.stateStore.getLastSeenSeq(sessionId)
      const validMessages = messages.filter(m => Number.isSafeInteger(m?.seq) && m.seq > 0)
      if (this.#canMirror()) for (const m of validMessages) this.#rememberSource(sessionId, m)
      const maxSeq = validMessages.reduce((max, m) => Math.max(max, m.seq), 0)
      if (lastSeen === 0) {
        await this.stateStore.advanceLastSeenSeq(sessionId, maxSeq)
        return
      }

      if (!this.#canMirror()) {
        const pendingMessages = validMessages
          .filter(m => m.seq > lastSeen && m.role === 'assistant' && m.final === true)
          .sort((a, b) => a.seq - b.seq)
        for (const m of pendingMessages) {
          const key = keyOf(sessionId, m.seq)
          if (this.#pending.has(key) || this.#consumed.has(key) || await this.stateStore.hasDeliveredPush(key)) continue
          const item = this.#makeItem(sessionId, m, key)
          this.#pending.add(key)
          try {
            await this.#route(item)
          } finally {
            if (!this.#queue.includes(item)) this.#pending.delete(key)
          }
        }
        return
      }

      const freshMessages = validMessages
        .filter(m => m.seq > lastSeen && m.final === true && (m.role === 'user' || m.role === 'assistant'))
        .sort((a, b) => a.seq - b.seq)
      const batchUsers = []
      for (const m of freshMessages) {
        const key = keyOf(sessionId, m.seq)
        if (m.role === 'user') {
          const userKey = mirrorUserKeyOf(sessionId, m.seq)
          if (this.#consumed.has(key) || this.mirror.isAtOrBelowMirroredSeq(sessionId, m.seq)
              || await this.stateStore.hasDeliveredPush(userKey)) continue
          if (this.mirror.isLocalEcho(sessionId, m)) {
            this.markConsumed(sessionId, m.seq)
            continue
          }
          batchUsers.push(await this.#withQuote(sessionId, m))
          continue
        }
        if (this.#pending.has(key) || this.#consumed.has(key) || await this.stateStore.hasDeliveredPush(key)) continue
        let item
        if (!m.push) {
          const buffered = this.#takePendingUsersBefore(sessionId, m.seq)
          const matchedUsers = [...buffered, ...batchUsers.splice(0)].sort((a, b) => a.seq - b.seq)
          item = matchedUsers.length ? this.#makeMirrorItem(sessionId, matchedUsers, m) : this.#makeItem(sessionId, m, key)
        } else {
          item = this.#makeItem(sessionId, m, key)
        }
        this.#pending.add(key)
        try {
          await this.#route(item)
        } finally {
          if (!this.#queue.includes(item)) this.#pending.delete(key)
        }
      }
      for (const unpaired of batchUsers) {
        this.#bufferExternalUser(sessionId, unpaired)
      }
    })
  }

  #receive = ({ session_id: sessionId, message: m } = {}) => {
    if (!this.enabled || m?.final !== true || !Number.isSafeInteger(m.seq) || m.seq <= 0) return
    if (this.#canMirror()) this.#rememberSource(sessionId, m)
    const key = keyOf(sessionId, m.seq)
    if (m.role === 'user') {
      if (!this.#canMirror()) return
      if (this.#consumed.has(key) || this.mirror.isAtOrBelowMirroredSeq(sessionId, m.seq)) return
      const gate = this.#gate?.session === resolveSessionKey(sessionId) ? this.#gate.promise : null
      const cursor = this.stateStore.getLastSeenSeq(sessionId).catch(() => null)
      this.#serialize(async () => {
        if (!this.#canMirror()) return
        await gate
        const last = await cursor
        if (last === null || m.seq <= last || this.#consumed.has(key) || this.mirror.isAtOrBelowMirroredSeq(sessionId, m.seq)) return
        if (await this.stateStore.hasDeliveredPush(mirrorUserKeyOf(sessionId, m.seq))) return
        if (this.mirror.isLocalEcho(sessionId, m)) {
          this.markConsumed(sessionId, m.seq)
          return
        }
        const user = await this.#withQuote(sessionId, m)
        if (this.#canMirror()) this.#bufferExternalUser(sessionId, user)
      })
      return
    }
    if (m.role !== 'assistant') return
    if (this.#pending.has(key) || this.#consumed.has(key)) return
    const gate = !m.push && this.#gate?.session === resolveSessionKey(sessionId) ? this.#gate.promise : null
    // Capture the cursor at arrival. A later chat reply must not swallow an earlier push.
    const cursor = this.stateStore.getLastSeenSeq(sessionId).catch(() => null)
    this.#pending.add(key)
    this.#serialize(async () => {
      let item
      try {
        await gate
        const last = await cursor
        if (last === null || m.seq <= last || this.#consumed.has(key) || await this.stateStore.hasDeliveredPush(key)) return
        const hydrated = await this.#hydrateMessageWidgets(sessionId, m)
        const pairedUsers = this.#canMirror() && !hydrated.push ? this.#takePendingUsersBefore(sessionId, hydrated.seq) : []
        item = pairedUsers.length ? this.#makeMirrorItem(sessionId, pairedUsers, hydrated) : this.#makeItem(sessionId, hydrated, key)
        await this.#route(item)
      } finally {
        if (!item || !this.#queue.includes(item)) this.#pending.delete(key)
      }
    })
  }

  // Approval reminders share the delivery policy and busy queue, but stay out of chat context.
  remind(text, valid = () => true, { isApproval = true, sessionId } = {}) {
    return this.#serialize(() => this.#route({ kind: 'notify', orderSeq: 0, text, valid, isApproval, sessionId, createdAt: this.now(), noContext: true }))
  }

  #alertFor(item) {
    if (this.systemNotifyMode === 'off') return 'unread'
    // The reason is also needed for ordinary messages in 'all' mode.
    item.urgency ??= classifyUrgency(item.text, { isApproval: Boolean(item.isApproval) })
    return this.systemNotifyMode === 'all' || item.urgency.urgent ? 'notify' : 'unread'
  }

  async #observe(fn) {
    try { await fn() } catch { this.logger?.warn?.('Muse notification observer failed') }
  }

  async #targetForSession(sessionId) {
    if (sessionId) {
      const mapped = await this.stateStore.read(state => {
        const entries = Object.entries(state.threadSessionMap ?? {})
          .filter(([tid, row]) => isNotifyThreadId(tid) && row?.sessionId === sessionId)
          .sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
        return entries[0]?.[0]
      })
      if (mapped) return mapped
    }
    return this.#target()
  }

  async #target() {
    if (isNotifyThreadId(this.defaultNotifyThreadId)) return this.defaultNotifyThreadId
    try {
      const bot = await this.discover(this.transport)
      if (isNotifyThreadId(bot?.dmThreadId)) return bot.dmThreadId
    } catch { this.logger?.warn?.('Muse DM discovery unavailable') }
    return this.stateStore.read(state => latestKnownMuseThread(state.knownMuseThreads))
  }

  async #summary(item, status, notes = [], textOverride = null) {
    if (!item.key && status !== 'sidebar_only' && status !== 'mirror_fallback') return
    await this.stateStore.appendRecentProactive({
      at: this.now(), sessionId: item.sessionId, seq: item.seq, threadId: item.threadId,
      text: (textOverride ?? item.text).slice(0, 200), status, notes, alert: item.alert ?? this.#alertFor(item),
    })
    this.onChange()
  }

  async #enqueue(item) {
    if (this.#queue.length >= MAX_QUEUE) {
      const evicted = this.#queue.shift()
      this.#pending.delete(evicted.key)
      await this.#summary(evicted, 'overflow')
    }
    if (!this.enabled || item.generation !== this.#generation) return
    this.#queue.push(item)
    this.#queue.sort((a, b) => orderOf(a) - orderOf(b))
    this.#schedule()
    this.onChange()
  }

  async #route(item) {
    item.generation = this.#generation
    item.threadId = item.kind === 'mirror_pair' || item.isApproval
      ? await this.#targetForSession(item.sessionId)
      : await this.#target()
    if (!this.enabled || item.generation !== this.#generation) return
    if (!item.threadId) {
      this.logger?.warn?.('No Alma thread available for Muse notification')
      await this.#summary(item, 'no_target')
      return
    }
    // Strict cloud-seq ordering when mirror mode is active: never let a newer
    // message jump ahead of an earlier queued item on the same thread.
    if (this.#canMirror() && this.#queue.some(q => q.threadId === item.threadId && orderOf(q) < orderOf(item))) {
      await this.#enqueue(item)
      return
    }
    await this.#deliver(item)
  }

  async #deliver(item) {
    if (!this.enabled || item.generation !== this.#generation || item.valid?.() === false) return
    if (this.now() - item.createdAt >= BUSY_TTL) return this.#summary(item, 'expired')
    if (item.key && this.#consumed.has(item.key)) return
    if (item.kind === 'mirror_pair') return this.#deliverMirror(item)
    const { threadId, key, sessionId, seq } = item
    // Re-evaluate the mode on each retry; keep the actual attempt's alert for the panel.
    item.alert = this.#alertFor(item)
    try {
      await this.notify({ ...this.transport, threadId, text: item.text, noContext: !!item.noContext, alert: item.alert })
    } catch (error) {
      if (!this.enabled || item.generation !== this.#generation) return
      if (error?.status !== 409) {
        await this.#summary(item, 'failed')
        throw error
      }
      await this.#enqueue(item)
      return
    }
    // Only expose choices and notify the host once Alma accepted the message.
    if (item.alert === 'notify') {
      void this.#observe(() => this.onUrgentNotify?.({ text: item.text, reason: item.urgency.reason, threadId }))
    }
    if (item.options?.length) {
      void this.#observe(() => this.onChoicesObserved?.(sessionId, {
        options: item.options, messageId: item.messageId, at: this.now(),
      }))
    }
    if (!key) return
    await this.stateStore.recordDeliveredPush(key, { seq, threadId })
    await this.stateStore.advanceLastSeenSeq(sessionId, seq)
    const notes = this.enabled && this.downloadMedia && item.files.length ? await relayMedia({
      bridge: this.bridge, runner: this.runner, downloadDir: this.downloadDir, files: item.files,
      threadId, signal: this.#controller.signal,
    }) : []
    await this.#summary(item, 'delivered', notes)
    if (notes.length) this.logger?.warn?.('Muse media delivery incomplete; see recent messages')
  }

  async #deliverMirror(item) {
    const { threadId, key, sessionId, seq, userSeqs, userText, assistantMessages, userFiles } = item
    item.alert = this.#alertFor(item)
    // 1. Check thread busy state before calling /send so we never accidentally
    // steer an active turn in Alma.
    if (typeof this.getRunStatus === 'function') {
      try {
        const status = await this.getRunStatus({ ...this.transport, threadId })
        const activity = status?.activity ?? status
        if (activity?.generating || (activity?.sending ?? 0) > 0 || (activity?.queuedSteers ?? 0) > 0) {
          await this.#enqueue(item)
          return
        }
      } catch (error) {
        if (!this.enabled || item.generation !== this.#generation) return
        if (error?.status === 409) {
          await this.#enqueue(item)
          return
        }
      }
    }

    // 2. Arm one-time claim + anti-resend guard BEFORE sending to Alma.
    const prep = this.mirror.prepareMirror({
      threadId, sessionId, userSeqs, text: userText, assistantMessages, userFiles,
      forceClaimFail: this.forceMirrorClaimFail,
    })
    try {
      await this.sendThread({ ...this.transport, threadId, text: userText })
    } catch (error) {
      if (!this.enabled || item.generation !== this.#generation) {
        prep.failClaim('disabled')
        return
      }
      if (error?.status === 409) {
        prep.abortBeforeSend()
        await this.#enqueue(item)
        return
      }
      if (typeof error?.status === 'number' && error.status >= 400 && error.status < 500) {
        prep.abortBeforeSend()
      } else {
        // Network/timeout uncertainty: keep anti-resend guard active!
        prep.failClaim('send_uncertain')
      }
      await this.#summary(item, 'failed', [], `[Muse 端发出] ${userText}`)
      throw error
    }

    // 3. Await local /v1/chat/completions mirror claim (bounded timeout).
    let timer
    const claimTimeout = new Promise(resolve => {
      timer = setTimeout(() => {
        prep.failClaim('claim_timeout')
        resolve({ claimed: false, reason: 'claim_timeout' })
      }, this.mirrorClaimTimeoutMs)
      timer.unref?.()
    })
    let result
    try {
      result = await Promise.race([prep.settled, claimTimeout])
    } finally {
      clearTimeout(timer)
    }

    if (!this.enabled || item.generation !== this.#generation) return

    // 4. Hard red-line: if claim failed/timed out, NEVER resend to cloud!
    // Record userSeqs as handled and degrade safely to sidebar panel record.
    if (!result?.claimed || result.ok === false) {
      for (const uSeq of userSeqs) {
        await this.stateStore.recordDeliveredPush(mirrorUserKeyOf(sessionId, uSeq), { seq: uSeq, threadId })
        this.mirror.markMirroredSeq(sessionId, uSeq)
      }
      await this.stateStore.recordDeliveredPush(key, { seq, threadId })
      await this.stateStore.advanceLastSeenSeq(sessionId, seq)
      this.mirror.markMirroredSeq(sessionId, seq)
      await this.#summary(
        item,
        'mirror_fallback',
        ['镜像认领未完成，已拦截防重发并降级到侧栏记录。'],
        `[Muse 端发出] ${userText}`,
      )
      return
    }

    // 5. Claim succeeded: persist dedupe watermarks and optionally relay user files.
    for (const uSeq of userSeqs) {
      await this.stateStore.recordDeliveredPush(mirrorUserKeyOf(sessionId, uSeq), { seq: uSeq, threadId })
      this.mirror.markMirroredSeq(sessionId, uSeq)
    }
    await this.stateStore.recordDeliveredPush(key, { seq, threadId })
    await this.stateStore.advanceLastSeenSeq(sessionId, seq)
    this.mirror.markMirroredSeq(sessionId, seq)
    if (item.alert === 'notify') {
      void this.#observe(() => this.onUrgentNotify?.({ text: item.text, reason: item.urgency.reason, threadId }))
    }
    const notes = this.enabled && this.downloadExternalUserMedia && userFiles.length ? await relayMedia({
      bridge: this.bridge, runner: this.runner, downloadDir: this.downloadDir, files: userFiles,
      threadId, signal: this.#controller.signal,
    }) : []
    await this.#summary(item, 'mirrored', notes, `[Muse 端同步] ${userText}`)
    if (notes.length) this.logger?.warn?.('Muse external user media delivery incomplete; see recent messages')
  }

  #schedule() {
    if (this.#timer || !this.enabled || !this.#queue.length) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      void this.onThreadIdle()
    }, this.retryMs)
    this.#timer.unref?.()
  }

  onThreadIdle(threadId) {
    return this.#serialize(async () => {
      this.#queue.sort((a, b) => orderOf(a) - orderOf(b))
      const items = this.#queue.filter(item => !threadId || item.threadId === threadId)
      for (const item of items) {
        const index = this.#queue.indexOf(item)
        if (index < 0) continue
        this.#queue.splice(index, 1)
        try { await this.#deliver(item) } catch { this.logger?.warn?.('Muse queued notification failed') }
        if (!this.#queue.includes(item)) this.#pending.delete(item.key)
        // If this item had to re-queue (thread still busy), stop draining the
        // same thread so later seq items cannot overtake it.
        if (this.#queue.includes(item) && this.#canMirror()) break
      }
      if (!this.#queue.length) {
        clearTimeout(this.#timer)
        this.#timer = undefined
      } else this.#schedule()
      if (items.length) this.onChange()
    })
  }

  dispose() {
    this.bridge.off('message', this.#receive)
    this.bridge.off('opened', this.#handleOpened)
    this.#controller.abort()
    this.#gate?.release()
    this.setEnabled(false)
    this.#consumed.clear()
    return this.drain()
  }
}
