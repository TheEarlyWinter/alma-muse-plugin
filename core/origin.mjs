import { randomUUID } from 'node:crypto'
import { isNotifyThreadId } from './state.mjs'

const TICKET = /\[alma-muse-route:([a-f0-9-]{36})\]/g
const MODEL = 'alma-muse-plugin:muse-ai:muse'

export function isMuseChatTarget(target) {
  const provider = String(target?.providerId ?? '').trim()
  const model = String(target?.model ?? '').trim()
  if (provider === 'muse-ai' || provider === 'plugin:alma-muse-plugin:muse-ai') return true
  if (provider && provider !== 'plugin') return false
  return model === MODEL || model === `plugin:${MODEL}` || (!provider && model === 'muse-ai:muse')
}

export function disposeOf(handle) {
  return typeof handle === 'function' ? handle() : handle?.dispose?.()
}

export class OriginBinder {
  #tickets = new Map()
  #hook
  #now

  constructor(context, { now = Date.now } = {}) {
    this.#now = now
    this.#hook = context.events.on('chat.system.transform', (input, output) => {
      if (!isMuseChatTarget(input) || !isNotifyThreadId(input.threadId) || !output) return
      this.#expire()
      const prompt = String(output.systemPrompt ?? input.systemPrompt ?? '')
      const previous = [...prompt.matchAll(TICKET)].at(-1)?.[1]
      if (previous && this.#tickets.get(previous)?.threadId === input.threadId) {
        output.systemPrompt = prompt
        return
      }
      if (this.#tickets.size >= 2048) this.#tickets.delete(this.#tickets.keys().next().value)
      const id = randomUUID()
      this.#tickets.set(id, { threadId: input.threadId, expires: this.#now() + 600000 })
      output.systemPrompt = `${prompt.replace(TICKET, '')}\n[alma-muse-route:${id}]`
    })
  }

  #expire() {
    const now = this.#now()
    for (const [id, ticket] of this.#tickets) if (ticket.expires <= now) this.#tickets.delete(id)
  }

  consume(messages) {
    this.#expire()
    const found = new Set()
    for (const m of messages) {
      if (m?.role !== 'system' && m?.role !== 'developer') continue
      for (const part of Array.isArray(m.content) ? m.content : [m.content]) {
        const text = typeof part === 'string' ? part : part?.text
        if (typeof text !== 'string') continue
        for (const [, id] of text.matchAll(TICKET)) {
          const ticket = this.#tickets.get(id)
          if (ticket) found.add(ticket.threadId)
          this.#tickets.delete(id)
        }
      }
    }
    return found.size === 1 ? [...found][0] : undefined
  }

  dispose() {
    this.#tickets.clear()
    return disposeOf(this.#hook)
  }
}

export const bindOrigins = context => new OriginBinder(context)
