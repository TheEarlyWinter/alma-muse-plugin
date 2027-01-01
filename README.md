# Alma Muse

**English** | [简体中文](./README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Alma](https://img.shields.io/badge/Alma-%3E%3D0.1.0-5356a4.svg)](./manifest.json)
[![muse-cli](https://img.shields.io/badge/muse--cli-0.3.44-16755f.svg)](https://github.com/nikships/muse-cli)

Talk to your personal **[muse.ai](https://muse.ai)** assistant in **[Alma](https://alma.now)**. Select the **Muse** model or give it a dedicated **@muse** bot. Watch replies stream in, receive proactive messages and generated files, and review cloud approvals in the side panel.

> **Unofficial integration.** `muse-cli` uses a reverse-engineered protocol and your Muse login session. Protocol changes can break the connection. Check the service terms and consider the risks to your account before use. The plugin listens only on loopback and needs no public endpoint. Your message text and successfully uploaded files still go to the cloud.

---

## Features

| Feature | What happens in Alma |
| --- | --- |
| **Streaming drafts** | New text from Muse `draft` events and final messages appears in the same reply. Long updates can stream in smaller pieces. Non-streaming responses also work. |
| **Proactive messages** | New messages not already shown in the current reply appear as unread in the destination thread. The plugin deduplicates by session and sequence number and retries HTTP `409` when the thread is busy. |
| **Two-way attachments** | Paste an image or attach a local Alma file, with or without text. The plugin downloads files from replies and proactive messages and uses `alma send` to return them to the corresponding thread. |
| **Choices and cards** | When Alma provides `AskUserQuestion`, pending options render as native clickable cards (supporting clicks, custom replies, and 15-minute numeric fallback on skip; local host tools are never forwarded to the cloud). Without it, numbered choices, space cards and clickable links appear at the end of a reply. |
| **Cross-client mirroring** | Messages you send from official Muse web/mobile clients pair with Muse's reply and mirror into Alma as native right-side user bubbles followed by Muse's reply, intercepted locally with zero cloud resends and zero extra model turns. Sent attachments appear as placeholders with name, MIME type, size and a link to Muse. |
| **Cloud approvals** | Review the action, details, scope and time remaining. Choose from the options Muse offers, such as allow once, always allow or deny. The plugin never approves automatically. |
| **Status bar and control panel** | Only Muse chats show the status item and panel shortcut. Open the panel to check connectivity, current activity, queue length, MCP Bearer credentials and recent messages, refresh status, reconnect or open Muse on the web. |
| **MCP orchestration & instant wake-up** | Exposes a dedicated Streamable HTTP MCP (`2025-06-18`) `/mcp` endpoint secured by a 256-bit Bearer Token with 14 Alma/Herdr tools so Muse can inspect threads/workspaces, dispatch coding agents or Alma threads, answer prompts, and receive immediate `[Alma 任务状态回调]` wake-ups over `muse-cli` when watched tasks finish or await input. |
| **Per-thread Side Chats** | All threads share the main chat by default. With `side_chat`, the plugin creates and reuses a Muse Side Chat for each regular Alma thread. The Muse bot DM stays in the main chat. |

## Architecture

```mermaid
flowchart LR
  subgraph Local["This computer"]
    A["Alma chat / @muse"] <-->|"Chat Completions · SSE / JSON"| P["Muse provider<br/>127.0.0.1:49726"]
    P <-->|"stdio · newline-delimited JSON"| B["Python child process<br/>muse_cli.bridge"]
    B -->|"Messages and attachments"| N["Plugin delivery handlers"]
    N -->|"Local Alma API / alma send"| A
    U["Side panel"] <-->|"Status and approvals"| B
  end
  B <-->|"Outbound connection"| M["muse.ai cloud"]
```

The plugin forwards **only the last user message’s text and references to its successful uploads**. It does not replay the full Alma history or system prompt as chat content. Muse maintains context in the cloud. The bridge tracks one session at a time, so chat requests run in sequence. **In the default `main` mode, a new Alma thread does not start a new Muse conversation.**

---

## Quick start

### 1. Install the prerequisites

You need **Alma ≥ 0.1.0**, a working `alma` CLI, a personal account with access to Muse, [uv](https://docs.astral.sh/uv/) and Python ≥ 3.10. The plugin itself has no third-party npm dependencies. Install the pinned [muse-cli](https://github.com/nikships/muse-cli) version:

```bash
uv tool install muse-cli==0.3.44
muse-cli --version
```

The plugin runs `python -m muse_cli.bridge` with the **Python interpreter** from this environment. If discovery fails, set `musePythonPath` to the full path of its `python.exe` or `bin/python`, not the `muse-cli` launcher.

### 2. Sign in to your own Muse account with muse-cli

Sign in locally. **muse-cli** manages your cookies. Never put them in Alma's model settings, chat messages or the repository. Choose one method:

| Method | When to use it |
| --- | --- |
| **Firefox** | Sign in to muse.ai in a regular Firefox window on your own computer. Use the Firefox option of `muse-cli auth export` (`--browser firefox`). Private windows and container tabs are not supported. |
| **`agent-browser`** | For Chrome, `muse-cli` offers the `--browser agent-browser` option. It requires a separate `agent-browser` installation and browser debugging access. Use it only on a trusted machine. |
| **Manual setup** | If you already have an authorized cookie file for your own account, follow the format in the [muse-cli sign-in guide](https://github.com/nikships/muse-cli#log-in-once) and save it as `~/.config/muse-cli/cookies.txt`. Restrict access to your user account. |

Check `muse-cli auth export --help` for the options in your installed version. Run `muse-cli status` to verify the connection and identity, especially if you use multiple accounts. If the login expires, renew it and click **重新连接** (Reconnect) in the panel.

### 3. Load the plugin and verify the connection

**Using the deployment script:** With Alma running and Node.js installed, open a terminal at the repository root. Preview the copy and delete plan with `node scripts/deploy.mjs --dry-run`. The script overwrites matching runtime files and removes `core/*.mjs` and `core/*.py` files no longer present in the source. Once you have checked the destination and plan, run:

```bash
node scripts/deploy.mjs --refresh --enable-model
```

This syncs the files, refreshes local Alma plugins, enables the `muse` model and sets `capabilityOverrides` (`functionCalling: true`, `vision: true`) so native `AskUserQuestion` option cards and image inputs work immediately. The script contacts `http://127.0.0.1:23001` by default. Use `--api-base` for a different loopback address. `--target` overrides the deployment directory and takes precedence over `ALMA_MUSE_DEPLOY_DIR`.

**Or install manually:** Copy `manifest.json`, `package.json`, `main.ts` and `core/` directly into the appropriate global plugin directory below, then restart Alma:

- **Windows**: `%USERPROFILE%\.config\alma\plugins\alma-muse-plugin\`
- **macOS / Linux**: `~/.config/alma/plugins/alma-muse-plugin/`

Confirm **Alma Muse** is enabled in **Settings → Plugins**. If Muse is missing from the model picker, enable `muse` in the provider settings. The full ID of the OpenAI-compatible model is `plugin:alma-muse-plugin:muse-ai:muse`. You do not need to enter an API key.

Open the [local health check](http://127.0.0.1:49726/health) (adjust the port if you changed `port`). `ok: true` means the local server is running. Look for `connectionState: "online"` to confirm the Muse connection, then send a text-only message to test a reply.

### 4. Optional: create a dedicated bot

Run this once in your terminal, open the **@muse** direct message and send a text message. If the bot already exists, check its model instead of creating a duplicate.

```bash
alma bot create "Muse" --slug muse --model "plugin:alma-muse-plugin:muse-ai:muse"
```

The model picker and the bot share the same main Muse chat by default. The bot gives you a dedicated conversation and makes it easier for the plugin to find a destination for proactive messages.

---

## Chat and notifications in v0.2

- **Urgent alerts:** By default, only approval reminders and proactive messages classified as urgent (for example, a message marked `[URGENT]`) request a system notification. Other messages are marked unread. The `off` setting disables system alerts, not delivery. The panel shows the current level.
- **Interactive choice cards & numbered fallback:** When an Alma request exposes `AskUserQuestion` and Muse returns 1–4 pending option groups, the plugin synthesizes a local `AskUserQuestion` tool call after streaming the reply text so Alma renders a native clickable card. Selecting an option or typing a custom answer sends that exact text to Muse with `in_reply_to` and streams the next reply without re-uploading prior attachments. Skipping or closing the card never sends a skip notice to Muse; the plugin ends locally with a numbered fallback list that remains valid for 15 minutes. If `AskUserQuestion` is absent or more than 4 groups appear, numbered text is used. Replying with `1` or `选2` still maps to the latest pending options for 15 minutes (consumed on first match).
- **Official-client paired mirroring:** With `syncExternalUserMessages` enabled (default `true`), messages you send on official Muse clients are buffered until Muse replies (`!push`), then mirrored into Alma as native right-side user bubbles paired with Muse's streamed reply (`send_rpc_ms: 0`, zero cloud resends). Multiple consecutive user messages before one reply merge cleanly in `seq` order separated by blank lines; attachments appear as `[附件：name · MIME · size，在 Muse 端查看](https://muse.ai)` placeholders (downloading user-sent originals is controlled by `downloadExternalUserMedia`, default `false`). Unpaired user messages without a reply after 30 minutes are recorded in the side panel instead of polluting the main chat. While a thread is busy, mirrored pairs and proactive pushes queue together in strict cloud `seq` order.
- **Transient disconnect self-healing:** Before sending, the bridge prefers lightweight in-process `connect()` probing/VM wake with a 25-second reconnect window instead of immediately restarting the Python process, and retries once only on clean pre-send transport failures (never on uncertain timeouts). While waiting for a reply, a transient `offline` blip starts a 20-second grace window with background reconnect and `opened` snapshot recovery; if the real reply arrives in time, no false offline message is emitted. Only a sustained outage beyond 20 seconds outputs a clearly tagged `> [Muse 通道提示]` notice.
- **Quoted replies:** Start with `> excerpt from Muse` and put your reply on a new line. A unique match in the session’s last 64 Muse messages sends only the reply body and links it to the original via `in_reply_to`. Missing or ambiguous matches keep the full quote intact.
- **Automatic Side Chats:** In `side_chat` mode, the first message from an identified non-DM thread reuses its mapping or creates a Side Chat using the Alma thread title when available. A failed bot lookup prevents automatic creation. The notification destination does not determine chat routing.
- **Turn latency:** The panel shows time to first body text, total time and queue wait. The `latency` field in `/health` returns the latest summary or `null` before the first record. The local file `~/.config/alma-muse-plugin/latency.jsonl` records request and session IDs, streaming mode and milliseconds for queueing, upload, send RPC, first draft, first body text, attachment delivery and the complete turn. It excludes message bodies and attachment contents. Set `ALMA_MUSE_LATENCY_PATH` to change the path. Disabling logging does not delete existing records.

## Delivery and approvals

**Where do proactive messages go?** The plugin looks for a valid `defaultNotifyThreadId`, then the Muse bot's DM thread, then the most recently recorded Muse thread. Bot discovery matches the model first and falls back to the `muse` slug. If no destination is available, the panel records a missing target. If you have several bots or sensitive conversations, set your private thread ID explicitly.

**What if Alma was offline?** With `proactivePush` enabled, the plugin uses saved session cursors on reconnect to recover missed notifications and deduplicates by sequence number. Recovery depends on the messages still available from Muse. It is not a full history sync.

**What if the thread is busy?** When Alma's notification endpoint returns HTTP `409`, the plugin queues the notification in memory. It retries every 15 seconds and when a Muse turn ends in the target thread. The queue holds 32 entries, drops the oldest on overflow and expires entries after 30 minutes. Disabling proactive delivery or reloading the plugin clears the queue. Other errors do not use this retry mechanism.

**An approval conflict is different.** Approval reminders stay out of the conversation context. Review the action and scope in the panel before deciding. If Muse returns `409` on submission, the plugin tries to refresh the request and asks you to review it again. It never resubmits your decision automatically. Turning off `proactivePush` stops thread reminders; you can still review approvals in the panel while `enableApprovals` is on.

## Settings

Edit these in Alma's plugin settings. Defaults come from [manifest.json](./manifest.json). Settings marked **Live** take effect at runtime. Reload the plugin after changing other settings.

| Key | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Enable the provider, bridge and UI. |
| `port` | `49726` | Local port, `1024–65535`. The listener binds only to `127.0.0.1`. |
| `musePythonPath` | `""` | Python interpreter with `muse-cli` installed. Leave empty for automatic discovery. |
| `replyTimeoutSec` | `180` | Per-turn timeout in seconds, `10–1800`, including attachment delivery. |
| `smoothStream` | `true` | Split long updates into smaller chunks. Streaming requests independently use `chat.subscribe` after matching a history draft in the same session. Disabling smoothing keeps live delivery enabled. History polling continues if the subscription fails. |
| `cleanContext` | `true` | Live. Strip Alma host context envelopes and local attachment path hints before sending text to Muse. Requests without a consumed Muse origin ticket are never cleaned. |
| `keepTimestampHint` | `false` | Live. When `cleanContext` is enabled, keep one minimal local timestamp line before the user text. |
| `uploadMedia` | `true` | Live. Upload pasted images and local Alma attachments from allowed directories to the Muse workspace. |
| `downloadMedia` | `true` | Live. Download and relay attachments automatically. When off, view them on the Muse website. |
| `enableApprovals` | `true` | Live. Show and handle pending approvals in Alma. |
| `proactivePush` | `true` | Live. Deliver proactive messages and approval reminders to Alma threads. |
| `syncExternalUserMessages` | `true` | Live. Mirror messages sent on official Muse clients into Alma as native right-side user turns paired with Muse replies. |
| `downloadExternalUserMedia` | `false` | Live. Also download and relay attachments sent from official Muse clients into the Alma thread (placeholders are always shown). |
| `systemNotifyMode` | `urgent` | Live. `off` marks unread only, `urgent` alerts for urgent messages and approvals, `all` alerts for all proactive messages and approvals. |
| `choiceReplyMapping` | `true` | Live. Translate numeric replies such as `1` or `选2` into the exact option text. |
| `enableTelemetry` | `true` | Live. Write sanitized turn timings to the local `latency.jsonl` file. |
| `defaultNotifyThreadId` | `""` | Live. Preferred notification thread ID, not a bot name or slug. |
| `sessionRoutingMode` | `main` | Live. `main` uses the main chat. `side_chat` creates and reuses Side Chats for regular threads. The Muse bot DM stays in the main chat. |
| `museWebUrl` | `https://muse.ai` | Web address for the panel and Muse cards. Must be an HTTPS URL without a username or password. Does not change the bridge gateway. |
| `mcpEnabled` | `true` | Live. Enable the local `/mcp` Streamable HTTP orchestration server for Muse (pure Bearer Token auth). |
| `mcpBaseUrl` | `https://muse.example.com` | Live. Public HTTPS base URL for the Muse Custom Connector (used for panel display and `Origin` allowlist). |
| `mcpWakeOnComplete` | `true` | Live. Automatically wake Muse over the local `muse-cli` bridge when watched Alma/Herdr tasks complete or await input. |

**Optional environment variables:** Interpreter discovery checks `musePythonPath`, `ALMA_MUSE_PYTHON`, then common uv tool locations. `ALMA_CLI` sets the path to the Alma command. `ALMA_API_URL` sets the local API origin for bot discovery and notifications (default `http://127.0.0.1:23001`, loopback only). `ALMA_MUSE_STATE_PATH` overrides `state.json`, and `ALMA_MUSE_MCP_STATE_PATH` overrides the isolated `0600` MCP credential/watch file (`mcp-state.json`).

**Alma commands:** `Muse: Show status` opens the panel and returns the status text. `Muse: Open control panel` opens the panel directly. `Muse: Reconnect gateway` restarts the bridge and reconnects. Only the status item and shortcut are hidden when you switch to a non-Muse chat.

---

## Security and limitations

- **Keep private routes local; expose only `/mcp` if enabling remote Muse orchestration.** The server listens on `127.0.0.1` only. `/v1/*` and `/health` both reject forwarding/proxy headers (`403`) and must never be exposed publicly. If you connect Muse's Custom Connector over a Cloudflare Tunnel, allowlist **only** `^/mcp$` (returning `404` for everything else). `/mcp` enforces constant-time SHA-256 verification of the 256-bit Bearer Token stored in `~/.config/alma-muse-plugin/mcp-state.json` (`0600`), strict `Origin` / `application/json` validation, and zero OAuth/login attack surface. Rotate the token anytime with two-step confirmation in the Muse control panel.
- **Protect local data.** Treat the cookie file and `~/.config/alma-muse-plugin/mcp-state.json` like login credentials. `~/.config/alma-muse-plugin/state.json` stores session cursors, deduplication records, thread mappings and up to 30 recent proactive message previews in plain text. Downloads go to `~/.config/alma-muse-plugin/downloads/` by default. Keep these out of public logs, screenshots and version control.
- **Check files before sending.** By default, the plugin uploads inline `image_url` data URLs and local files saved by Alma one at a time to `workspace/your_files/alma_uploads/` (20 MB per file). With no accompanying text it adds “请查看我上传的附件。” (Please review my attachments). If uploads are disabled or a file is too large, unreadable or fails to upload, a quoted notice appears in Alma. Valid uploads and text still go through. If neither remains, no cloud chat starts. Turning off uploads does not delete previously uploaded files or disable downloads. If a reply's source thread is unknown, the plugin reports the local save path instead of guessing a recipient.
- **Stop a reply.** While Muse is thinking or replying, click **中断当前回复** (Stop current reply) in the panel’s current conversation section. The plugin asks Muse to stop generation, then stops waiting locally. If the panel reports an unconfirmed cancellation, check the task on the Muse website.
- **Local tool isolation & anti-resend guard.** Alma host tools (such as shell or file tools) are never forwarded to cloud Muse; the bridge only synthesizes local `AskUserQuestion` calls when rendering Muse option widgets, using short-lived single-use `tool_call_id` bindings. Cross-client mirroring uses one-time claim tokens plus an anti-resend guard so that even if a mirror claim fails, times out or loses its route ticket, the request is blocked locally and recorded in the side panel rather than ever resending a potentially side-effecting command to the cloud.
- **A local timeout does not cancel cloud work.** Check the Muse website before retrying to avoid repeating an action. When reviewing requests for access to external services or lasting permissions, choose the narrowest scope that meets your needs.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The local health check is unreachable | Confirm the plugin is enabled, the files are not nested an extra level deep and the port is free. |
| `auth_needed` or “Cookie 已过期” | Renew your muse-cli login, verify it with `muse-cli status`, then click **重新连接** (Reconnect). |
| Text arrives without an image | Check `downloadMedia` and the `alma` CLI. Look for a saved path in a regular reply or check **最近主动推送** (Recent proactive messages) in the panel. |
| You want separate memory for every thread | Enable `side_chat`, send a message from a regular Alma thread and verify the Side Chat in Muse. The bot DM stays in the main chat. Creating an empty thread alone does not start a Side Chat. |

## Development and testing

[main.ts](./main.ts) exports the plugin entry point. [core/plugin.mjs](./core/plugin.mjs) handles registration and lifecycle, and [core/muse-bridge.mjs](./core/muse-bridge.mjs) manages the Python child process. With Node.js and npm installed, run this from the repository root:

```bash
npm test
```

The test script runs `node --test`. It does not replace a connection check with your own account.

## Acknowledgments

Thanks to the [Alma](https://alma.now/) team for the plugin APIs that let Muse run inside Alma chats and the side panel. Thanks also to the maintainers of [muse-cli](https://github.com/nikships/muse-cli) for the Python bridge and gateway client that power streaming replies, conversation sync, and approvals.

## License

[MIT](./LICENSE) © 2026-2027 TheEarlyWinter

---

Co-authored with [@TheHakimi](https://github.com/TheHakimi).
