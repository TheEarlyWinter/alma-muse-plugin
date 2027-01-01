import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isNotifyThreadId } from './state.mjs'

const execute = promisify(execFile)
const isFile = file => fs.statSync(file, { throwIfNoEntry: false })?.isFile()

export function resolveAlmaCommand({
  env = process.env, platform = process.platform, home = os.homedir(), pathValue = env.PATH || env.Path || '',
  existsImpl = isFile, readFileImpl = file => fs.readFileSync(file, 'utf8'),
} = {}) {
  const win = platform === 'win32'
  const paths = win ? path.win32 : path.posix
  const dirs = pathValue.split(paths.delimiter).filter(Boolean).map(dir => dir.replace(/^"|"$/g, ''))
  const userBin = paths.join(home, '.local', 'bin')
  if (win) dirs.push(paths.join(env.LOCALAPPDATA || paths.join(home, 'AppData', 'Local'), 'Alma', 'bin'), userBin)
  else dirs.unshift(userBin)
  const candidates = [env.ALMA_CLI]
  for (const dir of dirs) {
    for (const name of win ? ['alma.exe', 'alma.cmd', 'alma.bat'] : ['alma']) candidates.push(paths.join(dir, name))
  }
  for (const source of candidates) {
    if (!source || !existsImpl(source)) continue
    if (!win || !/\.(cmd|bat)$/i.test(source)) return { file: source, prefix: [], source }
    // Read the launcher, never execute it or pass it through cmd.exe.
    let launcher
    try { launcher = readFileImpl(source) } catch { continue }
    for (const line of launcher.split(/\r?\n/)) {
      const match = line.match(/(?:^|\s|@)"([^"]*bun\.exe)"\s+"([^"]*[\\/]cli[\\/]alma)"/i)
      if (!match) continue
      const [file, script] = match.slice(1).map(p => paths.normalize(p.replace(/^%~dp0/i, () => paths.dirname(source) + '\\')))
      if (paths.isAbsolute(file) && paths.isAbsolute(script) && existsImpl(file) && existsImpl(script)) {
        return { file, prefix: [script], source }
      }
    }
  }
  return { file: win ? 'alma.exe' : 'alma', prefix: [], source: 'PATH' }
}

export function createAlmaRunner({ execFileImpl = execute, resolveCommand = resolveAlmaCommand,
  env = process.env, platform = process.platform, home = os.homedir(), timeoutMs = 30000, signal } = {}) {
  let command
  return async (args, options = {}) => {
    if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw new TypeError('Expected Alma argv')
    command ??= resolveCommand({ env, platform, home })
    return execFileImpl(command.file, [...command.prefix, ...args], {
      shell: false, windowsHide: true, encoding: 'utf8', env, signal: options.signal ?? signal,
      timeout: options.timeoutMs ?? timeoutMs, maxBuffer: 2 * 1024 * 1024,
    })
  }
}

export async function sendMediaToThread({ runner, threadId, filePath, kind = 'file', caption, signal }) {
  if (!isNotifyThreadId(threadId) || !path.isAbsolute(filePath)) throw new TypeError('Invalid media target')
  const command = new Map([['image', 'photo'], ['video', 'video'], ['audio', 'audio']]).get(kind) ?? 'file'
  const args = ['send', command, '--thread', threadId, filePath]
  if (caption) args.push(caption)
  return signal ? runner(args, { signal }) : runner(args)
}

function localBase(base = process.env.ALMA_API_URL || 'http://127.0.0.1:23001') {
  const url = new URL(base)
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Alma API must use a loopback origin')
  }
  return url.origin
}

async function localRequest(fetchImpl, url, options, signal) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal?.throwIfAborted()
  signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, 10000)
  try {
    const res = await fetchImpl(url, { ...options, redirect: 'error', signal: controller.signal })
    if (!res.ok) throw Object.assign(new Error(`Alma HTTP ${res.status}`), { status: res.status })
    if (res.status === 204 || !res.json) return null
    try { return await res.json() } catch { return null }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

export function notifyThread({ threadId, text, noContext = false, alert = 'unread', almaApiBase,
  fetchImpl = globalThis.fetch, signal }) {
  if (!isNotifyThreadId(threadId)) throw new TypeError('Invalid Alma thread')
  return localRequest(fetchImpl, `${localBase(almaApiBase)}/api/threads/${encodeURIComponent(threadId)}/notify`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, noContext, ...(alert ? { alert } : {}) }),
  }, signal)
}

export function getThreadRunStatus({ threadId, almaApiBase, fetchImpl = globalThis.fetch, signal }) {
  if (!isNotifyThreadId(threadId)) throw new TypeError('Invalid Alma thread')
  return localRequest(fetchImpl, `${localBase(almaApiBase)}/api/threads/${encodeURIComponent(threadId)}/run-status`, {
    method: 'GET',
  }, signal)
}

export function sendThreadMessage({ threadId, text, model = 'plugin:alma-muse-plugin:muse-ai:muse', almaApiBase,
  fetchImpl = globalThis.fetch, signal }) {
  if (!isNotifyThreadId(threadId)) throw new TypeError('Invalid Alma thread')
  if (typeof text !== 'string' || !text.trim()) throw new TypeError('Text is required')
  return localRequest(fetchImpl, `${localBase(almaApiBase)}/api/threads/${encodeURIComponent(threadId)}/send`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: text.trim(), ...(model ? { model } : {}) }),
  }, signal)
}

const caches = new WeakMap()
export async function discoverMuseBot({ almaApiBase, fetchImpl = globalThis.fetch, signal, now = Date.now } = {}) {
  const base = localBase(almaApiBase)
  if (!caches.has(fetchImpl)) caches.set(fetchImpl, new Map())
  const cache = caches.get(fetchImpl)
  const cached = cache.get(base)
  if (cached?.expires > now()) return cached.value
  const body = await localRequest(fetchImpl, `${base}/api/bots`, { method: 'GET' }, signal)
  const bots = Array.isArray(body) ? body : body?.bots ?? body?.data ?? []
  const bot = bots.find(b => /alma-muse-plugin|muse-ai/.test(b?.model ?? '')) ?? bots.find(b => b?.slug === 'muse')
  const value = bot ? { id: bot.id, slug: bot.slug, name: bot.name, dmThreadId: bot.dmThreadId } : null
  cache.set(base, { value, expires: now() + 60000 })
  return value
}

// cli.save_resources reports the absolute local filename in row.file, NOT row.path.
export async function relayMedia({ files, bridge, runner, threadId, signal,
  downloadDir = path.join(os.homedir(), '.config', 'alma-muse-plugin', 'downloads') }) {
  const notes = []
  const dir = path.resolve(downloadDir)
  for (const file of new Map(files.filter(f => f?.path).map(f => [f.path, f])).values()) {
    signal?.throwIfAborted()
    let saved
    try {
      const { rows } = await bridge.download({ path: file.path, dir, byteLen: file.byte_len })
      signal?.throwIfAborted()
      const row = rows?.[0]
      if (!row?.file || row.error || !path.isAbsolute(row.file)) throw new Error('No saved file')
      const rel = path.relative(dir, row.file)
      if (!rel || rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) throw new Error('Unexpected download directory')
      saved = row.file
      if (threadId) await sendMediaToThread({ runner, threadId, filePath: saved, kind: file.kind, signal })
      else notes.push(`附件已保存：${saved}`)
    } catch {
      signal?.throwIfAborted()
      notes.push(saved ? `附件回传失败，已保存：${saved}` : '附件下载失败，请在 muse.ai 查看。')
    }
  }
  return notes
}
