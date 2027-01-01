import crypto from 'node:crypto'
import os from 'node:os'
import { execFile as nodeExecFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolveAlmaCommand } from './alma-cli.mjs'
import { isNotifyThreadId } from './state.mjs'

const execFile = promisify(nodeExecFile)
const NOTICE_PART_LIMIT = 8000
const THREAD_DISPATCH_STDIN_THRESHOLD = 4000
const DEFAULT_MAX_READ_CHARS = 16000
const DEFAULT_CLI_TIMEOUT_MS = 30000

const KNOWN_PROMPT_FLAGS = new Set([
  '--workspace', '--cwd', '--pane', '--agent', '--title', '--model', '--effort',
  '--group', '--group-id', '--account', '--computer', '--new-workspace',
  '-w', '-p', '--file', '--project', '--reasoning-effort', '--no-group',
  '--no-context', '--text', '--option', '--submit', '--json', '--full',
])

const ALLOWED_EFFORTS = new Set(['off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
const PANE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_-]{1,79}$/
const AGENT_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/
const PROJECT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/+ -]{0,127}$/
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,119}$/
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
const SINCE_PATTERN = /^(?:\d{1,4}[hdwmy]|\d{4}-\d{2}-\d{2})$/i
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

function invalidParam(message) {
  return Object.assign(new TypeError(message), { rpcCode: -32602 })
}

function isTimeoutFailure(error) {
  if (!error || typeof error !== 'object') return false
  if (error.code === 'ALMA_CLI_TIMEOUT' || error.code === 'ETIMEDOUT' || error.errno === 'ETIMEDOUT') return true
  if (error.killed === true && (error.signal === 'SIGTERM' || error.signal === 'SIGKILL')) return true
  if (error.killed === true && error.code === null) return true
  return /\b(?:timed?\s*out|timeout)\b/i.test(String(error.message || ''))
}

function timeoutAmbiguousError(timeoutMs, cause) {
  if (cause?.code === 'ALMA_CLI_TIMEOUT' && cause?.ambiguous) return cause
  const detail = Number.isFinite(timeoutMs) && timeoutMs > 0 ? ` after ${timeoutMs}ms` : ''
  const error = new Error(
    `Alma CLI timeout: the command timed out${detail}. The command may already have completed, so the outcome is ambiguous. Do NOT re-dispatch or retry automatically; verify live state first.`,
  )
  error.code = 'ALMA_CLI_TIMEOUT'
  error.rpcCode = -32004
  error.ambiguous = true
  error.timeout = true
  if (Number.isFinite(timeoutMs)) error.timeoutMs = timeoutMs
  if (cause !== undefined) error.cause = cause
  return error
}

function normalizeRunnerTimeout(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_CLI_TIMEOUT_MS
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) throw invalidParam('timeoutMs must be a non-negative number')
  return number
}

function timeoutFromParams(params, defaultTimeoutMs) {
  const raw = params?.timeout_ms
  if (raw === undefined || raw === null) return defaultTimeoutMs
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1 || raw > 600000) {
    throw invalidParam('timeout_ms must be an integer between 1 and 600000')
  }
  return raw
}

function checkedText(value, key, { required = false, max = 100000, rejectLeadingDash = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw invalidParam(`${key} is required`)
    return undefined
  }
  if (typeof value !== 'string') throw invalidParam(`${key} must be a string`)
  if (value.includes('\0')) throw invalidParam(`${key} must not contain NUL bytes`)
  const text = value.trim()
  if (required && !text) throw invalidParam(`${key} must not be empty`)
  if (!text) return undefined
  if (text.length > max) throw invalidParam(`${key} exceeds max length (${max})`)
  if (rejectLeadingDash && text.startsWith('-')) throw invalidParam(`${key} must not start with "-"`)
  return text
}

function checkedBoolean(value, key, fallback = false) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw invalidParam(`${key} must be a boolean`)
  return value
}

function checkedPattern(value, key, pattern, expected, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw invalidParam(`${key} is required`)
    return undefined
  }
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw invalidParam(`${key} must be ${expected}`)
  }
  return value
}

function checkedChoice(value, key, choices) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !choices.includes(value)) {
    throw invalidParam(`${key} must be one of: ${choices.join(', ')}`)
  }
  return value
}

function checkedInteger(value, key, { min = 0, max = Number.MAX_SAFE_INTEGER, fallback, required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw invalidParam(`${key} is required`)
    return fallback
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw invalidParam(`${key} must be an integer between ${min} and ${max}`)
  }
  return value
}

function safeEffort(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !ALLOWED_EFFORTS.has(value)) {
    throw invalidParam(`effort must be one of: ${[...ALLOWED_EFFORTS].join(', ')}`)
  }
  return value
}

function safeModel(value) {
  const text = checkedText(value, 'model', { max: 128, rejectLeadingDash: true })
  if (text && !MODEL_PATTERN.test(text)) throw invalidParam('model contains disallowed characters')
  return text
}

function argsWithOptions(args, pairs) {
  for (const [flag, value] of pairs) {
    if (value !== undefined && value !== null && value !== '') args.push(flag, String(value))
  }
  return args
}

export function guardPromptFlag(text) {
  if (typeof text !== 'string') return text
  const trimmed = text.trim()
  if (trimmed.startsWith('-') || KNOWN_PROMPT_FLAGS.has(trimmed)) {
    return ` ${text}`
  }
  return text
}

function isHighSurrogate(code) { return code >= 0xD800 && code <= 0xDBFF }
function isLowSurrogate(code) { return code >= 0xDC00 && code <= 0xDFFF }

