# Alma Muse

[English](./README.md) | **简体中文**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Alma](https://img.shields.io/badge/Alma-%3E%3D0.1.0-5356a4.svg)](./manifest.json)
[![muse-cli](https://img.shields.io/badge/muse--cli-0.3.44-16755f.svg)](https://github.com/nikships/muse-cli)

在 **[Alma](https://alma.now)** 里直接和你在 **[muse.ai](https://muse.ai)** 上的个人助手对话。选用 **Muse** 模型，或把它绑定到专属的 **@muse** Bot，即可看见流式回复、接收主动消息和生成的文件，在侧栏处理云端审批。

> **这是非官方集成。** `muse-cli` 使用逆向分析的协议和你的 Muse 登录会话。协议变化可能导致连接失效，使用前请确认符合服务条款并评估账号风险。插件只在本机回环地址监听，不需要公网入口；发给 Muse 的文字和成功上传的附件仍会传到云端。

---

## 核心特性

| 能力 | 在 Alma 中的表现 |
| --- | --- |
| **流式草稿** | 将 Muse 的 `draft` 和正式消息中新增的文字逐段输出到同一条回复。长段落可平滑分片，也支持非流式回复。 |
| **主动推送** | 将当前回复尚未显示的新消息送入目标线程，标为未读。按会话和消息序号去重；线程忙时遇到 HTTP `409` 会排队重试。 |
| **双向附件** | 可直接粘贴图片、发送本地 Alma 附件，也可只发图或文件。Muse 回复和主动消息中的附件通过 `alma send` 回传到对应线程。 |
| **选项卡片与空间卡** | 当 Alma 请求提供 `AskUserQuestion` 工具时，未选选项直接渲染为原生可点交互卡片（支持点击选项、自定义回答及跳过后 15 分钟回数字兜底，绝不向云端透传本机工具）；无该工具时自动退回编号清单、空间卡片和可点击链接。 |
| **官方端消息成对镜像** | 你在 Muse 官方网页/App 发出的消息会在 Muse 回复后成对同步进 Alma，呈现为原生右侧用户气泡 + 左侧回复，由本地拦截接管、零云端重发、零额外推理；附带文件显示文件名、类型、大小与跳转链接占位（原图回传默认关闭）。 |
| **云端审批** | 面板显示操作、详情、范围及剩余时间。按云端实际提供的选项选择「允许一次」「始终允许」或「拒绝」，插件不会自动批准。 |
| **底栏与控制面板** | 只有 Muse 会话显示底栏状态和面板快捷按钮。点击可查看连接、当前活动、排队数、MCP 调度密钥与最近推送，也可刷新、重连或打开 Muse 网页。 |
| **MCP 编排调度与完工秒级唤醒** | 内置纯 Bearer Token 鉴权的 Streamable HTTP MCP（`2025-06-18`）`/mcp` 端点及 14 个 Alma/Herdr 调度工具，让 Muse 可查线程/工作区、向 Codex/Claude/Alma 模型派活、答复交互提示，并在被监听任务完成或等待输入时经本地 `muse-cli` 通道秒级发送 `[Alma 任务状态回调]` 唤醒 Muse。 |
| **多线程 Side Chat** | 默认共用主会话。启用 `side_chat` 可为普通 Alma 线程自动创建并复用独立的 Muse 会话，Muse Bot 私聊仍走主会话。 |

## 架构总览

```mermaid
flowchart LR
  subgraph Local["本机"]
    A["Alma 对话 / @muse"] <-->|"Chat Completions · SSE / JSON"| P["Muse Provider<br/>127.0.0.1:49726"]
    P <-->|"标准输入输出 · 逐行 JSON"| B["Python 子进程<br/>muse_cli.bridge"]
    B -->|"消息与附件"| N["插件投递模块"]
    N -->|"本地 Alma API / alma send"| A
    U["侧栏控制面板"] <-->|"状态与审批"| B
  end
  B <-->|"出站连接"| M["muse.ai 云端"]
```

插件只把**最后一条用户消息的文字和成功上传的附件引用**交给 Muse，不会把 Alma 的完整历史和系统提示词作为对话内容重发。上下文由 Muse 云端会话维护。桥接进程一次只跟踪一个会话，聊天请求串行处理。**默认 `main` 模式下，新建 Alma 线程不会另开 Muse 会话。**

---

## 快速上手

### 1. 安装依赖

需要 **Alma ≥ 0.1.0**、可用的 `alma` CLI、能正常使用 Muse 的个人账号，以及 [uv](https://docs.astral.sh/uv/) 和 Python ≥ 3.10。插件本身没有第三方 npm 依赖。请安装指定版本的 [muse-cli](https://github.com/nikships/muse-cli)：

```bash
uv tool install muse-cli==0.3.44
muse-cli --version
```

插件使用这个环境里的 **Python 解释器**运行 `python -m muse_cli.bridge`。如果自动查找失败，将 `musePythonPath` 设为该环境中 `python.exe` 或 `bin/python` 的完整路径，而不是 `muse-cli` 启动器。

### 2. 让 muse-cli 登录自己的 Muse 账号

在本机完成登录。Cookie 由 **muse-cli** 管理，不要把它填进 Alma 模型配置、聊天消息或仓库。三种方式任选一种：

| 方式 | 适用场景 |
| --- | --- |
| **Firefox** | 在自己的 Firefox 普通窗口登录 muse.ai。使用 `muse-cli auth export` 的 Firefox 方式（`--browser firefox`）；隐私窗口和容器标签页不适用。 |
| **`agent-browser`** | 使用 Chrome 时可选择 `muse-cli` 的 `--browser agent-browser` 方式。需要另装 `agent-browser`，涉及浏览器调试权限，仅在可信本机使用。 |
| **手动配置** | 已有本人账号的合法 Cookie 文件时，按 [muse-cli 登录说明](https://github.com/nikships/muse-cli#log-in-once) 的格式保存到 `~/.config/muse-cli/cookies.txt`，仅允许本人读取。 |

用 `muse-cli auth export --help` 查看本版选项，再运行 `muse-cli status` 核对账号与连接。多账号用户尤其要先确认身份。登录失效时更新登录状态，然后在面板点「重新连接」。

### 3. 加载插件并验证连接

**使用部署脚本**：保持 Alma 运行，在装有 Node.js 的终端进入仓库根目录。先用 `node scripts/deploy.mjs --dry-run` 查看复制和删除清单。脚本会覆盖目标目录的同名运行文件，并移除源目录中已不存在的 `core/*.mjs` 和 `core/*.py`。确认目标和清单无误后执行：

```bash
node scripts/deploy.mjs --refresh --enable-model
```

这会同步文件、刷新本机 Alma 插件、启用 `muse` 模型，并自动写入 `capabilityOverrides`（`functionCalling: true`、`vision: true`），确保原生 `AskUserQuestion` 选项卡片与图片输入开箱即用。脚本默认访问 `http://127.0.0.1:23001`；自定义本机地址用 `--api-base` 指定。`--target` 可覆盖部署目录，优先于环境变量 `ALMA_MUSE_DEPLOY_DIR`。

**或手动安装**：将 `manifest.json`、`package.json`、`main.ts` 和 `core/` 直接复制到下列全局插件目录，然后重启 Alma：

- **Windows**：`%USERPROFILE%\.config\alma\plugins\alma-muse-plugin\`
- **macOS / Linux**：`~/.config/alma/plugins/alma-muse-plugin/`

在「设置 → 插件」确认 **Alma Muse** 已启用。如模型列表中没有 Muse，先在提供方设置里启用 `muse` 模型。插件注册的 OpenAI 兼容模型完整 ID 是 `plugin:alma-muse-plugin:muse-ai:muse`。无需手填 API Key。

打开 [本机健康检查](http://127.0.0.1:49726/health)（修改过 `port` 时请替换端口）。`ok: true` 只说明本地服务在运行；`connectionState: "online"` 才表示已连上 Muse。发送一条纯文字消息验证回复。

### 4. 可选：创建专属 Bot

在自己的终端运行一次以下命令，再打开 **@muse** 私聊发送一条文字消息。如果已有同名 Bot，先核对绑定的模型，不要重复创建。

```bash
alma bot create "Muse" --slug muse --model "plugin:alma-muse-plugin:muse-ai:muse"
```

普通模型对话和专属 Bot 默认使用同一个云端主会话。Bot 提供固定的私聊入口，也方便插件找到主动推送的目标。

---

## v0.2 对话与通知

- **急事通知**：默认只有审批提醒和被识别为急事的推送（如带有 `[URGENT]` 标记的消息）请求系统通知，普通推送只标未读。`off` 只关闭系统通知，不会停止线程投递。面板「当前对话与通道」显示当前档位。
- **原生选项卡片与数字兜底**：当 Alma 请求携带 `AskUserQuestion` 工具且 Muse 返回 1~4 组未选选项时，插件在正文流完后合成一次本地 `AskUserQuestion` 工具调用，由 Alma 弹出原生可点单选卡片。点击选项或输入自定义回答会携带原消息 ID 直接发给云端并无缝接回下一句（不会重传上一轮附件）；点击跳过或关闭时不会向 Muse 发送跳过提示，而是在本地给出带编号轻提示并保留 15 分钟回数字兜底。无该工具或超过 4 组时自动退回编号清单，单独回复 `1` 或 `选2` 仍可在 15 分钟内映射为选项原文（命中一次即清除）。
- **官方端消息成对镜像**：默认开启 `syncExternalUserMessages`。你在 Muse 官方端发出的消息会先在本地暂存并滤除 Alma 自发回声，等 Muse 发出非定时主动推送回复后，插件调用本地 `/send` 将你的原话写入原生右侧用户气泡，并在回调 `/v1/chat/completions` 时本地认领吐出真实回复（`send_rpc_ms: 0`，零重发、零额外云端推理）。连发多条按云端 `seq` 空行合并；附带文件显示 `[附件：文件名 · MIME · 大小，在 Muse 端查看](https://muse.ai)` 占位（官方端原图回传由 `downloadExternalUserMedia` 控制，默认关闭）。30 分钟未等到回复时不进主对话流，改为写入侧栏控制面板记录；线程忙时与主动推送统一按云端 `seq` 升序排队补齐。
- **瞬态断流自愈与防假离线**：发送前优先在当前 Python 进程内执行轻量 `connect()` 探活并唤醒休眠 VM（重连窗口 25 秒），仅在明确未发出云端的本地管道断开时重试 1 次（超时不确定绝不重发）。等待回复途中若遇到瞬态 `offline`，插件不再秒掐，而是提供 20 秒自愈宽限并在后台重连、同时监听 `opened` 快照捞回真回复——真回复到达后不生成任何假离线气泡；仅在持续离线满 20 秒后才输出清晰标注的 `> [Muse 通道提示]` 说明。
- **引用回复**：在消息开头写 `> 原消息片段`，另起一行写回复。插件在同一会话最近 64 条 Muse 消息中查找，唯一命中后仅发送回复正文，并用 `in_reply_to` 指向原消息。找不到或无法区分时保留整个引用块。
- **按线程建群**：设为 `side_chat` 后，首次从可识别的非 Bot 私聊线程发消息时，插件优先复用已有映射，否则自动创建 Side Chat，用可用的 Alma 线程标题命名。发现 Bot 私聊失败时不自动创建。通知目标设置不决定会话路由。
- **最近耗时**：面板显示首字、总计和排队耗时；`/health` 的 `latency` 返回同一轮的摘要，尚无记录时为 `null`。默认在本机 `~/.config/alma-muse-plugin/latency.jsonl` 逐轮记录请求与会话标识、流式标志和排队、上传、发送 RPC、首个草稿、首段正文、附件回传、总耗时（毫秒），不记录消息正文或附件内容。可用 `ALMA_MUSE_LATENCY_PATH` 改路径；关闭记录不会删除旧文件。

## 消息投递与审批

**主动消息发到哪里？** 插件依次查找有效的 `defaultNotifyThreadId`、Muse Bot 的私聊线程、最近记录的 Muse 线程。查找 Bot 时先匹配模型，再看 `slug` 是否为 `muse`。没有目标时，面板会记录「未找到线程」。若有多个 Bot 或敏感对话，建议直接指定自己的私聊线程 ID。

**离线时错过的消息呢？** 开启 `proactivePush` 后，重新连接时插件会根据已保存的会话游标尝试补齐离线期间漏掉的推送，并按消息序号去重。补推取决于云端仍可获取的记录，不等于完整历史同步。

**目标线程忙时怎么办？** Alma 通知接口返回 HTTP `409` 时，插件将通知放入内存队列，每 15 秒重试，也会在相应 Muse 回合结束时重试。最多 32 条，满时淘汰最早的一条，等待满 30 分钟过期。关闭主动推送或重载插件会清空队列。其他错误不走这套重试机制。

**审批冲突不是投递失败。** 审批提醒不进入对话上下文。请在面板核对内容和授权范围后再决定；若审批提交返回 `409`，插件会尝试刷新，需你重新确认，不会自动重交。关闭 `proactivePush` 会停止线程提醒，仍可在 `enableApprovals` 开启时使用面板处理审批。

## 配置项

在 Alma 的插件设置中修改。以下默认值来自 [manifest.json](./manifest.json)；标有「即时」的项支持运行时更新，其余项修改后请重载插件。

| 键名 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 启用 Provider、桥接和界面。 |
| `port` | `49726` | 本地监听端口，范围 `1024–65535`，仅绑定 `127.0.0.1`。 |
| `musePythonPath` | `""` | 指向安装了 `muse-cli` 的 Python 解释器。留空自动查找。 |
| `replyTimeoutSec` | `180` | 单轮处理超时秒数，范围 `10–1800`，包括附件回传时间。 |
| `smoothStream` | `true` | 将较长的更新拆成小段输出。流式请求会独立订阅 `chat.subscribe`，匹配到同一会话的历史草稿后转发实时正文。关闭平滑显示不影响订阅。订阅不可用时继续轮询历史。 |
| `cleanContext` | `true` | 即时。向 Muse 发送前剥离 Alma 宿主上下文壳和本机附件路径提示；未消费到有效 Muse origin 票据的请求不会清洗。 |
| `keepTimestampHint` | `false` | 即时。启用 `cleanContext` 时，在用户正文前保留一行极简本地时间。 |
| `uploadMedia` | `true` | 即时。将粘贴的图片和允许目录内的 Alma 附件上传到 Muse 云端工作区。 |
| `downloadMedia` | `true` | 即时。自动下载并回传附件；关闭后到 Muse 网页查看。 |
| `enableApprovals` | `true` | 即时。在 Alma 展示并处理待审批项。 |
| `proactivePush` | `true` | 即时。向 Alma 线程投递主动消息和审批提醒。 |
| `syncExternalUserMessages` | `true` | 即时。将你在 Muse 官方端发出的消息与回复成对镜像为 Alma 原生右侧用户气泡。 |
| `downloadExternalUserMedia` | `false` | 即时。是否同时下载并回传你在 Muse 官方端发出的原图/附件（默认关闭，右侧气泡始终显示附件占位）。 |
| `systemNotifyMode` | `urgent` | 即时。`off` 只标未读，`urgent` 通知急事与审批，`all` 通知全部推送与审批。 |
| `choiceReplyMapping` | `true` | 即时。将裸序号或「选2」等回复映射为最近选项的原文。 |
| `enableTelemetry` | `true` | 即时。将脱敏的单轮耗时写入本机 `latency.jsonl`。 |
| `defaultNotifyThreadId` | `""` | 即时。首选通知线程的 ID，不是 Bot 名称或 `slug`。 |
| `sessionRoutingMode` | `main` | 即时。`main` 走主会话；`side_chat` 自动创建并复用普通线程的 Side Chat，Muse Bot 私聊保留在主会话。 |
| `museWebUrl` | `https://muse.ai` | 面板和 Muse 卡片的网页入口，仅接受不含用户名和密码的 HTTPS URL。不会更改桥接网关。 |
| `mcpEnabled` | `true` | 即时。启用供 Muse 专用的本地 `/mcp` Streamable HTTP 编排服务（纯 Bearer Token 鉴权）。 |
| `mcpBaseUrl` | `https://muse.example.com` | 即时。Muse 自定义连接器的公网 HTTPS 根地址（用于面板展示与 `Origin` 白名单校验）。 |
| `mcpWakeOnComplete` | `true` | 即时。被监听的 Alma / Herdr 任务结束或等待输入时，自动经本地 `muse-cli` 通道秒级唤醒 Muse。 |

**可选环境变量**：解释器按 `musePythonPath` → `ALMA_MUSE_PYTHON` → 常见 uv 工具路径的顺序查找。`ALMA_CLI` 指定 Alma 命令路径，`ALMA_API_URL` 指定发现 Bot 和发送通知使用的本地 API 地址（默认 `http://127.0.0.1:23001`，仅限回环），`ALMA_MUSE_STATE_PATH` 覆盖 `state.json`，`ALMA_MUSE_MCP_STATE_PATH` 覆盖独立 `0600` MCP 凭据与监听状态文件（`mcp-state.json`）。

**Alma 命令**：`Muse: Show status` 打开面板并返回状态文字；`Muse: Open control panel` 直接打开面板；`Muse: Reconnect gateway` 重启桥接并重连。仅底栏状态和快捷按钮随会话切换显隐。

---

## 安全与能力边界

- **私有路由严禁暴露；启用远程 Muse 编排时公网仅放行 `/mcp`。** 本地服务只监听 `127.0.0.1`。`/v1/*` 与 `/health` 均严格拒绝所有代理转发头（`403`），绝不可暴露到公网。若通过 Cloudflare Tunnel 接入 Muse 自定义连接器，必须用正则白名单**只放行 `^/mcp$`**（其余路径一律 `404`）。`/mcp` 使用 `~/.config/alma-muse-plugin/mcp-state.json`（`0600`）中的 256-bit Bearer Token 做 SHA-256 恒定时间比对，并校验 `Origin` 与 `application/json`，不暴露 OAuth 或登录表单；可在 Muse 控制面板按需查看、复制或二次确认一键轮换密钥。
- **保护本地数据。** Cookie 文件与 `~/.config/alma-muse-plugin/mcp-state.json` 均相当于登录凭据。`~/.config/alma-muse-plugin/state.json` 以明文保存会话游标、去重记录、线程映射和最近最多 30 条主动消息摘要。下载文件默认保存在 `~/.config/alma-muse-plugin/downloads/`。不要把这些内容放进公开日志、截图或版本库。
- **上传前确认内容。** 默认将 `image_url` 中的内嵌图片和 Alma 保存的本地附件逐个上传至 `workspace/your_files/alma_uploads/`，每个附件上限 20 MB。只发附件时会附上「请查看我上传的附件。」。关闭上传、附件超限、不可读或上传失败时，对话中会显示「Muse 通道提示」。有文字或其他上传成功的附件时仍会发送；两者都没有则不发起云端对话。关闭上传不会删除已上传的文件，也不会关闭回传。普通回复无法识别来源线程时只显示本地保存路径，不猜测收件人。
- **中断当前回复。** 在控制面板的「当前对话与通道」中，只有在思考或回复时才显示「中断当前回复」。点击后插件先请求 Muse 停止生成，再结束本地等待。若面板提示云端未确认，请到 Muse 网页核对任务状态。
- **本机工具隔离与镜像防重发护盾。** 插件绝不向云端 Muse 透传 Alma 的本机工具（如终端或文件读写），仅在本地按需合成 `AskUserQuestion` 并使用短期单次消耗的 `tool_call_id` 绑定原会话。官方端镜像采用一次性认领令牌 + 防重发护盾：即便认领失败、超时或路由票据丢失，请求也会在本地被拦截并降级记录到侧栏面板，绝不重发给云端以免重复执行有副作用的操作。
- **不要把本地超时当作云端取消。** 重发可能重复执行云端操作，先到 Muse 网页核对。处理涉及外部服务或长期权限的审批时，优先选择符合需要的最小范围。

## 常见问题

| 现象 | 先检查什么 |
| --- | --- |
| 本机健康检查打不开 | 确认插件已启用、目录没有多套一层、端口未被占用。 |
| `auth_needed` 或显示「Cookie 已过期」 | 更新 muse-cli 登录状态，用 `muse-cli status` 验证，再点「重新连接」。 |
| 收到文字却没看到图片 | 确认 `downloadMedia` 已开启，检查 `alma` CLI 是否可用。普通回复回传失败时查看保存路径，主动消息查看面板的「最近主动推送」。 |
| 希望每个线程独立记忆 | 启用 `side_chat`，从普通 Alma 线程发送消息，并在 Muse 中核对新会话。Bot 私聊仍走主会话；仅新建空线程不会建群。 |

## 开发与测试

[main.ts](./main.ts) 导出插件入口。[core/plugin.mjs](./core/plugin.mjs) 负责注册与生命周期；[core/muse-bridge.mjs](./core/muse-bridge.mjs) 管理 Python 子进程。安装 Node.js 和 npm 后，在仓库根目录运行：

```bash
npm test
```

测试脚本执行 `node --test`，不替代真实账号的连接验证。

## 致谢

感谢 [Alma](https://alma.now/) 团队提供插件接口，让我们能把 Muse 接入 Alma 的聊天窗口和侧边面板。也感谢 [muse-cli](https://github.com/nikships/muse-cli) 的维护者提供 Python 桥接服务和网关客户端，支持流式回复、会话同步和审批操作。

## License

[MIT](./LICENSE) © 2026-2027 TheEarlyWinter
