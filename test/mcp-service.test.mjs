import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import {
  McpStateStore,
  generateBearerToken,
  hashBearerToken,
  maskBearerToken,
  verifyTokenHash,
} from '../core/mcp-state.mjs'
import { MuseMcpService } from '../core/mcp-service.mjs'
import { MuseServer } from '../core/server.mjs'
import { StateStore } from '../core/state.mjs'
import { ALMA_TOOL_DEFINITIONS, createAlmaDispatchTools } from '../core/alma-tools.mjs'

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-mcp-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

async function startServer(t, { tools, toolDefs, baseUrl = 'https://muse.example.com', enabled = true } = {}) {
  const dir = await makeTempDir(t)
  const stateStore = new StateStore(path.join(dir, 'state.json'))
  const mcpStore = new McpStateStore(path.join(dir, 'mcp-state.json'))
  await stateStore.init()
  await mcpStore.init()
  const resolved = tools
    ? { tools, toolDefs: toolDefs ?? [] }
    : createAlmaDispatchTools({
        runner: async args => ({ stdout: JSON.stringify(args), stderr: '', code: 0, signal: null }),
        mcpStore,
        stateStore,
      })
  const mcp = new MuseMcpService({
    mcpStore,
    tools: resolved.tools,
    toolDefs: resolved.toolDefs,
    baseUrl,
    version: '0.1.0',
    enabled,
  })
  const bridge = Object.assign(new EventEmitter(), { connectionState: 'online', vmId: 'vm-secret-check' })
  const server = new MuseServer({ port: 0, bridge, stateStore, mcp })
  await server.listen()
  t.after(() => server.close())
  return { dir, stateStore, mcpStore, mcp, server, url: `http://127.0.0.1:${server.port}` }
}

test('McpStateStore generates, persists, verifies, masks and rotates Bearer tokens cleanly', async t => {
  const dir = await makeTempDir(t)
  const filePath = path.join(dir, 'mcp-state.json')
  let now = 1_700_000_000_000
  const store = new McpStateStore(filePath, { now: () => now })
  await store.init()

  const token = await store.getBearerToken()
  assert.match(token, /^muse_mcp_[A-Za-z0-9_-]{43}$/)
  assert.equal(await store.verifyBearerToken(token), true)
  assert.equal(await store.verifyBearerToken(`${token}x`), false)
  assert.equal(await store.verifyBearerToken(token.slice(0, -1)), false)
  assert.equal(await store.verifyBearerToken(''), false)
  assert.equal(await store.verifyBearerToken('a'.repeat(300)), false)

  const info = await store.getTokenInfo()
  assert.equal(info.hasToken, true)
  assert.equal(info.maskedToken, maskBearerToken(token))
  assert.ok(!info.maskedToken.includes(token))

  // Reloading from disk preserves token and self-heals mismatched hash.
  const raw = JSON.parse(await fs.readFile(filePath, 'utf8'))
  assert.equal(raw.bearerTokenHash, hashBearerToken(token))
  raw.bearerTokenHash = '0'.repeat(64)
  await fs.writeFile(filePath, JSON.stringify(raw), 'utf8')
  const reloaded = new McpStateStore(filePath, { now: () => now })
  assert.equal(await reloaded.verifyBearerToken(token), true)
  const healed = JSON.parse(await fs.readFile(filePath, 'utf8'))
  assert.equal(healed.bearerTokenHash, hashBearerToken(token))

  // Rotating immediately invalidates old token.
  now += 5000
  const rotated = await reloaded.rotateBearerToken()
  assert.notEqual(rotated.token, token)
  assert.equal(await reloaded.verifyBearerToken(token), false)
  assert.equal(await reloaded.verifyBearerToken(rotated.token), true)
  assert.equal(verifyTokenHash(generateBearerToken(), healed.bearerTokenHash), false)
})

test('McpStateStore tracks watched tasks, cancels watches and prunes expired terminal tasks', async t => {
  const dir = await makeTempDir(t)
  let now = 1_700_000_000_000
  const store = new McpStateStore(path.join(dir, 'mcp-state.json'), { now: () => now })
  await store.reserveTask({ task_id: 'herdr_1', kind: 'herdr' })
  await store.bindTask('herdr_1', { pane: 'hc:t57' })
  await store.reserveTask({ task_id: 'thread_old', kind: 'thread' })
  await store.releaseTask('thread_old', 'dispatch_failed')

  let info = await store.getTokenInfo()
  assert.equal(info.activeWatches, 1)

  // Advance 8 days: closed task pruned, active watch retained.
  now += 8 * 24 * 60 * 60 * 1000
  await store.upsertTask({ task_id: 'thread_2', kind: 'thread', thread_id: 'abc12345', status: 'watching' })
  const tasks = await store.listTasks()
  assert.deepEqual(tasks.map(item => item.task_id).sort(), ['herdr_1', 'thread_2'])

  const cancel = await store.cancelWatch('herdr_1')
  assert.equal(cancel.found, true)
  assert.equal(cancel.cancelled, true)
  assert.equal(cancel.task.status, 'cancelled')
  const secondCancel = await store.cancelWatch('herdr_1')
  assert.equal(secondCancel.found, true)
  assert.equal(secondCancel.cancelled, false)
  info = await store.getTokenInfo()
  assert.equal(info.activeWatches, 1)

  // A-01: cancelled watch must never be flipped back to watching by late bindTask / releaseTask
  await store.reserveTask({ task_id: 'herdr_race', kind: 'herdr' })
  await store.cancelWatch('herdr_race')
  const lateBound = await store.bindTask('herdr_race', { pane: 'hc:t88' })
  assert.equal(lateBound.status, 'cancelled')
  assert.equal(lateBound.pane, 'hc:t88')
  const lateReleased = await store.releaseTask('herdr_race', 'dispatch_failed')
  assert.equal(lateReleased.status, 'cancelled')
})

