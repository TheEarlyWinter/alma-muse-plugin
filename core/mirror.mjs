import { randomToken, resolveSessionKey, sha256 } from './state.mjs'

const LOCAL_ECHO_TTL_MS = 2 * 60 * 1000
const CLAIM_TTL_MS = 30 * 1000
const GUARD_TTL_MS = 5 * 60 * 1000
const MAX_LOCAL_ECHOES = 128
const MAX_CLAIMS = 64
const MAX_GUARDS = 512

const UPLOAD_MARKER_RE = /\[(?:image|file):[^\]\s]+ [^\]]+\](?: \(已上传至云端工作区: [^)]+\))?/g
const TIME_PREFIX_RE = /^\[时间: [^\r\n\]]+\]\r?\n/

export function normalizeMirrorText(text) {
  return String(text ?? '').replaceAll('\r\n', '\n').trim()
}

export function stripMuseUploadMarkers(text) {
  return normalizeMirrorText(
    String(text ?? '')
      .replace(TIME_PREFIX_RE, '')
      .replace(UPLOAD_MARKER_RE, ''),
  )
}

export function hashMirrorText(text) {
  return sha256(normalizeMirrorText(text))
}

function mirrorKey(threadId, hash) {
  return `${threadId || ''}:${hash}`
}

export class MirrorCoordinator {
  #localEchoes = []
  #activeClaims = new Map()
  #sentGuards = new Map()
  #lastMirroredSeq = new Map()
  #now

  constructor({ now = Date.now, claimTtlMs = CLAIM_TTL_MS, guardTtlMs = GUARD_TTL_MS, echoTtlMs = LOCAL_ECHO_TTL_MS } = {}) {
    this.#now = now
    this.claimTtlMs = claimTtlMs
    this.guardTtlMs = guardTtlMs
    this.echoTtlMs = echoTtlMs
  }

