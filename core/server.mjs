import { createServer } from 'node:http'
import { json, OpenAICompatServer } from './openai-compat.mjs'

const PROXY_HEADERS = ['cf-connecting-ip', 'x-forwarded-for', 'x-real-ip', 'forwarded']

export class MuseServer {
  #closing

  constructor({ host = '127.0.0.1', port = 49726, version = '0.1.0', compat, approvals, proactive, mcp, ...deps }) {
    if (host !== '127.0.0.1') throw new Error('Muse requires the 127.0.0.1 loopback interface')
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Invalid Muse port')
    this.compat = compat ?? new OpenAICompatServer(deps)
    this.localApiKey = this.compat.localApiKey
    this.bridge = deps.bridge ?? this.compat.bridge
    this.telemetry = deps.telemetry ?? this.compat.telemetry
    Object.assign(this, { port, version, approvals, proactive, mcp })
    this.http = createServer((req, res) => {
      this.handle(req, res).catch(() => {
        if (res.headersSent) res.destroy()
        else json(res, 500, { error: { message: 'Muse request failed' } })
      })
    })
  }

  async handle(req, res) {
    const url = req.url.split('?')[0]
    if (url === '/mcp' && this.mcp) {
      const handled = await this.mcp.handle(req, res, url)
      if (handled) return
    }
    if (url.startsWith('/v1/')) {
      if (PROXY_HEADERS.some(header => Object.hasOwn(req.headers, header))) {
        return json(res, 403, { error: { message: 'Proxies not allowed' } })
      }
      return this.compat.handle(req, res)
    }
    if (req.method === 'GET' && url === '/health') {
      if (PROXY_HEADERS.some(header => Object.hasOwn(req.headers, header))) {
        return json(res, 403, { error: { message: 'Proxies not allowed' } })
      }
      return json(res, 200, {
        ok: true, provider: 'muse-ai', version: this.version,
        ...(this.bridge.bridgeVersion ? { bridgeVersion: this.bridge.bridgeVersion } : {}),
        latency: this.telemetry?.lastSummary() ?? null,
        connectionState: this.bridge.connectionState, vmId: this.bridge.vmId ?? null,
        pendingApprovals: this.approvals?.pending.length ?? 0, queuedProactive: this.proactive?.queuedCount() ?? 0,
        ...(this.mcp ? { mcp: { enabled: this.mcp.enabled, endpoint: this.mcp.endpointUrl() } } : {}),
      })
    }
    return json(res, 404, { error: { message: 'Not found' } })
  }

  async listen() {
    await new Promise((resolve, reject) => {
      this.http.once('error', reject)
      this.http.listen(this.port, '127.0.0.1', () => {
        this.http.off('error', reject)
        this.port = this.http.address().port
        resolve()
      })
    })
    return this
  }

  close() {
    return this.#closing ??= Promise.all([
      this.compat.dispose(),
      new Promise(resolve => {
        if (!this.http.listening) return resolve()
        this.http.close(() => resolve())
        this.http.closeAllConnections()
      }),
    ])
  }

  dispose() { return this.close() }
}

export const createMuseServer = options => new MuseServer(options)
