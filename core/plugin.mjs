import path from 'node:path'
import { createAlmaRunner, discoverMuseBot } from './alma-cli.mjs'
import { createAlmaDispatchTools, createDispatchRunner } from './alma-tools.mjs'
import { ApprovalsManager } from './approvals.mjs'
import { MuseMcpService } from './mcp-service.mjs'
import { McpStateStore } from './mcp-state.mjs'
import { createHerdrWatcherRunner, McpCompletionWatcher } from './mcp-watcher.mjs'
import { MirrorCoordinator } from './mirror.mjs'
import { MuseBridgeClient } from './muse-bridge.mjs'
import { OpenAICompatServer } from './openai-compat.mjs'
import { disposeOf, isMuseChatTarget, OriginBinder } from './origin.mjs'
import { bindMusePanel, connectionLabel, displayName, panelPage } from './panel.mjs'
import { ProactiveSync } from './proactive.mjs'
import { MuseServer } from './server.mjs'
import { isNotifyThreadId, StateStore } from './state.mjs'
import { LatencyLogger } from './telemetry.mjs'

export { isMuseChatTarget }

const defaults = {
  enabled: true, port: 49726, musePythonPath: '', replyTimeoutSec: 180, smoothStream: true,
  cleanContext: true, keepTimestampHint: false,
  uploadMedia: true, downloadMedia: true, enableApprovals: true, proactivePush: true, defaultNotifyThreadId: '',
  syncExternalUserMessages: true, downloadExternalUserMedia: false,
  systemNotifyMode: 'urgent', choiceReplyMapping: true, enableTelemetry: true,
  sessionRoutingMode: 'main', museWebUrl: 'https://muse.ai',
  mcpEnabled: true, mcpBaseUrl: 'https://muse.example.com', mcpWakeOnComplete: true,
}
const icon = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 18V6l9 10 9-10v12M12 3v5M9.5 5.5h5"/></svg>'
const routing = value => value === 'side_chat' ? 'side_chat' : 'main'
const threadId = value => value?.threadId ?? value?.id ?? value?.thread?.id

function watchVisibility(context, status, toolbar, keep, threadTitles) {
  const rememberTitle = input => {
    const id = threadId(input)
    const title = input?.thread?.title ?? input?.title
    if (id && typeof title === 'string' && title.trim()) threadTitles.set(id, title.trim())
  }
  let active, epoch = 0, disposed = false
  const apply = visible => {
    if (disposed) return
    for (const item of [status, toolbar]) visible ? item.show() : item.hide()
  }
  const select = input => {
    const seq = ++epoch
    rememberTitle(input)
    active = threadId(input)
    const target = input?.thread ?? input
    if (target?.model || target?.providerId) return apply(isMuseChatTarget(target))
    apply(false)
    if (active && context.chat?.getThread) {
      void Promise.resolve().then(() => context.chat.getThread(active)).then(thread => {
        if (epoch !== seq || disposed) return
        rememberTitle(thread)
        apply(isMuseChatTarget(thread))
      }).catch(() => {})
    }
  }
  async function checkActive({ created, deleted } = {}) {
    if (!context.chat?.getActiveThread) return
    const seq = epoch
    try {
      const current = await context.chat.getActiveThread()
      if (disposed || epoch !== seq || !current || (deleted && current.id === deleted)) return
      if (created && current.id !== threadId(created)) return
      select(created ? { ...current, ...created } : current)
    } catch { /* No active chat during host startup. */ }
  }
  keep(() => { disposed = true; epoch++; threadTitles.clear() })
  const listen = (name, fn) => keep(context.events.on(name, fn))
  listen('thread.activated', select)
  listen('thread.created', created => {
    rememberTitle(created)
    return checkActive({ created })
  })
  listen('thread.deleted', input => {
    const deleted = threadId(input)
    threadTitles.delete(deleted)
    if (active !== deleted) return
    active = undefined
    epoch++
    apply(false)
    return checkActive({ deleted })
  })
  for (const name of ['chat.message.willSend', 'chat.system.transform']) {
    listen(name, input => {
      if (!active || threadId(input) !== active || (!input.providerId && !input.model)) return
      epoch++
      apply(isMuseChatTarget(input))
    })
  }
  return checkActive()
}

