const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const DEFAULT_PROTOCOL_VERSION = '2025-06-18'
const MAX_BODY_BYTES = 1024 * 1024
const BODY_READ_TIMEOUT_MS = 30000
const SERVER_NAME = 'alma-muse-plugin'

function stripTrailingSlash(value) {
  return String(value || '').trim().replace(/\/+$/, '')
}

function parseOrigin(urlString) {
  if (typeof urlString !== 'string' || !urlString.trim()) return null
  try {
    const parsed = new URL(urlString.trim())
    if (!['http:', 'https:'].includes(parsed.protocol)) return null
    return parsed.origin
  } catch {
    return null
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function json(res, status, body, headers = {}) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
    ...headers,
  })
  res.end(text)
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id, code, message, data) {
  const numericCode = Number.isInteger(code) ? code : -32603
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code: numericCode, message, ...(data ? { data } : {}) },
  }
}

function extractBearerToken(authorizationHeader) {
  if (typeof authorizationHeader !== 'string') return { present: false, token: null }
  const trimmed = authorizationHeader.trim()
  if (!trimmed) return { present: false, token: null }
  const match = /^Bearer[ \t]+([^\s]+)$/i.exec(trimmed)
  if (!match) return { present: true, token: null }
  return { present: true, token: match[1] }
}

function parseMediaType(headerValue) {
  if (typeof headerValue !== 'string' || !headerValue.trim()) return ''
  return headerValue.split(';', 1)[0].trim().toLowerCase()
}

function parseBody(req, maxBytes = MAX_BODY_BYTES, timeoutMs = BODY_READ_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false
    const finish = (err, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(value)
    }
    const timer = setTimeout(() => {
      finish(Object.assign(new Error('Request body timeout'), { statusCode: 408 }))
    }, timeoutMs)
    timer.unref?.()
    req.on('data', chunk => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      total += buf.length
      if (total > maxBytes) {
        finish(Object.assign(new Error('Payload too large'), { statusCode: 413 }))
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')))
    req.on('error', err => finish(err))
  })
}

// Watch the response stream rather than IncomingMessage: req emits 'close'
// once the request body finishes reading, long before a tool call completes.
function responseAbortSignal(req, res) {
  const controller = new AbortController()
  const onClose = () => {
    if (!res.writableEnded) controller.abort()
  }
  res?.once?.('close', onClose)
  res?.once?.('error', onClose)
  const cleanup = () => {
    res?.off?.('close', onClose)
    res?.off?.('error', onClose)
  }
  return { signal: controller.signal, cleanup }
}

function safeToolErrorMessage(error) {
  const raw = typeof error?.message === 'string' ? error.message.trim() : ''
  if (!raw) return 'Tool execution failed'
  return raw.length > 1000 ? `${raw.slice(0, 1000)}…` : raw
}

function safeToolErrorData(error) {
  const data = {}
  if (typeof error?.code === 'string' && /^[A-Z0-9_]{2,64}$/.test(error.code)) {
    data.code = error.code
  }
  if (error?.ambiguous === true) data.ambiguous = true
  if (Array.isArray(error?.posted_parts) && error.posted_parts.length > 0) {
    data.posted_parts = error.posted_parts
  }
  return Object.keys(data).length > 0 ? data : undefined
}

export function museMcpInstructions() {
  return [
    '中文：这是用户本机 Alma 与 Herdr 编排的专属 MCP 服务。派发代码任务用 alma_herdr_dispatch / alma_herdr_send，派发 Alma 模型对话用 alma_thread_dispatch；阅读长日志或长消息时使用 char_offset / offset 分页核验原文，切勿凭猜测汇报结果。若返回 ALMA_CLI_TIMEOUT 且 ambiguous=true，命令可能已在后台执行，严禁自动重试派活，必须先用 list/read/status 核对现状。alma_thread_notify 默认 no_context=true，仅发可见通知不触发模型回复。',
    'English: Dedicated MCP server for orchestrating the user’s local Alma threads and Herdr coding agents. Use alma_herdr_dispatch / alma_herdr_send for coding agents and alma_thread_dispatch for Alma model threads. Always inspect real output with alma_herdr_read / alma_thread_read (using offset or char_offset for pagination) before reporting results. If a tool fails with ALMA_CLI_TIMEOUT (ambiguous=true), do NOT auto-retry dispatch; inspect live status first. alma_thread_notify defaults to no_context=true and posts a visible notice without running a model turn.',
  ].join('\n\n')
}

