import fs from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))

export const DEFAULT_SOURCE_DIR = path.resolve(SCRIPT_DIR, '..')
export const DEFAULT_TARGET_DIR = path.join(
  os.homedir(),
  '.config',
  'alma',
  'plugins',
  'alma-muse-plugin',
)
export const DEFAULT_API_BASE = 'http://127.0.0.1:23001'

const REQUIRED_TOP_LEVEL_FILES = ['manifest.json', 'package.json', 'main.ts']
const OPTIONAL_TOP_LEVEL_FILES = ['README.md', 'README.zh-CN.md']

function posixRelative(relativePath) {
  return relativePath.split(path.sep).join('/')
}

function normalizeRelative(relativePath) {
  return posixRelative(relativePath).replace(/^\.\//, '')
}

function isNotFound(error) {
  return error && error.code === 'ENOENT'
}

async function lstatOrUndefined(filePath) {
  try {
    return await fs.lstat(filePath)
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw error
  }
}

async function assertDirectory(directory, label) {
  const stats = await lstatOrUndefined(directory)
  if (!stats) return false
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${label} must be a real directory: ${directory}`)
  }
  return true
}

async function ensureDirectory(directory, label) {
  const exists = await assertDirectory(directory, label)
  if (exists) return
  await fs.mkdir(directory, { recursive: true })
  await assertDirectory(directory, label)
}

async function assertSourceFile(filePath, relativePath) {
  const stats = await lstatOrUndefined(filePath)
  if (!stats || stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`Required source file is missing or not a regular file: ${relativePath}`)
  }
}

async function collectCoreFiles(directory, prefix = '') {
  const stats = await lstatOrUndefined(directory)
  if (!stats) return []
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`core must be a real directory: ${directory}`)
  }

  const entries = await fs.readdir(directory, { withFileTypes: true })
  entries.sort((left, right) => left.name.localeCompare(right.name))

  const files = []
  for (const entry of entries) {
    const relativePath = prefix ? path.join(prefix, entry.name) : entry.name
    const absolutePath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...await collectCoreFiles(absolutePath, relativePath))
      continue
    }
    if (entry.isFile() && (entry.name.endsWith('.mjs') || entry.name.endsWith('.py'))) {
      files.push(normalizeRelative(relativePath))
    }
  }
  return files
}

async function collectSourceFiles(sourceDir) {
  const files = []
  for (const relativePath of REQUIRED_TOP_LEVEL_FILES) {
    await assertSourceFile(path.join(sourceDir, relativePath), relativePath)
    files.push(relativePath)
  }

  for (const relativePath of OPTIONAL_TOP_LEVEL_FILES) {
    const stats = await lstatOrUndefined(path.join(sourceDir, relativePath))
    if (stats) {
      if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new Error(`Optional source file is not a regular file: ${relativePath}`)
      }
      files.push(relativePath)
    }
  }

  const coreFiles = await collectCoreFiles(path.join(sourceDir, 'core'), 'core')
  files.push(...coreFiles)
  return files.sort()
}

async function collectTargetCoreFiles(targetDir) {
  const targetStats = await lstatOrUndefined(targetDir)
  if (!targetStats) return []
  if (targetStats.isSymbolicLink() || !targetStats.isDirectory()) {
    throw new Error(`Target must be a real directory: ${targetDir}`)
  }
  return collectCoreFiles(path.join(targetDir, 'core'), 'core')
}

async function buildDeploymentPlan(sourceDir, targetDir) {
  const sourceFiles = await collectSourceFiles(sourceDir)
  const targetCoreFiles = await collectTargetCoreFiles(targetDir)
  const sourceSet = new Set(sourceFiles)
  const deleted = targetCoreFiles.filter(relativePath => !sourceSet.has(relativePath)).sort()
  return {
    copy: sourceFiles,
    delete: deleted,
  }
}

function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1')
  if (host === 'localhost' || host === '::1') return true
  const octets = host.split('.')
  if (octets.length !== 4 || octets.some(octet => !/^\d+$/.test(octet))) return false
  const numbers = octets.map(Number)
  return numbers.every(number => number >= 0 && number <= 255) && numbers[0] === 127
}

export function validateApiBase(value = DEFAULT_API_BASE) {
  let url
  try {
    url = new URL(value)
  } catch (error) {
    throw new Error(`Invalid --api-base URL: ${value}`)
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error(`--api-base must use http or https: ${value}`)
  }
  if (!isLoopbackHost(url.hostname)) {
    throw new Error(`--api-base host must be loopback: ${url.hostname}`)
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('--api-base must not contain credentials, query, or fragment')
  }
  return url
}

function endpointUrl(apiBase, endpointPath) {
  const base = validateApiBase(apiBase)
  const basePath = base.pathname.replace(/\/+$/, '')
  const endpoint = new URL(base.toString())
  endpoint.pathname = `${basePath}${endpointPath}` || '/'
  endpoint.search = ''
  endpoint.hash = ''
  return endpoint
}

function request(url, method, body = undefined) {
  const transport = url.protocol === 'https:' ? https : http
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const requestOptions = {
      method,
      hostname: url.hostname.replace(/^\[(.*)\]$/, '$1'),
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      headers: payload
        ? {
            'content-type': 'application/json',
            'content-length': payload.length,
          }
        : { 'content-length': 0 },
    }
    const req = transport.request(requestOptions, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => {
        const responseBody = Buffer.concat(chunks).toString('utf8')
        if (response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(`${method} ${url.pathname} failed with HTTP ${response.statusCode}: ${responseBody}`))
          return
        }
        resolve({ statusCode: response.statusCode, body: responseBody })
      })
    })
    req.setTimeout(10_000, () => req.destroy(new Error(`${method} ${url.pathname} timed out`)))
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

async function assertSafeDestination(filePath) {
  const stats = await lstatOrUndefined(filePath)
  if (stats?.isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symbolic link: ${filePath}`)
  }
}