export async function activate(context, deps = {}) {
  const settings = {}
  for (const [key, fallback] of Object.entries(defaults)) {
    settings[key] = (await context.settings.get(key, fallback)) ?? fallback
  }
  if (settings.enabled === false) return { dispose() {} }

  const logger = context.logger
  const handles = []
  const keep = handle => { handles.push(handle); return handle }
  const controller = new AbortController()
  const threadTitles = new Map()
  const telemetry = deps.telemetry ?? new LatencyLogger({ enabled: settings.enableTelemetry })
  const discoverDmThreadId = deps.discoverDmThreadId ?? (async () => {
    const bot = await discoverMuseBot({ fetchImpl: deps.fetchImpl, almaApiBase: deps.almaApiBase, signal: controller.signal })
    return bot?.dmThreadId ?? null
  })
  const conversation = { telemetry, choiceReplyMapping: settings.choiceReplyMapping, discoverDmThreadId }
  let disposed = false, stopping, binding, server, compat, proactive, approvals, bridge, status
  const dispose = () => stopping ??= (async () => {
    disposed = true
    controller.abort()
    const cleanup = []
    for (const handle of handles.reverse()) {
      try { cleanup.push(disposeOf(handle)) } catch { logger?.warn?.('Muse host handle cleanup failed') }
    }
    // Stop the child concurrently so a pending download cannot block HTTP shutdown.
    cleanup.push(server?.close(), proactive?.dispose(), bridge?.stop())
    const results = await Promise.allSettled(cleanup)
    // Closing the FIFO can produce one last turn_done; flush it after close.
    try { await telemetry?.drain() } catch { logger?.warn?.('Muse latency flush failed') }
    if (results.some(r => r.status === 'rejected')) logger?.warn?.('Muse cleanup incomplete')
  })()

  function update() {
    if (disposed || !status) return
    const count = approvals.pending.length
    const busy = ({ thinking: '思考中', replying: '回复中' })[compat.activity.phase]
    const label = count ? `${count}条待审批` : busy || connectionLabel(bridge.connectionState)
    status.text = `${displayName(bridge.identity)} · ${label}`
    status.tooltip = '打开 Muse 控制面板'
    void binding?.pushSnapshot()
  }

  try {
    telemetry.setEnabled(settings.enableTelemetry)
    const stateStore = deps.stateStore ?? new StateStore()
    await stateStore.init()
    const mcpStore = deps.mcpStore ?? new McpStateStore(
      deps.stateStore ? path.join(path.dirname(deps.stateStore.path), 'mcp-state.json') : undefined,
    )
    let mcpReady = settings.mcpEnabled !== false
    if (mcpReady) {
      try {
        await mcpStore.init()
      } catch {
        mcpReady = false
        logger?.warn?.('Muse MCP state initialization failed; MCP orchestration disabled until fixed')
      }
    }
    let currentDefaultNotifyThreadId = settings.defaultNotifyThreadId
    let currentWakeOnComplete = settings.mcpWakeOnComplete !== false
    const runner = deps.runner ?? createAlmaRunner({ signal: controller.signal })
    const dispatchRunner = deps.dispatchRunner ?? deps.runner ?? createDispatchRunner({ signal: controller.signal })
    // Only the watcher needs tab_id/sleeping identity from the loopback API.
    // When tests inject a custom runner without fetchImpl/almaApiBase, keep
    // the injected runner unwrapped so unit tests never hit a real port.
    const useHerdrApi = Boolean(deps.fetchImpl || deps.almaApiBase || (!deps.runner && !deps.dispatchRunner))
    const watcherRunner = useHerdrApi
      ? createHerdrWatcherRunner(dispatchRunner, { almaApiBase: deps.almaApiBase, fetchImpl: deps.fetchImpl })
      : dispatchRunner
    bridge = deps.bridge ?? new MuseBridgeClient({ pythonPath: settings.musePythonPath, stateStore, logger })
    bridge.sessionRoutingMode = routing(settings.sessionRoutingMode)
    const mirror = keep(deps.mirror ?? new MirrorCoordinator())
    const watcher = keep(deps.watcher ?? new McpCompletionWatcher({
      mcpStore,
      runner: watcherRunner,
      bridge,
      mirror,
      context,
      enabled: mcpReady && currentWakeOnComplete,
      isMainChatBusy: () => compat?.activity?.phase && compat.activity.phase !== 'idle',
      logger,
      onChange: update,
    }))
    const { tools: mcpTools, toolDefs: mcpToolDefs } = createAlmaDispatchTools({
      runner: dispatchRunner,
      mcpStore,
      stateStore,
      watcher,
      resolveAuthorizedNotifyThread: async requested => {
        if (requested) return requested
        return isNotifyThreadId(currentDefaultNotifyThreadId) ? currentDefaultNotifyThreadId : null
      },
    })
    const mcp = deps.mcp ?? new MuseMcpService({
      mcpStore,
      tools: mcpTools,
      toolDefs: mcpToolDefs,
      baseUrl: settings.mcpBaseUrl,
      enabled: mcpReady,
      logger,
    })
    const common = { bridge, stateStore, runner, logger, downloadDir: deps.downloadDir,
      downloadMedia: settings.downloadMedia, museWebUrl: settings.museWebUrl }
    proactive = new ProactiveSync({ ...common, mirror, enabled: settings.proactivePush, defaultNotifyThreadId: settings.defaultNotifyThreadId,
      syncExternalUserMessages: settings.syncExternalUserMessages,
      downloadExternalUserMedia: settings.downloadExternalUserMedia,
      systemNotifyMode: settings.systemNotifyMode, onChoicesObserved: (sid, state) => compat.rememberChoices(sid, state),
      fetchImpl: deps.fetchImpl, almaApiBase: deps.almaApiBase, onChange: update })
    approvals = keep(new ApprovalsManager({ bridge, enabled: settings.enableApprovals, logger,
      remind: (text, valid, options) => proactive.remind(text, valid, options) }))
    const origins = keep(new OriginBinder(context))
    compat = new OpenAICompatServer({ ...common, ...conversation, mirror, origins, getThreadTitle: id => threadTitles.get(id),
      uploadMedia: settings.uploadMedia, replyTimeoutSec: settings.replyTimeoutSec,
      smoothStream: settings.smoothStream, cleanContext: settings.cleanContext, keepTimestampHint: settings.keepTimestampHint,
      onActivity: update,
      onTurnStart: sid => proactive.beginTurn(sid), onConsumedSeq: (sid, seq) => proactive.markConsumed(sid, seq),
      onTurnComplete: id => {
        if (disposed) return
        watcher.onMainChatIdle?.()
        if (id) return proactive.onThreadIdle(id)
      },
    })
    await watcher.start?.()
    server = new MuseServer({ ...conversation, port: settings.port, bridge, compat, proactive, approvals, mcp })
    await server.listen()
    keep(context.providers.register({
      id: 'muse-ai', name: 'Muse', authType: 'none', sdkType: 'openai-compatible',
      isAuthenticated: async () => true,
      getModels: async () => [{ id: 'muse', name: 'Muse', capabilities: {
        streaming: true, reasoning: false, functionCalling: true, vision: true,
      } }],
      getSDKConfig: async () => ({ baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: server.localApiKey }),
    }))
    const panel = keep(context.ui.createPanel({ id: 'muse', title: 'Muse', icon, html: panelPage() }))
    status = keep(context.ui.createStatusBarItem({ id: 'muse-status', alignment: 'left', priority: 50 }))
    status.hide()
    status.command = `${context.id ?? 'alma-muse-plugin'}.openPanel`
    const open = async () => { await panel.show(); await binding.pushSnapshot() }
    const toolbar = keep(context.ui.createToolbarButton({ id: 'muse-panel', icon, tooltip: 'Muse 控制面板', onClick: open }))
    toolbar.hide()
    const openCloud = async () => {
      const url = new URL(settings.museWebUrl)
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid Muse URL')
      await context.ui.openExternal(url.href)
    }
    binding = keep(bindMusePanel(panel, { ...conversation, bridge, approvals, proactive, stateStore, compat, server, openCloud, logger, mcp, mcpStore }))
    keep(approvals.observe(update))
    bridge.on('connection', update)
    keep(() => bridge.off('connection', update))
    keep(context.commands.register('openPanel', open))
    keep(context.commands.register('status', async () => {
      await open()
      return status.text
    }))
    keep(context.commands.register('reconnect', async () => {
      try { await bridge.reconnect() } finally { update() }
    }))
    const active = watchVisibility(context, status, toolbar, keep, threadTitles)
    const hot = {
      defaultNotifyThreadId: value => {
        currentDefaultNotifyThreadId = value
        proactive.setDefaultThreadId(value)
      },
      proactivePush: value => proactive.setEnabled(value),
      syncExternalUserMessages: value => proactive.setSyncExternalUserMessages(value),
      downloadExternalUserMedia: value => proactive.setDownloadExternalUserMedia(value),
      systemNotifyMode: value => proactive.setSystemNotifyMode(value),
      choiceReplyMapping: value => { compat.choiceReplyMapping = value !== false },
      enableTelemetry: value => telemetry.setEnabled(value !== false),
      uploadMedia: value => { compat.uploadMedia = value !== false },
      downloadMedia: value => { proactive.setDownloadMedia(value); compat.downloadMedia = !!value },
      cleanContext: value => { compat.cleanContext = value !== false },
      keepTimestampHint: value => { compat.keepTimestampHint = value === true },
      enableApprovals: value => {
        approvals.setEnabled(value)
        if (value && bridge.connectionState === 'online') void approvals.refresh().catch(() => logger?.warn?.('Muse approval refresh failed'))
      },
      sessionRoutingMode: value => { bridge.sessionRoutingMode = routing(value) },
      mcpEnabled: async value => {
        if (value === false) {
          mcp.setEnabled(false)
          watcher.setEnabled?.(false)
          return
        }
        try {
          await mcpStore.init()
          mcp.setEnabled(true)
          watcher.setEnabled?.(currentWakeOnComplete)
        } catch {
          mcp.setEnabled(false)
          watcher.setEnabled?.(false)
          logger?.warn?.('Muse MCP state initialization failed; MCP remains disabled')
        }
      },
      mcpBaseUrl: value => mcp.setBaseUrl(value),
      mcpWakeOnComplete: value => {
        currentWakeOnComplete = value !== false
        watcher.setEnabled?.(mcp.enabled && currentWakeOnComplete)
      },
    }
    keep(context.settings.onDidChange?.(async event => {
      const keys = typeof event === 'string' ? [event] : event?.key ? [event.key] : Object.keys(event ?? hot)
      for (const key of keys) {
        if (!Object.hasOwn(hot, key)) continue
        const value = await context.settings.get(key, defaults[key])
        if (disposed) return
        await hot[key](value ?? defaults[key])
      }
      update()
    }))
    update()
    void Promise.resolve().then(() => {
      if (!disposed) return bridge.start()
    }).catch(() => {
      if (!disposed) logger?.warn?.('Muse bridge unavailable; use the control panel to reconnect')
    }).finally(() => {
      update()
      if (!disposed && bridge.connectionState === 'online') bridge.warmMain?.()
    })
    await active
    return { dispose, server, bridge, proactive, approvals, mcp, mcpStore, watcher }
  } catch (error) {
    await dispose()
    throw error
  }
}

export default { activate }