export function splitUtf16(text, maxChars = NOTICE_PART_LIMIT) {
  if (text.length <= maxChars) return [text]
  const parts = []
  let start = 0
  while (start < text.length) {
    let end = Math.min(text.length, start + maxChars)
    if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
      end -= 1
    }
    if (end <= start) end = Math.min(text.length, start + 2)
    parts.push(text.slice(start, end))
    start = end
  }
  return parts
}

export function sliceUtf16(text, charOffset, maxChars) {
  let start = Math.min(Math.max(0, charOffset), text.length)
  if (start > 0 && start < text.length && isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
    start -= 1
  }
  let end = Math.min(text.length, start + maxChars)
  if (end < text.length && end > start && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1
  }
  if (end <= start && start < text.length) end = Math.min(text.length, start + 2)
  return {
    text: text.slice(start, end),
    start,
    next: end < text.length ? end : null,
  }
}

export function parseThreadId(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  const explicit = /\b(?:thread_id|thread|id)\s*(?:[:=]\s*|\s+)([A-Za-z0-9][A-Za-z0-9_-]{5,100})\b/i.exec(text)
  if (explicit) return explicit[1]
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (isNotifyThreadId(lines[i])) return lines[i]
  }
  return null
}

export function parsePaneId(raw) {
  const text = String(raw || '')
  const explicit = /\b(?:pane|pane_id|id)\s*[:=]\s*([A-Za-z0-9:_-]{2,80})/i.exec(text)
  if (explicit && PANE_PATTERN.test(explicit[1])) return explicit[1]
  const hc = /\bhc:t[A-Za-z0-9_-]+\b/.exec(text)
  if (hc) return hc[0]
  const bare = /\bt\d{1,12}\b/.exec(text)
  return bare?.[0] ?? null
}

function parseThreadMessagesOutput(stdout) {
  const raw = String(stdout ?? '')
  const scopeMatch = /(?:^|\r?\n)[ \t]*Scope:[ \t]*([^\r\n]+)/i.exec(raw)
  const pageMatch = /\bPage[ \t]+offset[ \t]*=[ \t]*(\d+)[ \t]*,[ \t]*total[ \t]*=[ \t]*(\d+)/i.exec(raw)
  const scope = scopeMatch ? scopeMatch[1].trim() : null
  const pageOffset = pageMatch ? Number(pageMatch[1]) : null
  const total = pageMatch ? Number(pageMatch[2]) : null
  const lines = raw.split(/\r?\n/)
  const bodyLines = []
  let inHeader = true
  for (const line of lines) {
    if (inHeader) {
      if (/^[ \t]*Scope:[ \t]*/i.test(line)) continue
      if (/^[ \t]*Page[ \t]+offset[ \t]*=[ \t]*\d+[ \t]*,[ \t]*total[ \t]*=[ \t]*\d+/i.test(line)) continue
      if (/Scope:/i.test(line) && /Page[ \t]+offset/i.test(line)) continue
      if (!line.trim()) continue
      inHeader = false
    }
    bodyLines.push(line)
  }
  let text = bodyLines.join('\n')
  if (text.endsWith('\n')) text = text.slice(0, -1)
  return { scope, pageOffset, total, text }
}

function noticePartKey(key, index) {
  const suffix = `:part:${index}`
  const candidate = `${key}${suffix}`
  if (candidate.length <= 128) return candidate
  const digest = crypto.createHash('sha256').update(candidate).digest('hex')
  return `${key.slice(0, Math.max(0, 128 - suffix.length - digest.length - 1))}_${digest}`.slice(0, 128)
}

function parseNotifyReceipt(raw) {
  const output = String(raw ?? '').trim()
  let parsed
  try { parsed = JSON.parse(output) } catch {}
  const receipt = /\bNotice (added to|deduplicated in) thread \S+(?: \((?:existing )?message ([^)]+)\))?/i.exec(output)
  const messageId = parsed?.message_id ?? parsed?.messageId ?? receipt?.[2]
    ?? /\bmessage[_ ]?id\s*[:=]\s*([A-Za-z0-9._:-]+)/i.exec(output)?.[1]
  return {
    messageId: typeof messageId === 'string' && !['', 'null', 'undefined'].includes(messageId.trim()) ? messageId.trim() : null,
    deduplicated: parsed?.deduplicated === true
      || receipt?.[1]?.toLowerCase() === 'deduplicated in'
      || /\bdeduplicated\s*[:=]\s*true\b/i.test(output),
  }
}

function notifyCliError(error) {
  const output = `${error?.stderr ?? ''}\n${error?.stdout ?? ''}`.trim() || (error?.cmd ? '' : error?.message ?? '')
  if (isTimeoutFailure(error) || /\b(?:timed?\s*out|timeout)\b/i.test(output)) {
    return timeoutAmbiguousError(error?.timeoutMs, error)
  }
  if ([error?.code, error?.status, error?.statusCode].some(code => Number(code) === 409) || /\b(?:409|busy)\b/i.test(output)) {
    return Object.assign(
      new Error('Alma thread is busy (409). Wait for the current run to finish, then retry the notice.'),
      { code: 'ALMA_THREAD_BUSY', rpcCode: -32005 },
    )
  }
  return new Error('Alma CLI could not post the notice. Check that the target thread exists and Alma is reachable.')
}

function parseCliJson(stdout, toolName) {
  try {
    return JSON.parse(stdout)
  } catch {
    throw new Error(`Alma CLI returned invalid JSON for ${toolName}`)
  }
}