test('McpStateStore never silently evicts active tasks and enforces explicit active watch limit (A-02)', async t => {
  const dir = await makeTempDir(t)
  const store = new McpStateStore(path.join(dir, 'mcp-state.json'))
  await store.init()
  for (let i = 0; i < 100; i += 1) {
    await store.reserveTask({ task_id: `active_${i}`, kind: 'thread' })
  }
  await assert.rejects(
    () => store.reserveTask({ task_id: 'active_overflow', kind: 'thread' }),
    err => err.code === 'MCP_WATCH_LIMIT_REACHED' && err.rpcCode === -32006,
  )
  const tasks = await store.listTasks()
  assert.equal(tasks.length, 100)
  assert.ok(tasks.some(task => task.task_id === 'active_0'))
  assert.ok(tasks.some(task => task.task_id === 'active_99'))
})

test('MuseMcpService enforces Bearer auth, Origin defense, HTTP methods and Streamable HTTP JSON-RPC 2.0', async t => {
  let abortObserved = null
  const customTools = {
    echo: async (args, ctx) => {
      abortObserved = ctx.signal.aborted
      return { echoed: args }
    },
    invalid_arg: async () => {
      throw Object.assign(new TypeError('bad field'), { rpcCode: -32602 })
    },
    fs_error: async () => {
      throw Object.assign(new Error('missing file'), { code: 'ENOENT' })
    },
    timeout_error: async () => {
      throw Object.assign(new Error('CLI timed out'), {
        code: 'ALMA_CLI_TIMEOUT',
        rpcCode: -32004,
        ambiguous: true,
      })
    },
  }
  const { mcpStore, mcp, url } = await startServer(t, { tools: customTools })
  const token = await mcpStore.getBearerToken()
  const auth = { authorization: `Bearer ${token}` }

  // Auth failures
  const noAuth = await fetch(`${url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(noAuth.status, 401)
  assert.equal(noAuth.headers.get('www-authenticate'), 'Bearer realm="alma-muse-mcp"')

  const badAuth = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { authorization: 'Bearer wrong_token', 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(badAuth.status, 401)
  assert.match(badAuth.headers.get('www-authenticate'), /invalid_token/)

  const queryToken = await fetch(`${url}/mcp?access_token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(queryToken.status, 401)

  // Origin defense (DNS rebinding)
  const evilOrigin = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, origin: 'https://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  })
  assert.equal(evilOrigin.status, 403)

  const goodOrigin = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, origin: 'https://muse.example.com', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  })
  assert.equal(goodOrigin.status, 200)
  assert.deepEqual(await goodOrigin.json(), { jsonrpc: '2.0', id: 1, result: {} })

  // Methods & protocol header
  const getRes = await fetch(`${url}/mcp`, { method: 'GET', headers: auth })
  assert.equal(getRes.status, 405)
  assert.equal(getRes.headers.get('allow'), 'POST, DELETE')
  assert.equal(getRes.headers.get('access-control-allow-origin'), null)

  const delRes = await fetch(`${url}/mcp`, { method: 'DELETE', headers: auth })
  assert.equal(delRes.status, 204)

  const badVer = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'mcp-protocol-version': '1999-01-01', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
  })
  assert.equal(badVer.status, 400)
  assert.equal((await badVer.json()).error.code, -32600)

  // Content-type (strict media-type parsing, A-08), parse error, batch & invalid ID rejection (A-03), notification 202
  const missingCt = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  })
  assert.equal(missingCt.status, 415)

  const fakeCt = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'text/plain; charset=utf-8; hint=application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  })
  assert.equal(fakeCt.status, 415)

  const badJson = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json; charset=utf-8' },
    body: '{not-json',
  })
  assert.equal(badJson.status, 400)
  assert.equal((await badJson.json()).error.code, -32700)

  const nullId = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: null, method: 'ping' }),
  })
  assert.equal(nullId.status, 400)
  assert.equal((await nullId.json()).error.code, -32600)

  const floatId = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1.5, method: 'ping' }),
  })
  assert.equal(floatId.status, 400)
  assert.equal((await floatId.json()).error.code, -32600)

  const batchReq = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]),
  })
  assert.equal(batchReq.status, 400)
  assert.equal((await batchReq.json()).error.code, -32600)

  const notif = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  })
  assert.equal(notif.status, 202)
  assert.equal(await notif.text(), '')

  // Initialize validation (A-05) and negotiation
  const badInit = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'i0', method: 'initialize', params: {} }),
  })
  assert.equal((await badInit.json()).error.code, -32602)

  const initRes = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'i1',
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'muse', version: '1.0' } },
    }),
  })
  assert.equal(initRes.status, 200)
  assert.equal(initRes.headers.get('mcp-protocol-version'), '2025-06-18')
  const initBody = await initRes.json()
  assert.equal(initBody.result.protocolVersion, '2025-06-18')
  assert.deepEqual(initBody.result.capabilities, { tools: {} })
  assert.equal(initBody.result.serverInfo.name, 'alma-muse-plugin')
  assert.doesNotMatch(initBody.result.instructions, /dot_/)

  const callEcho = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'c1', method: 'tools/call', params: { name: 'echo', arguments: { ok: 1 } } }),
  })
  const echoJson = await callEcho.json()
  assert.equal(abortObserved, false)
  assert.deepEqual(echoJson.result.structuredContent, { echoed: { ok: 1 } })
  assert.deepEqual(JSON.parse(echoJson.result.content[0].text), { echoed: { ok: 1 } })

  // Schema / unknown tool errors remain JSON-RPC -32602
  const callUnknown = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'c2', method: 'tools/call', params: { name: 'nope', arguments: {} } }),
  })
  assert.equal((await callUnknown.json()).error.code, -32602)

  const callInvalid = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'c3', method: 'tools/call', params: { name: 'invalid_arg', arguments: {} } }),
  })
  assert.equal((await callInvalid.json()).error.code, -32602)

  // Runtime tool execution failures return MCP tool result with isError: true (A-04)
  const callFsErr = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'c4', method: 'tools/call', params: { name: 'fs_error', arguments: {} } }),
  })
  const fsErrJson = await callFsErr.json()
  assert.equal(fsErrJson.error, undefined)
  assert.equal(fsErrJson.result.isError, true)
  assert.equal(fsErrJson.result.structuredContent.ok, false)
  assert.equal(fsErrJson.result.structuredContent.code, 'ENOENT')

  const callTimeout = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'c5', method: 'tools/call', params: { name: 'timeout_error', arguments: {} } }),
  })
  const timeoutJson = await callTimeout.json()
  assert.equal(timeoutJson.error, undefined)
  assert.equal(timeoutJson.result.isError, true)
  assert.equal(timeoutJson.result.structuredContent.code, 'ALMA_CLI_TIMEOUT')
  assert.equal(timeoutJson.result.structuredContent.ambiguous, true)

  // Oversized payload > 1 MiB
  const huge = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'big', method: 'ping', params: { blob: 'x'.repeat(1024 * 1024 + 32) } }),
  })
  assert.equal(huge.status, 413)

  // Disabled hides /mcp
  mcp.setEnabled(false)
  const disabledRes = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'd1', method: 'ping' }),
  })
  assert.equal(disabledRes.status, 404)
})