  #prune() {
    const now = this.#now()
    while (this.#localEchoes.length && (now - this.#localEchoes[0].at >= this.echoTtlMs || this.#localEchoes.length > MAX_LOCAL_ECHOES)) {
      this.#localEchoes.shift()
    }
    for (const [id, entry] of this.#activeClaims) {
      if (entry.expiresAt <= now) {
        this.#activeClaims.delete(id)
        entry.resolve?.({ claimed: false, reason: 'claim_expired' })
      }
    }
    for (const [key, list] of this.#sentGuards) {
      const fresh = list.filter(item => item.expiresAt > now)
      if (fresh.length) this.#sentGuards.set(key, fresh)
      else this.#sentGuards.delete(key)
    }
  }

  #pushGuard(key, guard) {
    this.#prune()
    let total = 0
    for (const list of this.#sentGuards.values()) total += list.length
    if (total >= MAX_GUARDS) {
      const oldestKey = this.#sentGuards.keys().next().value
      if (oldestKey !== undefined) this.#sentGuards.delete(oldestKey)
    }
    const list = this.#sentGuards.get(key) ?? []
    list.push(guard)
    this.#sentGuards.set(key, list)
  }

  #removeGuardByToken(key, token) {
    const list = this.#sentGuards.get(key)
    if (!list) return
    const next = list.filter(item => item.token !== token)
    if (next.length) this.#sentGuards.set(key, next)
    else this.#sentGuards.delete(key)
  }

  // Record an outbound message sent from Alma so its subsequent cloud echo
  // (role: "user") is never treated as an external official-client message.
  noteLocalSend({ sessionId = null, text = '', cleanText = '', baseline = 0, uploadedPaths = [] } = {}) {
    this.#prune()
    const key = resolveSessionKey(sessionId)
    const hashes = new Set()
    for (const candidate of [text, cleanText, stripMuseUploadMarkers(text)]) {
      const normalized = normalizeMirrorText(candidate)
      if (normalized) hashes.add(sha256(normalized))
    }
    const paths = [...new Set((uploadedPaths ?? []).filter(Boolean).map(p => String(p).replace(/^\/+/, '')))]
    this.#localEchoes.push({
      sessionKey: key,
      baseline: Number.isSafeInteger(baseline) ? baseline : 0,
      hashes,
      paths,
      at: this.#now(),
    })
  }

  isLocalEcho(sessionId, message) {
    this.#prune()
    const key = resolveSessionKey(sessionId)
    const seq = message?.seq
    const msgHash = normalizeMirrorText(message?.text) ? hashMirrorText(message.text) : null
    const msgPaths = new Set((message?.files ?? []).map(f => String(f?.path ?? '').replace(/^\/+/, '')).filter(Boolean))
    const idx = this.#localEchoes.findIndex(item => {
      if (item.sessionKey !== key) return false
      if (Number.isSafeInteger(seq) && item.baseline > 0 && seq <= item.baseline) return false
      if (msgHash && item.hashes.has(msgHash)) return true
      if (!msgHash && item.paths.length && item.paths.some(p => msgPaths.has(p))) return true
      return false
    })
    if (idx === -1) return false
    this.#localEchoes.splice(idx, 1)
    return true
  }

  markMirroredSeq(sessionId, seq) {
    if (!Number.isSafeInteger(seq) || seq <= 0) return
    const key = resolveSessionKey(sessionId)
    const prev = this.#lastMirroredSeq.get(key) ?? 0
    if (seq > prev) this.#lastMirroredSeq.set(key, seq)
  }

  isAtOrBelowMirroredSeq(sessionId, seq) {
    if (!Number.isSafeInteger(seq) || seq <= 0) return false
    const key = resolveSessionKey(sessionId)
    return seq <= (this.#lastMirroredSeq.get(key) ?? 0)
  }

  // Register a one-time mirror claim AND a no-resend safety guard before
  // invoking Alma's /api/threads/:threadId/send.
  prepareMirror({
    threadId, sessionId = null, userSeqs = [], text,
    assistantMessages = [], userFiles = [], forceClaimFail = false,
  }) {
    this.#prune()
    if (this.#activeClaims.size >= MAX_CLAIMS) {
      const oldest = this.#activeClaims.entries().next().value
      if (oldest) {
        this.#activeClaims.delete(oldest[0])
        oldest[1].resolve?.({ claimed: false, reason: 'claim_evicted' })
      }
    }
    const contentHash = hashMirrorText(text)
    const key = mirrorKey(threadId, contentHash)
    const token = randomToken(18)
    const now = this.#now()

    let resolveSettled
    const settled = new Promise(resolve => { resolveSettled = resolve })
    const entry = {
      token,
      key,
      threadId,
      sessionId: sessionId || null,
      userSeqs: [...userSeqs],
      contentHash,
      text: normalizeMirrorText(text),
      assistantMessages: [...assistantMessages],
      userFiles: [...userFiles],
      createdAt: now,
      expiresAt: now + this.claimTtlMs,
      claimed: false,
      settled,
      resolve: result => {
        if (!entry.done) {
          entry.done = true
          resolveSettled(result)
        }
      },
    }

    // Always arm the anti-resend guard BEFORE the send call so even if claiming
    // fails, expires, or mismatches, the echoed /v1/chat/completions request
    // will NEVER fall through to bridge.send().
    this.#pushGuard(key, {
      token,
      threadId,
      contentHash,
      userSeqs: [...userSeqs],
      expiresAt: now + this.guardTtlMs,
    })

    if (!forceClaimFail) {
      this.#activeClaims.set(token, entry)
    }

    return {
      token,
      contentHash,
      settled,
      // Only call abortBeforeSend if /api/threads/:threadId/send itself was
      // rejected (e.g. 409 busy) and never created a user turn in Alma.
      abortBeforeSend: () => {
        this.#activeClaims.delete(token)
        this.#removeGuardByToken(key, token)
        entry.resolve({ claimed: false, reason: 'send_aborted' })
      },
      // Call failClaim when send succeeded (202) or outcome is ambiguous, but
      // claim timed out: keeps the anti-resend guard alive so a late callback
      // can never trigger a duplicate cloud send.
      failClaim: (reason = 'claim_timeout') => {
        this.#activeClaims.delete(token)
        entry.resolve({ claimed: false, reason })
      },
    }
  }

  // Called by OpenAICompatServer on every inbound /v1/chat/completions user turn.
  // Returns:
  //   - { action: 'none' } -> ordinary Alma user message, proceed normally
  //   - { action: 'mirror', entry, complete(ok) } -> matched one-time mirror claim
  //   - { action: 'block_no_resend', reason, guard } -> matched anti-resend guard, MUST NOT call bridge.send()
  inspectInbound({ threadId, text, fallbackText = '' }) {
    this.#prune()
    const normalized = normalizeMirrorText(text)
    const fallbackNormalized = normalizeMirrorText(fallbackText)
    if (!normalized && !fallbackNormalized) return { action: 'none' }
    const contentHash = normalized ? sha256(normalized) : ''
    const key = contentHash ? mirrorKey(threadId, contentHash) : ''

    // 1. Exact one-time claim match (threadId + contentHash).
    if (key) {
      for (const [token, entry] of this.#activeClaims) {
        if (entry.key !== key) continue
        this.#activeClaims.delete(token)
        entry.claimed = true
        // Consume the matching guard once the claim is legitimately honored so
        // later genuine manual user sends with the same text are not blocked.
        this.#removeGuardByToken(key, token)
        return {
          action: 'mirror',
          entry,
          complete: (ok = true, detail = null) => entry.resolve({ claimed: true, ok, detail }),
        }
      }
    }

    // 2. Anti-resend guard match: claim failed, expired, or was force-failed
    // after /send already fired. Block cloud resend and consume one guard token.
    const guards = key ? this.#sentGuards.get(key) : null
    if (guards?.length) {
      const guard = guards.shift()
      if (!guards.length) this.#sentGuards.delete(key)
      return { action: 'block_no_resend', reason: 'mirror_claim_failed', guard }
    }

    // 3. Defense-in-depth: if origin ticket was unexpectedly missing on an
    // echoed /send callback (even if Alma context envelope was not stripped),
    // still block any matching unconsumed guard hash so cloud side-effects
    // can never run twice.
    if (!threadId) {
      const hashes = new Set([contentHash, fallbackNormalized ? sha256(fallbackNormalized) : ''].filter(Boolean))
      for (const [gKey, list] of this.#sentGuards) {
        const idx = list.findIndex(g => hashes.has(g.contentHash))
        if (idx === -1) continue
        const [guard] = list.splice(idx, 1)
        if (!list.length) this.#sentGuards.delete(gKey)
        return { action: 'block_no_resend', reason: 'mirror_claim_failed_unrouted', guard }
      }
    }

    return { action: 'none' }
  }

  dispose() {
    for (const entry of this.#activeClaims.values()) {
      entry.resolve?.({ claimed: false, reason: 'disposed' })
    }
    this.#activeClaims.clear()
    this.#sentGuards.clear()
    this.#localEchoes.length = 0
  }
}