function newTaskId(prefix = 'task') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`
}

export function createDispatchRunner({
  execFileImpl = execFile,
  resolveCommand = resolveAlmaCommand,
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
  timeoutMs = DEFAULT_CLI_TIMEOUT_MS,
  maxBuffer = 2 * 1024 * 1024,
  signal,
} = {}) {
  let command
  const defaultTimeoutMs = normalizeRunnerTimeout(timeoutMs)

  return async function runAlma(args, options = {}) {
    if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
      throw new TypeError('alma CLI arguments must be an array of strings')
    }
    command ??= resolveCommand({ env, platform, home })
    const argv = [...command.prefix, ...args]
    const callTimeout = options.timeout_ms ?? options.timeoutMs
    const effectiveTimeoutMs = callTimeout === undefined || callTimeout === null
      ? defaultTimeoutMs
      : normalizeRunnerTimeout(callTimeout)

    const execOptions = {
      cwd: options.cwd,
      env: options.env ? { ...env, ...options.env } : env,
      timeout: effectiveTimeoutMs,
      maxBuffer: options.maxBuffer ?? maxBuffer,
      windowsHide: true,
      shell: false,
      encoding: 'utf8',
      signal: options.signal ?? signal,
    }
    if (options.stdin !== undefined) execOptions.input = options.stdin

    let result
    try {
      // Async child_process.execFile ignores options.input, so drive stdin directly on the real path.
      if (execFileImpl === execFile && options.stdin !== undefined) {
        result = await new Promise((resolve, reject) => {
          const child = nodeExecFile(command.file, argv, execOptions, (error, stdout, stderr) => {
            if (error) {
              error.stdout = stdout
              error.stderr = stderr
              reject(error)
            } else {
              resolve({ stdout, stderr, code: 0, signal: null })
            }
          })
          child.stdin?.on('error', () => {})
          child.stdin?.end(options.stdin, 'utf8')
        })
      } else {
        result = await execFileImpl(command.file, argv, execOptions)
      }
    } catch (error) {
      if (isTimeoutFailure(error)) throw timeoutAmbiguousError(effectiveTimeoutMs, error)
      throw error
    }

    if (result?.killed === true && result?.signal) throw timeoutAmbiguousError(effectiveTimeoutMs, result)
    return {
      stdout: String(result?.stdout ?? ''),
      stderr: String(result?.stderr ?? ''),
      code: result?.code ?? 0,
      signal: result?.signal ?? null,
      file: command.file,
      args: argv,
    }
  }
}

export const ALMA_TOOL_DEFINITIONS = [
  {
    name: 'alma_list_workspaces',
    description: 'List local Herdr coding workspaces and active coding agent chats (panes).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        timeout_ms: { type: 'integer', minimum: 1, maximum: 600000, description: 'Optional CLI timeout in milliseconds.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'alma_list_models',
    description: 'List configured Alma model providers and available models.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        timeout_ms: { type: 'integer', minimum: 1, maximum: 600000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'alma_list_threads',
    description: 'List recent Alma chat threads or search threads by keyword.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
        all: { type: 'boolean', default: false },
        include_cron: { type: 'boolean', default: false },
        project: { type: 'string', description: 'Optional Alma project ID filter.' },
        query: { type: 'string', description: 'Optional search query to switch into thread search mode.' },
        sort: { type: 'string', enum: ['relevance', 'time'] },
        timeout_ms: { type: 'integer', minimum: 1, maximum: 600000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'alma_usage_summary',
    description: 'Return local Alma token/cost usage summary (covers local Alma only).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'Duration (e.g. 7d) or YYYY-MM-DD.' },
        until: { type: 'string', description: 'End date in YYYY-MM-DD.' },
        by: { type: 'string', enum: ['day', 'model', 'provider'] },
        include_activity: { type: 'boolean', default: false },
        timeout_ms: { type: 'integer', minimum: 1, maximum: 600000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'alma_herdr_dispatch',
    description: 'Open a new Herdr coding agent chat (e.g. codex, claude, opencode, agy) and send it a task.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['agent', 'task'],
      properties: {
        agent: { type: 'string', description: 'Coding agent name (e.g. codex, claude, opencode, agy).' },
        task: { type: 'string', description: 'Full task brief for the coding agent.' },
        workspace: { type: 'string', description: 'Existing Herdr workspace name or ID.' },
        cwd: { type: 'string', description: 'Project working directory path.' },
        new_workspace: { type: 'boolean', default: false, description: 'Explicitly allow opening a brand-new Herdr workspace when none matches cwd.' },
        title: { type: 'string', description: 'Short chat title.' },
        model: { type: 'string', description: 'Optional model override.' },
        effort: { type: 'string', enum: [...ALLOWED_EFFORTS] },
        watch_completion: { type: 'boolean', default: true },
        timeout_ms: { type: 'integer', minimum: 1, maximum: 600000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'alma_herdr_send',
    description: 'Send a follow-up task or correction to an existing Herdr coding agent pane.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['pane', 'task'],
      properties: {
        pane: { type: 'string', description: 'Target Herdr pane ID (e.g. hc:t57).' },
        task: { type: 'string', description: 'Follow-up instruction.' },
        watch_completion: { type: 'boolean', default: true },
        timeout_ms: { type: 'integer', minimum: 1, maximum: 600000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'alma_herdr_read',
    description: 'Read recent screen/history output from a Herdr coding agent pane with UTF-16 safe pagination.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['pane'],
      properties: {
        pane: { type: 'string', description: 'Target Herdr pane ID.' },
        lines: { type: 'integer', minimum: 1, maximum: 5000, default: 120 },
        start_line: { type: 'integer', minimum: 1 },
        end_line: { type: 'integer', minimum: 1 },
        query: { type: 'string', description: 'Optional substring filter over selected lines.' },
        offset: { type: 'integer', minimum: 0 },
        char_offset: { type: 'integer', minimum: 0 },
        max_chars: { type: 'integer', minimum: 1, maximum: 200000, default: DEFAULT_MAX_READ_CHARS },
        snapshot: { type: 'string', description: 'Optional SHA-256 snapshot hash to verify pane did not change while paging.' },
        timeout_ms: { type: 'integer', minimum: 1, maximum: 600000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'alma_herdr_answer',
    description: 'Answer an interactive choice or permission prompt waiting on a Herdr coding agent pane.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['pane'],
      properties: {
        pane: { type: 'string', description: 'Target Herdr pane ID.' },
        option: { type: 'integer', minimum: 1, maximum: 50, description: '1-based option index to choose.' },
        text: { type: 'string', description: 'Optional freeform text answer paired with --option.' },
        submit: { type: 'boolean', description: 'Submit the current prompt selection.' },
        timeout_ms: { type: 'integer', minimum: 1, maximum: 600000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'alma_thread_dispatch',
    description: 'Spawn a new Alma chat thread or continue an existing thread with a prompt (uses stdin automatically for long/flag-like prompts).',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: 'Prompt to run in the Alma thread.' },
        thread_id: { type: 'string', description: 'Existing Alma thread ID; omit to spawn a new thread.' },
        title: { type: 'string', description: 'Title for a newly spawned thread.' },
        project: { type: 'string', description: 'Optional project ID when spawning a new thread.' },
        model: { type: 'string', description: 'Optional Alma model ID.' },
        effort: { type: 'string', enum: [...ALLOWED_EFFORTS] },
        watch_completion: { type: 'boolean', default: true },
        timeout_ms: { type: 'integer', minimum: 1, maximum: 600000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'alma_thread_read',
    description: 'Read full messages from an Alma thread with message-page offset and UTF-16 safe char_offset pagination.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['thread_id'],
      properties: {
        thread_id: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
        offset: { type: 'integer', minimum: 0 },
        char_offset: { type: 'integer', minimum: 0, default: 0 },
        max_chars: { type: 'integer', minimum: 1, maximum: 200000, default: DEFAULT_MAX_READ_CHARS },
        timeout_ms: { type: 'integer', minimum: 1, maximum: 600000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'alma_thread_search',
    description: 'Search messages inside a specific Alma thread by keyword.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['thread_id', 'query'],
      properties: {
        thread_id: { type: 'string' },
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
        role: { type: 'string', enum: ['user', 'assistant'] },
        sort: { type: 'string', enum: ['relevance', 'time'] },
        timeout_ms: { type: 'integer', minimum: 1, maximum: 600000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'alma_thread_notify',
    description: 'Post a visible notice into an Alma thread without running the model (no_context defaults to true). Idempotent only when idempotency_key is provided; calls without idempotency_key post additional notices.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string', description: 'Notice body text (auto-chunked safely if over 8000 UTF-16 chars).' },
        thread_id: { type: 'string', description: 'Explicit Alma thread ID; falls back to configured default notify thread only if set.' },
        no_context: { type: 'boolean', default: true },
        idempotency_key: { type: 'string', description: 'Optional deduplication key (1-128 chars: A-Za-z0-9._:-).' },
        timeout_ms: { type: 'integer', minimum: 1, maximum: 600000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'alma_task_status',
    description: 'Inspect tracked/watched Alma and Herdr tasks dispatched via MCP.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Optional task_id to filter.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'alma_cancel_watch',
    description: 'Cancel completion watching for a tracked Alma or Herdr task.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string', description: 'The task_id to stop watching.' },
      },
      additionalProperties: false,
    },
  },
]

export function createAlmaDispatchTools({
  runner = createDispatchRunner(),
  mcpStore,
  stateStore,
  watcher,
  resolveAuthorizedNotifyThread,
  maxReadChars = DEFAULT_MAX_READ_CHARS,
  timeoutMs = DEFAULT_CLI_TIMEOUT_MS,
} = {}) {
  const pendingNotices = new Map()
  const defaultTimeoutMs = normalizeRunnerTimeout(timeoutMs)

  function callOptions(params, callCtx) {
    const options = { timeoutMs: timeoutFromParams(params, defaultTimeoutMs) }
    if (callCtx?.signal) options.signal = callCtx.signal
    return options
  }

  async function cli(args, options) {
    let result
    try {
      result = await runner(args, options)
    } catch (error) {
      if (error?.code === 'ALMA_CLI_TIMEOUT' || error?.ambiguous) throw error
      if (isTimeoutFailure(error)) throw timeoutAmbiguousError(options?.timeoutMs, error)
      throw error
    }
    if (result?.killed === true && result?.signal) throw timeoutAmbiguousError(options?.timeoutMs, result)
    if (result?.code && result.code !== 0) {
      const message = (result.stderr || result.stdout || `alma exited ${result.code}`).trim()
      if (isTimeoutFailure({ message })) throw timeoutAmbiguousError(options?.timeoutMs, result)
      throw new Error(message)
    }
    if (result?.signal) {
      const message = (result.stderr || result.stdout || `alma terminated by ${result.signal}`).trim()
      if (result.signal === 'SIGTERM' || result.signal === 'SIGKILL') {
        throw timeoutAmbiguousError(options?.timeoutMs, result)
      }
      throw new Error(message)
    }
    return result
  }

  async function reserveTask(task) {
    if (watcher?.reserveTask) return watcher.reserveTask(task)
    if (mcpStore?.reserveTask) return mcpStore.reserveTask(task)
    return null
  }

  async function bindTask(taskId, patch) {
    if (watcher?.bindTask) return watcher.bindTask(taskId, patch)
    if (mcpStore?.bindTask) return mcpStore.bindTask(taskId, patch)
    return null
  }

  async function releaseTask(taskId, status) {
    if (watcher?.releaseTask) return watcher.releaseTask(taskId, status)
    if (mcpStore?.releaseTask) return mcpStore.releaseTask(taskId, status)
    return null
  }

  async function launch(params, args, origin, callCtx) {
    const watch = checkedBoolean(params.watch_completion, 'watch_completion', true)
    const options = callOptions(params, callCtx)
    if (params.stdin !== undefined) options.stdin = params.stdin
    const task_id = newTaskId(origin.kind)
    const task = { ...origin, task_id, round: 1, created_at: new Date().toISOString() }
    if (watch) await reserveTask(task)

    let result
    try {
      result = await cli(args, options)
    } catch (error) {
      if (watch) {
        const ambiguous = Boolean(error?.ambiguous || error?.code === 'ALMA_CLI_TIMEOUT')
        if (ambiguous && (origin.pane || origin.thread_id)) {
          await bindTask(task_id, { dispatch_uncertain: true })
        } else {
          await releaseTask(task_id, ambiguous ? 'unknown_outcome' : 'dispatch_failed')
        }
        if (ambiguous) error.message += ` Check task ${task_id} and live status before retrying.`
      }
      throw error
    }

    const target = origin.kind === 'herdr'
      ? { pane: origin.pane || parsePaneId(result.stdout) }
      : { thread_id: origin.thread_id || parseThreadId(result.stdout) }

    if (!target.pane && !target.thread_id) {
      if (watch) await releaseTask(task_id, 'target_unknown')
      throw new Error(`Dispatch ${task_id} returned no target id. Check live status before retrying.`)
    }

    const bound = watch ? await bindTask(task_id, target) : null
    const watched = Boolean(watch && (bound ? bound.status === 'watching' : true))
    return { task_id, watched, ...target, raw: result.stdout.trim() }
  }

  const tools = {
    async alma_list_workspaces(params = {}, callCtx) {
      const options = callOptions(params, callCtx)
      const [workspaces, chats] = await Promise.all([
        cli(['herdr', 'workspaces'], options),
        cli(['herdr', 'chats'], options),
      ])
      return { workspaces: workspaces.stdout.trim(), chats: chats.stdout.trim() }
    },

    async alma_list_models(params = {}, callCtx) {
      const options = callOptions(params, callCtx)
      const [providers, models] = await Promise.all([
        cli(['providers'], options),
        cli(['models'], options),
      ])
      return { providers: providers.stdout.trim(), models: models.stdout.trim() }
    },

    async alma_list_threads(params = {}, callCtx) {
      const limit = checkedInteger(params.limit, 'limit', { min: 1, max: 500, fallback: 50 })
      const all = checkedBoolean(params.all, 'all', false)
      const includeCron = checkedBoolean(params.include_cron, 'include_cron', false)
      const project = checkedPattern(
        params.project,
        'project',
        PROJECT_PATTERN,
        'a 1-128 character project ID starting with a letter or digit',
      )
      const sort = checkedChoice(params.sort, 'sort', ['relevance', 'time'])
      const query = params.query === undefined
        ? undefined
        : checkedText(params.query, 'query', { required: true, max: 200, rejectLeadingDash: true })
      const mode = query ? 'search' : 'list'
      const args = query
        ? argsWithOptions(['thread', 'search', query], [['--project', project], ['--sort', sort]])
        : argsWithOptions(['threads', all ? '--all' : String(limit)], [['--project', project]])
      if (!query && includeCron) args.push('--cron')
      args.push('--json')
      const { stdout } = await cli(args, callOptions(params, callCtx))
      const threads = parseCliJson(stdout, 'alma_list_threads')
      if (!Array.isArray(threads)) throw new Error('Alma CLI did not return a JSON array for alma_list_threads')
      return { ok: true, mode, ...(query ? { query } : {}), count: threads.length, threads }
    },

    async alma_usage_summary(params = {}, callCtx) {
      const since = checkedPattern(params.since, 'since', SINCE_PATTERN, 'a duration (such as 7d) or YYYY-MM-DD')
      const until = checkedPattern(params.until, 'until', DATE_PATTERN, 'a YYYY-MM-DD date')
      const by = checkedChoice(params.by, 'by', ['day', 'model', 'provider'])
      const includeActivity = checkedBoolean(params.include_activity, 'include_activity', false)
      const args = argsWithOptions(['usage'], [['--since', since], ['--until', until], ['--by', by]])
      args.push('--json')
      const { stdout } = await cli(args, callOptions(params, callCtx))
      let usage = parseCliJson(stdout, 'alma_usage_summary')
      const activityOmitted = by === undefined && !includeActivity
        && usage !== null && typeof usage === 'object' && !Array.isArray(usage)
        && Object.hasOwn(usage, 'activityData') && Array.isArray(usage.activityData)
      if (activityOmitted) {
        const { activityData, ...summary } = usage
        usage = summary
      }
      return {
        ok: true,
        scope: 'local_alma_only',
        note: 'Covers local Alma usage only; Muse cloud quota is not exposed via local CLI.',
        ...(since ? { since } : {}),
        ...(until ? { until } : {}),
        ...(by ? { by } : {}),
        ...(activityOmitted ? { activity_omitted: true } : {}),
        usage,
      }
    },

    async alma_herdr_dispatch(params = {}, callCtx) {
      const agent = checkedPattern(
        params.agent,
        'agent',
        AGENT_PATTERN,
        'a lowercase agent identifier (e.g. codex, claude, opencode, agy)',
        { required: true },
      )
      const task = checkedText(params.task, 'task', { required: true })
      const workspace = checkedText(params.workspace, 'workspace', { max: 120, rejectLeadingDash: true })
      const cwd = checkedText(params.cwd, 'cwd', { max: 4096, rejectLeadingDash: true })
      if (!workspace && !cwd) throw invalidParam('workspace or cwd is required')
      const newWorkspace = checkedBoolean(params.new_workspace, 'new_workspace', false)
      const title = checkedText(params.title, 'title', { max: 200 }) || task.slice(0, 96).replace(/\s+/g, ' ')
      const args = ['herdr', 'new']
      argsWithOptions(args, [
        ['--workspace', workspace],
        ['--cwd', cwd],
        ['--agent', agent],
        ['--model', safeModel(params.model)],
        ['--effort', safeEffort(params.effort)],
        ['--title', guardPromptFlag(title)],
      ])
      if (newWorkspace) args.push('--new-workspace')
      args.push(guardPromptFlag(task))
      return launch(params, args, { kind: 'herdr', agent, workspace, cwd }, callCtx)
    },

    async alma_herdr_send(params = {}, callCtx) {
      const pane = checkedPattern(params.pane, 'pane', PANE_PATTERN, 'a valid Herdr pane ID (e.g. hc:t57)', { required: true })
      const task = checkedText(params.task, 'task', { required: true })
      return launch(params, ['herdr', 'send', '--pane', pane, guardPromptFlag(task)], { kind: 'herdr', pane }, callCtx)
    },

    async alma_herdr_read(params = {}, callCtx) {
      const pane = checkedPattern(params.pane, 'pane', PANE_PATTERN, 'a valid Herdr pane ID (e.g. hc:t57)', { required: true })
      const lines = checkedInteger(params.lines, 'lines', { min: 1, max: 5000, fallback: 120 })
      const first = checkedInteger(params.start_line, 'start_line', { min: 1, max: lines, fallback: 1 })
      const last = checkedInteger(params.end_line, 'end_line', { min: 1, max: lines, fallback: lines })
      if (last < first) throw invalidParam('end_line must be greater than or equal to start_line')
      const query = checkedText(params.query, 'query', { max: 2000 })
      const offset = checkedInteger(params.offset, 'offset', { min: 0, fallback: undefined })
      const charOffset = checkedInteger(params.char_offset, 'char_offset', { min: 0, fallback: offset ?? 0 })
      const maxChars = checkedInteger(params.max_chars, 'max_chars', { min: 1, max: 200000, fallback: maxReadChars })
      const snapshotParam = checkedPattern(params.snapshot, 'snapshot', /^[0-9a-f]{64}$/i, 'a 64-char SHA-256 hex digest')
      const result = await cli(['herdr', 'read', '--pane', pane, '--lines', String(lines)], callOptions(params, callCtx))
      const snapshot = crypto.createHash('sha256').update(result.stdout).digest('hex')
      if (snapshotParam !== undefined && snapshotParam.toLowerCase() !== snapshot) {
        throw Object.assign(new Error('Pane changed. Restart paging from the first page.'), { code: 'PANE_SNAPSHOT_CHANGED' })
      }
      const rows = result.stdout.match(/[^\n]*\n|[^\n]+$/g) || []
      const selected = rows.slice(first - 1, last)
      const full = query
        ? selected.flatMap((line, i) => line.includes(query) ? [`${first + i} ${line}`] : []).join('')
        : selected.join('')
      const page = sliceUtf16(full, charOffset, maxChars)
      return {
        pane,
        lines,
        snapshot,
        available_lines: rows.length,
        scope: 'recent_pane_output',
        text: page.text,
        offset: page.start,
        char_offset: page.start,
        next_offset: page.next,
        next_char_offset: page.next,
        total_chars: full.length,
        truncated: page.next !== null,
      }
    },

    async alma_herdr_answer(params = {}, callCtx) {
      const pane = checkedPattern(params.pane, 'pane', PANE_PATTERN, 'a valid Herdr pane ID (e.g. hc:t57)', { required: true })
      const option = checkedInteger(params.option, 'option', { min: 1, max: 50, fallback: undefined })
      const text = checkedText(params.text, 'text', { max: 4000 })
      const submit = checkedBoolean(params.submit, 'submit', false)
      if (option === undefined && !submit) {
        throw invalidParam('option or submit=true is required')
      }
      if (text !== undefined && option === undefined) {
        throw invalidParam('text can only be supplied together with option')
      }
      const args = ['herdr', 'answer', '--pane', pane]
      if (option !== undefined) {
        args.push('--option', String(option))
        if (text !== undefined) args.push('--text', guardPromptFlag(text))
      }
      if (submit) args.push('--submit')
      const result = await cli(args, callOptions(params, callCtx))
      return { ok: true, pane, ...(option !== undefined ? { option } : {}), submit, raw: result.stdout.trim() }
    },

    async alma_thread_dispatch(params = {}, callCtx) {
      const prompt = checkedText(params.prompt, 'prompt', { required: true })
      const title = checkedText(params.title, 'title', { max: 200 }) || prompt.slice(0, 96).replace(/\s+/g, ' ')
      const model = safeModel(params.model)
      const effort = safeEffort(params.effort)
      const threadId = params.thread_id === undefined
        ? undefined
        : checkedPattern(params.thread_id, 'thread_id', /^[A-Za-z0-9][A-Za-z0-9_-]{5,100}$/, 'a valid Alma thread ID')
      const project = params.project === undefined
        ? undefined
        : checkedPattern(params.project, 'project', PROJECT_PATTERN, 'a valid Alma project ID')
      if (threadId && project) throw invalidParam('project can only be set when spawning a new thread')

      const guarded = guardPromptFlag(prompt)
      const useStdin = prompt.length > THREAD_DISPATCH_STDIN_THRESHOLD || prompt.startsWith('-') || guarded !== prompt
      let args
      if (threadId) {
        args = ['thread', 'send', threadId]
        argsWithOptions(args, [['--model', model], ['--effort', effort]])
        if (useStdin) args.push('--file', '-')
        else args.push(prompt)
      } else {
        args = ['thread', 'spawn']
        argsWithOptions(args, [['--project', project], ['--model', model], ['--effort', effort]])
        args.push(guardPromptFlag(title))
        if (useStdin) args.push('--file', '-')
        else args.push(prompt)
      }
      const dispatchParams = useStdin ? { ...params, stdin: prompt } : params
      return launch(dispatchParams, args, { kind: 'thread', thread_id: threadId }, callCtx)
    },

    async alma_thread_read(params = {}, callCtx) {
      const threadId = checkedPattern(
        params.thread_id,
        'thread_id',
        /^[A-Za-z0-9][A-Za-z0-9_-]{5,100}$/,
        'a valid Alma thread ID',
        { required: true },
      )
      const limit = checkedInteger(params.limit, 'limit', { min: 1, max: 100, fallback: 10 })
      const requestedOffset = checkedInteger(params.offset, 'offset', { min: 0, fallback: undefined })
      const charOffset = checkedInteger(params.char_offset, 'char_offset', { min: 0, fallback: 0 })
      const maxChars = checkedInteger(params.max_chars, 'max_chars', { min: 1, max: 200000, fallback: maxReadChars })
      const options = callOptions(params, callCtx)
      const readPage = async offset => {
        const result = await cli(['thread', 'messages', threadId, String(limit), '--full', '--offset', String(offset)], options)
        return parseThreadMessagesOutput(result.stdout)
      }
      let page = await readPage(requestedOffset ?? 0)
      if (requestedOffset === undefined && page.total !== null) {
        const latestOffset = Math.max(0, page.total - limit)
        const currentOffset = page.pageOffset ?? 0
        if (latestOffset !== currentOffset) page = await readPage(latestOffset)
      }
      const actualOffset = page.pageOffset ?? (requestedOffset ?? 0)
      const returnedCount = page.total === null ? null : Math.max(0, Math.min(limit, page.total - actualOffset))
      const nextOffset = page.total !== null && returnedCount !== null && actualOffset + returnedCount < page.total
        ? actualOffset + returnedCount
        : null
      const charPage = sliceUtf16(page.text, charOffset, maxChars)
      return {
        thread_id: threadId,
        scope: page.scope,
        offset: actualOffset,
        page_offset: page.pageOffset,
        total: page.total,
        limit,
        text: charPage.text,
        char_offset: charPage.start,
        next_offset: nextOffset,
        next_char_offset: charPage.next,
        truncated: charPage.next !== null,
      }
    },

    async alma_thread_search(params = {}, callCtx) {
      const threadId = checkedPattern(
        params.thread_id,
        'thread_id',
        /^[A-Za-z0-9][A-Za-z0-9_-]{5,100}$/,
        'a valid Alma thread ID',
        { required: true },
      )
      const query = checkedText(params.query, 'query', { required: true, max: 4000, rejectLeadingDash: true })
      const limit = checkedInteger(params.limit, 'limit', { min: 1, max: 200, fallback: undefined })
      const role = checkedChoice(params.role, 'role', ['user', 'assistant'])
      const sort = checkedChoice(params.sort, 'sort', ['relevance', 'time'])
      const args = argsWithOptions(['messages', 'search', query, '--thread', threadId], [
        ['--limit', limit],
        ['--role', role],
        ['--sort', sort],
      ])
      args.push('--json')
      const { stdout } = await cli(args, callOptions(params, callCtx))
      const results = parseCliJson(stdout, 'alma_thread_search')
      return { thread_id: threadId, query, results }
    },

    async alma_thread_notify(params = {}, callCtx) {
      const text = checkedText(params.text, 'text', { required: true, max: 1000000 })
      const noContext = checkedBoolean(params.no_context, 'no_context', true)
      const key = checkedPattern(
        params.idempotency_key,
        'idempotency_key',
        IDEMPOTENCY_PATTERN,
        '1-128 letters, digits, dots, underscores, colons, or hyphens',
      )

      let threadId
      if (params.thread_id !== undefined) {
        if (!isNotifyThreadId(params.thread_id)) {
          throw invalidParam('thread_id must be 6-101 letters, digits, underscores, or hyphens starting with a letter or digit')
        }
        threadId = resolveAuthorizedNotifyThread
          ? await resolveAuthorizedNotifyThread(params.thread_id)
          : params.thread_id
        if (!isNotifyThreadId(threadId)) throw invalidParam('Authorized notify thread_id is invalid')
      } else {
        if (!resolveAuthorizedNotifyThread) {
          throw invalidParam('thread_id is required when no default notify thread is configured')
        }
        threadId = await resolveAuthorizedNotifyThread(undefined)
        if (!isNotifyThreadId(threadId)) {
          throw invalidParam('No authorized default notify thread is configured; pass thread_id explicitly')
        }
      }

      if (key !== undefined && (!stateStore || typeof stateStore.findNotifyIdempotency !== 'function'
          || typeof stateStore.recordNotifyIdempotency !== 'function')) {
        throw new Error('Notification idempotency storage is not configured.')
      }

      const options = callOptions(params, callCtx)
      const parts = splitUtf16(text, NOTICE_PART_LIMIT)
      const notice = { ok: true, thread_id: threadId, no_context: noContext, visible: true }
      const deduplicatedNotice = messageId => ({ ...notice, message_id: messageId, deduplicated: true })

      const argsFor = part => {
        const body = (part === '--no-context' || part === '--text' || part.startsWith('-')) ? ` ${part}` : part
        return ['thread', 'notify', threadId, ...(noContext ? ['--no-context'] : []), body]
      }

      const postPart = async (part, partKey) => {
        if (partKey !== undefined) {
          const cached = await stateStore.findNotifyIdempotency(partKey, threadId)
          if (cached) return { message_id: cached.message_id, deduplicated: true, cached: true }
        }
        let result
        try {
          result = await runner(argsFor(part), options)
        } catch (error) {
          throw notifyCliError(error)
        }
        if (result?.killed === true && result?.signal) throw notifyCliError(timeoutAmbiguousError(options.timeoutMs, result))
        if (result?.code || result?.signal) throw notifyCliError(result)
        const { messageId, deduplicated } = parseNotifyReceipt(result?.stdout)
        let idempotencyRecorded = partKey !== undefined
        if (partKey !== undefined) {
          try {
            await stateStore.recordNotifyIdempotency(partKey, threadId, messageId)
          } catch {
            // The notice was already delivered to Alma; do not misreport delivery failure.
            idempotencyRecorded = false
          }
        }
        return { message_id: messageId, deduplicated, cached: false, idempotency_recorded: idempotencyRecorded }
      }

      const postSingle = async () => {
        const posted = await postPart(parts[0], key)
        if (posted.cached) return deduplicatedNotice(posted.message_id)
        return {
          ...notice,
          message_id: posted.message_id,
          deduplicated: posted.deduplicated,
          ...(key !== undefined && !posted.idempotency_recorded ? { idempotency_recorded: false } : {}),
          delivery: 'alma_thread_sync',
        }
      }

      const postMulti = async () => {
        const postedParts = []
        for (let index = 0; index < parts.length; index += 1) {
          const partKey = key === undefined ? undefined : noticePartKey(key, index + 1)
          try {
            const posted = await postPart(parts[index], partKey)
            postedParts.push({
              part: index + 1,
              message_id: posted.message_id,
              deduplicated: posted.deduplicated,
              ...(partKey !== undefined && !posted.idempotency_recorded ? { idempotency_recorded: false } : {}),
            })
          } catch (error) {
            const failure = new Error(`Notice part ${index + 1}/${parts.length} failed: ${error.message}`)
            failure.code = error.code
            failure.rpcCode = error.rpcCode
            failure.ambiguous = error.ambiguous
            failure.timeout = error.timeout
            failure.timeoutMs = error.timeoutMs
            failure.cause = error
            failure.posted_parts = postedParts
            throw failure
          }
        }
        return {
          ...notice,
          part_count: parts.length,
          parts: postedParts,
          message_ids: postedParts.map(part => part.message_id),
          deduplicated: postedParts.every(part => part.deduplicated),
          delivery: 'alma_thread_sync',
        }
      }

      if (key === undefined) return parts.length === 1 ? postSingle() : postMulti()
      const pendingKey = `${threadId}:${key}`
      const pending = pendingNotices.get(pendingKey)
      if (pending) {
        const result = await pending
        if (Array.isArray(result?.parts)) {
          return { ...result, parts: result.parts.map(part => ({ ...part, deduplicated: true })), deduplicated: true }
        }
        return deduplicatedNotice(result.message_id)
      }
      const operation = parts.length === 1 ? postSingle() : postMulti()
      pendingNotices.set(pendingKey, operation)
      try {
        return await operation
      } finally {
        pendingNotices.delete(pendingKey)
      }
    },

    async alma_task_status(params = {}) {
      const filterId = checkedPattern(params.task_id, 'task_id', TASK_ID_PATTERN, 'a valid task_id')
      if (watcher?.listTasks) return { tasks: await watcher.listTasks(filterId) }
      if (mcpStore?.listTasks) return { tasks: await mcpStore.listTasks(filterId) }
      return { tasks: [] }
    },

    async alma_cancel_watch(params = {}) {
      const taskId = checkedPattern(params.task_id, 'task_id', TASK_ID_PATTERN, 'a valid task_id', { required: true })
      const outcome = watcher?.cancelWatch
        ? await watcher.cancelWatch(taskId)
        : mcpStore?.cancelWatch
          ? await mcpStore.cancelWatch(taskId)
          : { found: false, cancelled: false, task: null }
      return { ok: true, task_id: taskId, ...outcome }
    },
  }

  return { tools, toolDefs: ALMA_TOOL_DEFINITIONS }
}