test('MuseServer enforces proxy isolation on /v1 and /health while exposing only /mcp through proxies', async t => {
  const { mcpStore, url } = await startServer(t)
  const token = await mcpStore.getBearerToken()

  // /mcp works through Cloudflare proxy headers with valid Bearer token
  const proxiedMcp = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'cf-connecting-ip': '203.0.113.10',
      'x-forwarded-for': '203.0.113.10',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  assert.equal(proxiedMcp.status, 200)
  const toolsBody = await proxiedMcp.json()
  assert.equal(toolsBody.result.tools.length, ALMA_TOOL_DEFINITIONS.length)
  assert.equal(toolsBody.result.tools.length, 14)

  // /v1/* and /health reject proxy headers with 403
  const proxiedV1 = await fetch(`${url}/v1/models`, { headers: { 'cf-connecting-ip': '203.0.113.10' } })
  assert.equal(proxiedV1.status, 403)
  const proxiedHealth = await fetch(`${url}/health`, { headers: { 'x-forwarded-for': '203.0.113.10' } })
  assert.equal(proxiedHealth.status, 403)

  // Local /health returns non-secret mcp summary and never exposes token or hash
  const localHealth = await fetch(`${url}/health`)
  assert.equal(localHealth.status, 200)
  const healthText = await localHealth.text()
  assert.ok(!healthText.includes(token))
  assert.ok(!healthText.includes(hashBearerToken(token)))
  const health = JSON.parse(healthText)
  assert.deepEqual(health.mcp, { enabled: true, endpoint: 'https://muse.example.com/mcp' })

  // Pure Bearer mode exposes zero OAuth / well-known endpoints
  for (const hidden of ['/.well-known/oauth-protected-resource', '/oauth/authorize', '/oauth/register', '/oauth/token']) {
    const res = await fetch(`${url}${hidden}`)
    assert.equal(res.status, 404, `${hidden} must be 404 in pure Bearer mode`)
  }
})