async function copyRuntimeFile(sourceDir, targetDir, relativePath) {
  const sourcePath = path.join(sourceDir, ...relativePath.split('/'))
  const targetPath = path.join(targetDir, ...relativePath.split('/'))
  await assertSafeDestination(targetPath)
  await ensureDirectory(path.dirname(targetPath), `Target parent for ${relativePath}`)
  await fs.copyFile(sourcePath, targetPath)
}

async function deleteStaleCoreFile(targetDir, relativePath) {
  const targetPath = path.join(targetDir, ...relativePath.split('/'))
  const stats = await lstatOrUndefined(targetPath)
  if (!stats) return
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`Refusing to delete non-regular stale file: ${targetPath}`)
  }
  await fs.unlink(targetPath)
}

export async function deployPlugin(options = {}) {
  const sourceDir = path.resolve(options.sourceDir ?? DEFAULT_SOURCE_DIR)
  const targetDir = path.resolve(
    options.targetDir
      ?? options.target
      ?? process.env.ALMA_MUSE_DEPLOY_DIR
      ?? DEFAULT_TARGET_DIR,
  )
  const dryRun = Boolean(options.dryRun)
  const refresh = Boolean(options.refresh)
  const enableModel = Boolean(options.enableModel)
  if (enableModel && !refresh) {
    throw new Error('--enable-model requires --refresh')
  }

  const plan = await buildDeploymentPlan(sourceDir, targetDir)
  if (dryRun) {
    return {
      sourceDir,
      targetDir,
      dryRun: true,
      plan,
      copied: [],
      deleted: [],
      refreshed: false,
      modelEnabled: false,
    }
  }

  await ensureDirectory(targetDir, 'Target')
  if (plan.copy.some(relativePath => relativePath.startsWith('core/')) || plan.delete.length > 0) {
    await ensureDirectory(path.join(targetDir, 'core'), 'Target core')
  }

  for (const relativePath of plan.delete) {
    await deleteStaleCoreFile(targetDir, relativePath)
  }
  for (const relativePath of plan.copy) {
    await copyRuntimeFile(sourceDir, targetDir, relativePath)
  }

  let refreshed = false
  let modelEnabled = false
  if (refresh) {
    const apiBase = options.apiBase ?? DEFAULT_API_BASE
    await request(endpointUrl(apiBase, '/api/plugins/refresh'), 'POST')
    refreshed = true
    if (enableModel) {
      await request(
        endpointUrl(apiBase, '/api/providers/plugin:alma-muse-plugin:muse-ai/models'),
        'PUT',
        {
          models: ['muse'],
          availableModels: [{ id: 'muse', capabilityOverrides: { functionCalling: true, vision: true } }],
        },
      )
      modelEnabled = true
    }
  }

  return {
    sourceDir,
    targetDir,
    dryRun: false,
    plan,
    copied: [...plan.copy],
    deleted: [...plan.delete],
    refreshed,
    modelEnabled,
  }
}

