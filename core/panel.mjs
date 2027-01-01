import { disposeOf } from './origin.mjs'

export function displayName(identity) {
  const name = [identity?.assistant?.name, identity?.assistant_name, identity?.display_name,
    identity?.name, identity?.agent?.name, identity].find(v => typeof v === 'string' && v.trim())
  return name?.trim().slice(0, 48) || 'Muse'
}

export function connectionLabel(state) {
  return ({ online: '在线', auth_needed: 'Cookie已过期', starting: '连接中', connecting: '连接中' })[state] ?? '离线'
}

// Host-only data is sent via postMessage, never interpolated into the document.
export function panelPage() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
*{box-sizing:border-box}body{margin:0;padding:16px 14px;color:var(--alma-foreground,#20312f);background:var(--alma-background,#f6f8f8);font:13px/1.65 system-ui,sans-serif;overflow-wrap:anywhere}
section{background:var(--alma-card,#fff);border:1px solid var(--alma-border,#dde6e3);border-radius:14px;padding:14px;margin-bottom:12px}
header,.actions{display:flex;gap:7px;align-items:center;flex-wrap:wrap}header{justify-content:space-between}h1,h2,p{margin:0}h1{font-size:20px;font-weight:650}h2{font-size:14px;font-weight:650}small,.sub{color:var(--alma-muted-foreground,#62736d);font-size:12px}#badge{background:var(--alma-muted,#edf1f0);border-radius:20px;padding:3px 10px;font-size:12px}#badge[data-state=online]{color:#087054;background:#dcf6e9}#auth,#badge[data-state=auth_needed]{background:#fff2d7;color:#874910}#auth{padding:9px 11px;border-radius:9px;margin-top:9px}
article{border-top:1px solid var(--alma-border,#dde6e3);padding:10px 0 2px;margin-top:9px}article p{white-space:pre-wrap}button{color:inherit;background:transparent;cursor:pointer;border:1px solid var(--alma-border,#cad9d4);border-radius:8px;padding:6px 10px;font:inherit}button:hover{background:var(--alma-muted,#edf4f2)}button:disabled{opacity:.52;cursor:wait}button.primary{background:#16755f;color:white;border-color:transparent}button.deny{color:var(--alma-destructive,#bc443f)}.actions{margin-top:10px}#feedback{margin-top:7px}#feedback:empty{display:none}.row{display:grid;grid-template-columns:6em 1fr;gap:8px;margin-top:5px}.row span:last-child{text-align:right}code{font-size:12px}
</style></head><body>
<section><header><h1 id="name">Muse</h1><span id="badge">连接中</span></header><small id="vm"></small>
<div id="auth" hidden>请更新 <code>~/.config/muse-cli/cookies.txt</code>，然后点击「重新连接」。</div>
<div class="actions"><button class="primary" id="reconnect">重新连接</button><button id="refresh">刷新状态</button><button id="open_cloud">打开 muse.ai</button></div><p role="status" id="feedback"></p></section>
<section><header><h2>待处理云端审批</h2><small id="count"></small></header><div id="approvals"></div></section>
<section><header><h2>当前对话与通道</h2><button class="deny" id="cancel_turn" hidden disabled>中断当前回复</button></header><div id="chat"></div></section>
<section><header><h2>MCP 调度通道（Muse 专用）</h2><small id="mcp_state"></small></header><div id="mcp_info"></div><p id="mcp_token_box" hidden><code id="mcp_token_value"></code></p><div class="actions"><button id="mcp_reveal">显示 Token</button><button id="mcp_copy" hidden>复制 Token</button><button class="deny" id="mcp_rotate">轮换 Token</button><button id="mcp_rotate_cancel" hidden>取消轮换</button></div></section>
<section><h2>最近主动推送</h2><div id="recent"></div></section>
<script>
const host=window.alma, byId=id=>document.getElementById(id), busy=new Set()
const el=(parent,tag,text,cls)=>{const n=document.createElement(tag);if(cls)n.className=cls;n.textContent=text??'';parent.appendChild(n);return n}
let snapshot, revealedToken='', confirmRotate=false
function send(action,fields={}){
  const key=fields.id??action
  if(busy.has(key))return
  busy.add(key);byId('feedback').textContent='处理中…'
  if(snapshot)render(snapshot)
  host.postMessage({action,...fields})
}
for(const action of ['refresh','reconnect','open_cloud','cancel_turn'])byId(action).onclick=()=>{if(!byId(action).disabled)send(action)}
byId('mcp_reveal').onclick=()=>{
  if(byId('mcp_reveal').disabled)return
  confirmRotate=false
  if(revealedToken){
    revealedToken=''
    byId('mcp_token_value').textContent=''
    byId('mcp_token_box').hidden=true
    byId('mcp_copy').hidden=true
    if(snapshot)render(snapshot)
    return
  }
  send('mcp_reveal')
}
byId('mcp_copy').onclick=()=>{
  if(!revealedToken)return
  if(typeof navigator!=='undefined'&&navigator.clipboard&&navigator.clipboard.writeText){
    navigator.clipboard.writeText(revealedToken).then(()=>{byId('feedback').textContent='已复制 MCP Bearer Token。'}).catch(()=>{byId('feedback').textContent='剪贴板写入失败，请手动选中复制。'})
  }else{
    byId('feedback').textContent='请手动选中上方 Token 复制。'
  }
}
byId('mcp_rotate').onclick=()=>{
  if(byId('mcp_rotate').disabled)return
  if(!confirmRotate){
    confirmRotate=true
    byId('feedback').textContent='再次点击确认轮换：旧 Token 会立即失效，Muse 侧需重新更新。'
    if(snapshot)render(snapshot)
    return
  }
  confirmRotate=false
  send('mcp_rotate')
}
byId('mcp_rotate_cancel').onclick=()=>{
  confirmRotate=false
  byId('feedback').textContent='已取消轮换。'
  if(snapshot)render(snapshot)
}
function row(parent,key,value){const r=el(parent,'div','','row');el(r,'span',key,'sub');el(r,'span',value)}
function duration(ms){
  if(!Number.isFinite(ms))return '—'
  return ms<1000?Math.round(ms)+'ms':(ms/1000).toFixed(1)+'s'
}
function render(s){
  snapshot=s;byId('name').textContent=s.name;byId('badge').textContent=s.label;byId('badge').dataset.state=s.connectionState
  byId('vm').textContent='VM · '+(s.vmId||'尚未连接');byId('auth').hidden=s.connectionState!=='auth_needed'
  for(const action of ['refresh','reconnect','open_cloud'])byId(action).disabled=busy.has(action)
  const approvals=byId('approvals');approvals.replaceChildren();byId('count').textContent=s.pending.length+' 条'
  if(!s.pending.length)el(approvals,'p',s.approvalsEnabled?'暂无待处理审批':'审批已关闭','sub')
  for(const a of s.pending){
    const card=el(approvals,'article');el(card,'strong',a.title||'Muse 审批')
    if(a.action!==a.title)el(card,'p',a.action)
    if(a.summary)el(card,'p',a.summary,'sub')
    for(const d of a.details||[])row(card,d.label,d.value)
    const remaining=a.expires_at_ms>0?Math.ceil((a.expires_at_ms-Date.now())/1000):null
    el(card,'small',remaining===null?'未指定截止时间':remaining<=0?'已过期':'剩余 '+remaining+' 秒')
    const actions=el(card,'div','','actions')
    for(const opt of a.options||[]){
      const label=({allow_once:'允许一次',allow_always:'始终允许',deny:'拒绝'})[opt.kind]||opt.label||opt.kind
      const btn=el(actions,'button',label+(opt.scope?' · '+opt.scope:''),opt.kind==='deny'?'deny':'')
      btn.disabled=busy.has(a.id)||(remaining!==null&&remaining<=0)
      btn.onclick=()=>send('approval_decide',{id:a.id,decision:opt.kind,revision:a.revision,scope:opt.scope})
    }
  }
  const chat=byId('chat');chat.replaceChildren()
  const phase=s.activity?.phase, cancel=byId('cancel_turn')
  cancel.hidden=phase!=='thinking'&&phase!=='replying'
  cancel.disabled=cancel.hidden||busy.has('cancel_turn')
  row(chat,'聊天状态',({thinking:'思考中',replying:'回复中'})[phase]||'空闲')
  row(chat,'排队推送',s.queued);row(chat,'会话模式',s.mode)
  row(chat,'系统通知',({off:'关闭',urgent:'仅急事与审批',all:'全部'})[s.systemNotifyMode])
  const latency=s.latency
  row(chat,'最近耗时',latency?'首字 '+duration(latency.first_body_ms)+' · 总计 '+duration(latency.total_ms)+'（排队 '+duration(latency.queue_wait_ms)+'）':'暂无记录')
  row(chat,'回环端口',s.port);row(chat,'状态文件',s.statePath)
  const mcpInfo=byId('mcp_info');mcpInfo.replaceChildren()
  const mcp=s.mcp
  byId('mcp_state').textContent=mcp?(mcp.error?'状态文件异常':mcp.enabled?'已启用 · Bearer 鉴权':'已停用'):'未配置'
  if(!mcp){
    el(mcpInfo,'p','MCP 调度服务未初始化','sub')
  }else{
    row(mcpInfo,'公网端点',mcp.endpoint||'—')
    row(mcpInfo,'本地路由','http://127.0.0.1:'+s.port+'/mcp')
    const tokenLabel=mcp.error?'状态读取失败':mcp.maskedToken||(mcp.hasToken?'已配置（仅摘要，不可查看）':'尚未生成')
    row(mcpInfo,'当前密钥',tokenLabel)
    row(mcpInfo,'更新时间',mcp.createdAt?new Date(mcp.createdAt).toLocaleString():'—')
    row(mcpInfo,'监听任务',String(mcp.activeWatches??0))
  }
  const mcpBusy=busy.has('mcp_reveal')||busy.has('mcp_rotate')
  byId('mcp_reveal').disabled=!mcp||!mcp.enabled||!mcp.canReveal||mcpBusy
  byId('mcp_rotate').disabled=!mcp||!mcp.enabled||Boolean(mcp.error)||mcpBusy
  byId('mcp_reveal').textContent=revealedToken?'隐藏 Token':'显示 Token'
  byId('mcp_rotate').textContent=confirmRotate?'确认轮换（旧密钥立即失效）':'轮换 Token'
  byId('mcp_rotate_cancel').hidden=!confirmRotate||mcpBusy
  byId('mcp_token_box').hidden=!revealedToken
  byId('mcp_copy').hidden=!revealedToken
  const recent=byId('recent');recent.replaceChildren()
  if(!s.recent.length)el(recent,'p','暂无主动推送','sub')
  for(const item of s.recent){const card=el(recent,'article');el(card,'small',new Date(item.at).toLocaleString()+' · '+(item.sessionId||'main'));el(card,'p',item.text);if(item.status!=='delivered')el(card,'small',({no_target:'未找到线程',expired:'已超时',overflow:'队列已满',failed:'未送达',mirrored:'已成对镜像',sidebar_only:'仅侧栏记录（无回复）',mirror_fallback:'已拦截防重发'})[item.status]||'');for(const note of item.notes||[])el(card,'p',note,'sub')}
}
host.onMessage(msg=>{
  if(msg.type==='snapshot')render(msg)
  if(msg.type==='mcp_token'){
    revealedToken=msg.token||''
    byId('mcp_token_value').textContent=revealedToken
    if(snapshot)render(snapshot)
  }
  if(msg.type==='result'){busy.delete(msg.id??msg.action);byId('feedback').textContent=msg.message;if(snapshot)render(snapshot)}
})
const clock=setInterval(()=>{if(snapshot?.pending.length)render(snapshot)},1000)
window.addEventListener('pagehide',()=>clearInterval(clock),{once:true})
host.postMessage({action:'ready'})
</script></body></html>`
}

export function bindMusePanel(panel, { bridge, approvals, proactive, stateStore, compat, server, telemetry, openCloud, logger, mcp, mcpStore }) {
  let disposed = false
  let revision = 0
  const post = msg => { if (!disposed) return panel.postMessage(msg) }
  async function pushSnapshot() {
    if (disposed) return
    const n = ++revision
    try {
      const recent = await stateStore.read(state => state.recentProactive)
      let mcpSnapshot = null
      if (mcp) {
        if (!mcp.enabled) {
          mcpSnapshot = {
            enabled: false,
            endpoint: mcp.endpointUrl(),
            hasToken: false,
            canReveal: false,
            maskedToken: null,
            createdAt: null,
            activeWatches: 0,
          }
        } else if (mcpStore) {
          try {
            const mcpInfo = await mcpStore.getTokenInfo()
            mcpSnapshot = {
              enabled: true,
              endpoint: mcp.endpointUrl(),
              hasToken: Boolean(mcpInfo?.hasToken),
              canReveal: Boolean(mcpInfo?.canReveal),
              maskedToken: mcpInfo?.maskedToken ?? null,
              createdAt: mcpInfo?.createdAt ?? null,
              activeWatches: mcpInfo?.activeWatches ?? 0,
            }
          } catch {
            mcpSnapshot = {
              enabled: true,
              endpoint: mcp.endpointUrl(),
              error: true,
              hasToken: false,
              canReveal: false,
              maskedToken: null,
              createdAt: null,
              activeWatches: 0,
            }
          }
        }
      }
      if (n !== revision || disposed) return
      await post({ type: 'snapshot', name: displayName(bridge.identity), label: connectionLabel(bridge.connectionState),
        vmId: bridge.vmId, connectionState: bridge.connectionState, pending: approvals.pending,
        approvalsEnabled: approvals.enabled, queued: proactive.queuedCount(), mode: bridge.sessionRoutingMode,
        systemNotifyMode: proactive.systemNotifyMode, latency: telemetry?.lastSummary() ?? null,
        activity: { phase: compat.activity.phase },
        mcp: mcpSnapshot,
        port: server.port, statePath: stateStore.path, recent })
    } catch { logger?.warn?.('Muse panel snapshot unavailable') }
  }
  const input = panel.onMessage(async msg => {
    if (disposed) return
    const { action, id, decision, revision, scope } = msg ?? {}
    if (action === 'ready') return pushSnapshot()
    let message, result
    try {
      if (action === 'cancel_turn') {
        result = await compat.cancelActiveTurn()
        message = !result.ok ? '当前没有正在生成的回复。'
          : result.cancelledCloud ? '已中断当前回复。' : '已停止本地等待，云端未确认中断。'
      } else if (action === 'approval_decide') {
        await approvals.decide({ id, decision, revision, scope })
        message = '审批已处理。'
      } else if (action === 'reconnect') {
        await bridge.reconnect()
        message = '已重新连接。'
      } else if (action === 'open_cloud') {
        await openCloud()
        message = '已打开 muse.ai。'
      } else if (action === 'refresh') {
        await bridge.status()
        await approvals.refresh()
        message = '已刷新。'
      } else if (action === 'mcp_reveal') {
        if (!mcpStore) throw new Error('MCP store unavailable')
        const token = await mcpStore.getBearerToken()
        await post({ type: 'mcp_token', token })
        message = token ? '已显示 MCP Bearer Token，用完可点击隐藏。' : '尚未生成 MCP Token。'
      } else if (action === 'mcp_rotate') {
        if (!mcpStore) throw new Error('MCP store unavailable')
        const rotated = await mcpStore.rotateBearerToken()
        await post({ type: 'mcp_token', token: rotated.token })
        message = '已轮换 MCP Token，旧 Token 已立即失效，请在 Muse 侧重新更新。'
      } else return
      result ??= { ok: true }
    } catch (error) {
      result = { ok: false }
      message = error?.status === 409 ? '审批内容已变化，请核对最新信息后再操作。'
        : action === 'approval_decide' ? '审批未完成，请刷新并确认审批仍有效。' : '操作失败，请检查连接状态。'
    }
    await post({ type: 'result', action, id, ...result, message })
    await pushSnapshot()
  })
  const subscription = approvals.observe(pushSnapshot)
  bridge.on('connection', pushSnapshot)
  return { pushSnapshot, dispose() {
    disposed = true
    bridge.off('connection', pushSnapshot)
    disposeOf(subscription)
    disposeOf(input)
  } }
}