export class MuseMcpService {
  constructor({
    mcpStore,
    tools = {},
    toolDefs = [],
    baseUrl = 'https://muse.example.com',
    version = '0.1.0',
    enabled = true,
    onToolCall = null,
    logger = null,
  }) {
    if (!mcpStore) throw new TypeError('mcpStore is required')
    this.mcpStore = mcpStore
    this.tools = tools
    this.toolDefs = Array.isArray(toolDefs) ? toolDefs : []
    this.baseUrl = stripTrailingSlash(baseUrl)
    this.version = version
    this.enabled = enabled !== false
    this.onToolCall = typeof onToolCall === 'function' ? onToolCall : null
    this.logger = logger
    this.instructions = museMcpInstructions()
  }

  setEnabled(value) {
    this.enabled = value !== false
  }

  setBaseUrl(value) {
    this.baseUrl = stripTrailingSlash(value)
  }

  setTools(tools, toolDefs) {
    this.tools = tools || {}
    if (Array.isArray(toolDefs)) this.toolDefs = toolDefs
  }

  endpointUrl() {
    const base = stripTrailingSlash(this.baseUrl)
    return base ? `${base}/mcp` : '/mcp'
  }

  #listTools() {
    if (this.toolDefs.length > 0) return this.toolDefs
    return Object.keys(this.tools).map(name => ({
      name,
      description: name,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    }))
  }

  #originAllowed(req) {
    const rawOrigin = req.headers?.origin
    if (rawOrigin === undefined || rawOrigin === null || rawOrigin === '') return true
    if (typeof rawOrigin !== 'string') return false
    const incoming = parseOrigin(rawOrigin)
    const configured = parseOrigin(this.baseUrl)
    if (!incoming || !configured) return false
    return incoming === configured
  }

  async #authenticate(req, res) {
    const { present, token } = extractBearerToken(req.headers?.authorization)
    if (!token) {
      const challenge = present
        ? 'Bearer realm="alma-muse-mcp", error="invalid_token"'
        : 'Bearer realm="alma-muse-mcp"'
      json(res, 401, { error: 'unauthorized' }, { 'www-authenticate': challenge })
      return false
    }
    const valid = await this.mcpStore.verifyBearerToken(token)
    if (!valid) {
      json(res, 401, { error: 'unauthorized' }, {
        'www-authenticate': 'Bearer realm="alma-muse-mcp", error="invalid_token"',
      })
      return false
    }
    return true
  }

  async handle(req, res, pathname) {
    if (pathname !== '/mcp') return false
    if (!this.enabled) {
      json(res, 404, { error: 'not_found' })
      return true
    }
    if (!this.#originAllowed(req)) {
      json(res, 403, { error: 'origin_not_allowed' })
      return true
    }
    if (!await this.#authenticate(req, res)) return true

    const protocolHeader = req.headers?.['mcp-protocol-version']
    if (protocolHeader !== undefined) {
      if (typeof protocolHeader !== 'string' || !PROTOCOL_VERSIONS.includes(protocolHeader.trim())) {
        json(res, 400, rpcError(null, -32600, 'Unsupported MCP-Protocol-Version'))
        return true
      }
    }

    if (req.method === 'DELETE') {
      res.writeHead(204, { 'cache-control': 'no-store' })
      res.end()
      return true
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method_not_allowed' }, { allow: 'POST, DELETE' })
      return true
    }

    const mediaType = parseMediaType(req.headers?.['content-type'])
    if (mediaType !== 'application/json') {
      json(res, 415, { error: 'unsupported_media_type' })
      return true
    }

    let raw
    try {
      raw = await parseBody(req, MAX_BODY_BYTES)
    } catch (error) {
      if (error?.statusCode === 413) {
        json(res, 413, { error: 'payload_too_large' }, { connection: 'close' })
        req.destroy()
      } else if (error?.statusCode === 408) {
        json(res, 408, { error: 'request_timeout' }, { connection: 'close' })
        req.destroy()
      } else {
        json(res, 400, rpcError(null, -32700, 'Failed to read request body'))
      }
      return true
    }

    let message
    try {
      message = JSON.parse(raw)
    } catch {
      json(res, 400, rpcError(null, -32700, 'Parse error'))
      return true
    }

    if (!isPlainObject(message) || message.jsonrpc !== '2.0'
        || typeof message.method !== 'string' || !message.method || message.method.length > 128) {
      json(res, 400, rpcError(null, -32600, 'Invalid Request'))
      return true
    }

    const hasId = Object.hasOwn(message, 'id')
    if (hasId) {
      // MCP 2025-06-18 RequestId must be string or integer and must not be null.
      const idType = typeof message.id
      const validId = idType === 'string' || (idType === 'number' && Number.isSafeInteger(message.id))
      if (!validId) {
        json(res, 400, rpcError(null, -32600, 'Invalid Request'))
        return true
      }
    }

    if (!hasId) {
      res.writeHead(202, { 'cache-control': 'no-store' })
      res.end()
      return true
    }

    const id = message.id
    if (message.params !== undefined && !isPlainObject(message.params)) {
      json(res, 200, rpcError(id, -32602, 'Invalid params'))
      return true
    }
    const params = message.params ?? {}

    if (message.method === 'initialize') {
      if (typeof params.protocolVersion !== 'string' || !params.protocolVersion.trim()) {
        json(res, 200, rpcError(id, -32602, 'Invalid params: protocolVersion is required'))
        return true
      }
      if (params.capabilities !== undefined && !isPlainObject(params.capabilities)) {
        json(res, 200, rpcError(id, -32602, 'Invalid params: capabilities must be an object'))
        return true
      }
      if (params.clientInfo !== undefined && (!isPlainObject(params.clientInfo)
          || typeof params.clientInfo.name !== 'string' || !params.clientInfo.name.trim())) {
        json(res, 200, rpcError(id, -32602, 'Invalid params: clientInfo.name must be a non-empty string'))
        return true
      }
      const requested = params.protocolVersion.trim()
      const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION
      json(res, 200, rpcResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: this.version },
        instructions: this.instructions,
      }), { 'mcp-protocol-version': protocolVersion })
      return true
    }

    if (message.method === 'ping') {
      json(res, 200, rpcResult(id, {}))
      return true
    }

    if (message.method === 'tools/list') {
      json(res, 200, rpcResult(id, { tools: this.#listTools() }))
      return true
    }

    if (message.method === 'tools/call') {
      const name = params.name
      if (typeof name !== 'string' || !Object.hasOwn(this.tools, name) || typeof this.tools[name] !== 'function') {
        json(res, 200, rpcError(id, -32602, 'Unknown tool'))
        return true
      }
      if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
        json(res, 200, rpcError(id, -32602, 'Invalid tool arguments'))
        return true
      }
      const args = params.arguments ?? {}
      if (this.onToolCall) {
        try { this.onToolCall({ toolName: name, args }) } catch {}
      }
      const { signal, cleanup } = responseAbortSignal(req, res)
      try {
        const value = await this.tools[name](args, { signal })
        cleanup()
        json(res, 200, rpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(value) }],
          structuredContent: value,
        }))
      } catch (error) {
        cleanup()
        // Schema/argument errors remain JSON-RPC -32602; runtime tool failures return MCP isError:true.
        if (error?.rpcCode === -32602) {
          json(res, 200, rpcError(id, -32602, safeToolErrorMessage(error), safeToolErrorData(error)))
          return true
        }
        const errPayload = {
          ok: false,
          error: safeToolErrorMessage(error),
          ...(safeToolErrorData(error) ?? {}),
        }
        json(res, 200, rpcResult(id, {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(errPayload) }],
          structuredContent: errPayload,
        }))
      }
      return true
    }

    json(res, 200, rpcError(id, -32601, 'Method not found'))
    return true
  }
}

export { PROTOCOL_VERSIONS, MAX_BODY_BYTES, extractBearerToken }
