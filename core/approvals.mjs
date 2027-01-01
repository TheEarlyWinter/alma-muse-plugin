function expired(row, now) {
  return row.expires_at_ms > 0 && row.expires_at_ms <= now
}

function conflict() {
  return Object.assign(new Error('审批内容已变化，请刷新并重新核对后再操作。'), { status: 409 })
}

export class ApprovalsManager {
  #rows = new Map()
  #seen = new Set()
  #busy = new Set()
  #observers = new Set()
  #timer
  #disposed = false

  constructor({ bridge, enabled = true, remind, now = Date.now, logger }) {
    Object.assign(this, { bridge, enabled, remind, now, logger })
    bridge.on('approvals', this.#update)
  }

  get pending() {
    this.#expire()
    return structuredClone([...this.#rows.values()])
  }

  observe(listener) {
    this.#observers.add(listener)
    return { dispose: () => this.#observers.delete(listener) }
  }

  setEnabled(value) {
    this.enabled = Boolean(value)
    if (!this.enabled) {
      this.#rows.clear()
      this.#changed()
    }
  }

  #expire = () => {
    const now = this.now()
    let changed = false
    for (const [id, row] of this.#rows) {
      if (expired(row, now)) { this.#rows.delete(id); changed = true }
    }
    if (changed) this.#changed()
  }

  #changed() {
    clearTimeout(this.#timer)
    if (this.#disposed) return
    const deadlines = [...this.#rows.values()].map(row => row.expires_at_ms).filter(ms => ms > 0)
    if (deadlines.length) {
      const ms = Math.max(1, Math.min(2147483647, Math.min(...deadlines) - this.now()))
      this.#timer = setTimeout(() => {
        if (Math.min(...deadlines) > this.now()) this.#changed()
        else this.#expire()
      }, ms)
      this.#timer.unref?.()
    }
    for (const fn of this.#observers) fn(structuredClone([...this.#rows.values()]))
  }

  #update = ({ pending } = {}) => {
    if (this.#disposed || !this.enabled || !Array.isArray(pending)) return
    const now = this.now()
    this.#rows = new Map(pending.filter(row => row?.id && !expired(row, now)).map(row => [row.id, structuredClone(row)]))
    this.#changed()
    for (const [id, row] of this.#rows) {
      if (this.#seen.has(id)) continue
      this.#seen.add(id)
      if (!this.remind) continue
      const text = [...new Set([row.title, row.action, row.summary].filter(Boolean))].join(' · ').slice(0, 240)
      const valid = () => !this.#disposed && this.enabled && this.#rows.has(id)
        && !expired(this.#rows.get(id), this.now()) && this.#rows.get(id).revision === row.revision
      const options = { isApproval: true }
      if (row.session_id) options.sessionId = row.session_id
      Promise.resolve().then(() => valid() && this.remind(`Muse 待审批：${text}\n请在侧边控制面板处理，或打开 muse.ai 查看。`, valid, options))
        .catch(() => this.logger?.warn?.('Muse approval reminder failed'))
    }
  }

  async refresh() {
    if (this.enabled && !this.#disposed) this.#update(await this.bridge.approvals())
    return this.pending
  }

  async decide({ id, decision, revision, scope }) {
    this.#expire()
    const row = this.#rows.get(id)
    if (!row || !this.enabled || this.#disposed) throw new Error('审批已过期或不再等待处理。')
    if (this.#busy.has(id)) throw new Error('此审批正在处理中。')
    if ((row.revision ?? null) !== (revision ?? null)) throw conflict()
    if (!Array.isArray(row.options) || !row.options.some(opt => opt.kind === decision && (opt.scope ?? null) === (scope ?? null))) {
      throw new Error('该审批不支持这个操作或范围。')
    }
    this.#busy.add(id)
    try {
      const result = await this.bridge.approvalDecide({ id, decision, revision, scope })
      if (this.#rows.get(id)?.revision === row.revision) {
        this.#rows.delete(id)
        this.#changed()
      }
      return result
    } catch (error) {
      if (error?.status !== 409) throw error
      try { await this.refresh() } catch { this.logger?.warn?.('Muse approval refresh failed') }
      throw conflict()
    } finally {
      this.#busy.delete(id)
    }
  }

  dispose() {
    this.#disposed = true
    this.bridge.off('approvals', this.#update)
    clearTimeout(this.#timer)
    this.#observers.clear()
    this.#rows.clear()
    this.#seen.clear()
  }
}