export function parseArgs(args, env = process.env) {
  const options = {
    sourceDir: DEFAULT_SOURCE_DIR,
    targetDir: env.ALMA_MUSE_DEPLOY_DIR ?? DEFAULT_TARGET_DIR,
    apiBase: DEFAULT_API_BASE,
    dryRun: false,
    refresh: false,
    enableModel: false,
    help: false,
  }

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === '--dry-run') {
      options.dryRun = true
    } else if (argument === '--refresh') {
      options.refresh = true
    } else if (argument === '--enable-model') {
      options.enableModel = true
    } else if (argument === '--help' || argument === '-h') {
      options.help = true
    } else if (argument === '--target' || argument === '--api-base') {
      const value = args[++index]
      if (!value || value.startsWith('--')) {
        throw new Error(`${argument} requires a value`)
      }
      if (argument === '--target') options.targetDir = value
      else options.apiBase = value
    } else if (argument.startsWith('--target=')) {
      options.targetDir = argument.slice('--target='.length)
      if (!options.targetDir) throw new Error('--target requires a value')
    } else if (argument.startsWith('--api-base=')) {
      options.apiBase = argument.slice('--api-base='.length)
      if (!options.apiBase) throw new Error('--api-base requires a value')
    } else {
      throw new Error(`Unknown argument: ${argument}`)
    }
  }

  if (options.enableModel && !options.refresh) {
    throw new Error('--enable-model requires --refresh')
  }
  if (options.refresh) validateApiBase(options.apiBase)
  return options
}

export function printPlan(plan, output = console.log) {
  for (const relativePath of plan.copy) output(`copy ${relativePath}`)
  for (const relativePath of plan.delete) output(`delete ${relativePath}`)
}

function isDirectExecution(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false
  try {
    return path.resolve(fileURLToPath(metaUrl)) === path.resolve(argv1)
  } catch {
    return false
  }
}

function usage() {
  return [
    'Usage: node scripts/deploy.mjs [options]',
    '',
    '  --dry-run             print copy/delete plan without writing',
    '  --target <dir>        override deployment directory',
    '  --refresh             refresh local Alma plugins after syncing',
    '  --api-base <url>      loopback API base (default: http://127.0.0.1:23001)',
    '  --enable-model        enable the muse model (requires --refresh)',
  ].join('\n')
}

if (isDirectExecution(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2))
    if (options.help) {
      console.log(usage())
    } else {
      const result = await deployPlugin(options)
      if (result.dryRun) {
        printPlan(result.plan)
      } else {
        console.log(`deployed ${result.copied.length} file(s), deleted ${result.deleted.length} stale file(s)`)
        if (result.refreshed) console.log('refreshed Alma plugins')
        if (result.modelEnabled) console.log('enabled model muse')
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
