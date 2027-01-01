import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_SOURCE_DIR,
  deployPlugin,
  parseArgs,
  printPlan,
  validateApiBase,
} from '../scripts/deploy.mjs'

async function makeTempRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'alma-muse-deploy-'))
}

async function writeFile(root, relativePath, content) {
  const filePath = path.join(root, ...relativePath.split('/'))
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, content)
}

async function exists(filePath) {
  try {
    await fs.lstat(filePath)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function makeSource(root) {
  for (const relativePath of ['manifest.json', 'package.json', 'main.ts']) {
    await writeFile(root, relativePath, `${relativePath}\n`)
  }
  await writeFile(root, 'README.md', '# Muse\n')
  await writeFile(root, 'README.zh-CN.md', '# Muse 中文\n')
  await writeFile(root, 'core/bridge.mjs', 'export const bridge = true\n')
  await writeFile(root, 'core/nested/panel.mjs', 'export const panel = true\n')
  await writeFile(root, 'core/nested/ignored.js', 'not runtime\n')
  await writeFile(root, 'test/should-not-copy.test.mjs', 'secret test fixture\n')
  await writeFile(root, 'scripts/should-not-copy.mjs', 'deployment helper\n')
  await writeFile(root, '.git/config', 'fake git data\n')
  await writeFile(root, '.env', 'SECRET=do-not-copy\n')
}

test('deploys only the runtime allowlist and removes stale core mjs files', async t => {
  const root = await makeTempRoot()
  const sourceDir = path.join(root, 'source')
  const targetDir = path.join(root, 'target')
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  await makeSource(sourceDir)
  await writeFile(targetDir, 'custom.txt', 'keep me\n')
  await writeFile(targetDir, 'core/stale.mjs', 'remove me\n')
  await writeFile(targetDir, 'core/nested/removed.mjs', 'remove me too\n')
  await writeFile(targetDir, 'core/keep.txt', 'keep non-mjs\n')

  const result = await deployPlugin({ sourceDir, targetDir })

  assert.deepEqual(new Set(result.copied), new Set([
    'README.md',
    'README.zh-CN.md',
    'core/bridge.mjs',
    'core/nested/panel.mjs',
    'main.ts',
    'manifest.json',
    'package.json',
  ]))
  assert.deepEqual(new Set(result.deleted), new Set([
    'core/nested/removed.mjs',
    'core/stale.mjs',
  ]))
  for (const relativePath of result.copied) {
    assert.equal(await exists(path.join(targetDir, ...relativePath.split('/'))), true)
  }
  assert.equal(await exists(path.join(targetDir, 'core/stale.mjs')), false)
  assert.equal(await exists(path.join(targetDir, 'core/nested/removed.mjs')), false)
  assert.equal(await fs.readFile(path.join(targetDir, 'custom.txt'), 'utf8'), 'keep me\n')
  assert.equal(await fs.readFile(path.join(targetDir, 'core/keep.txt'), 'utf8'), 'keep non-mjs\n')
  for (const forbidden of [
    'test/should-not-copy.test.mjs',
    'scripts/should-not-copy.mjs',
    '.git/config',
    '.env',
    'core/nested/ignored.js',
  ]) {
    assert.equal(await exists(path.join(targetDir, ...forbidden.split('/'))), false, forbidden)
  }
})

test('core .py files follow the same recursive copy and stale cleanup rules as .mjs', async t => {
  const root = await makeTempRoot()
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const sourceDir = path.join(root, 'source')
  const targetDir = path.join(root, 'target')
  await makeSource(sourceDir)
  const helper = 'core/muse-gateway-helper.py'
  const stale = 'core/nested/obsolete.py'
  await writeFile(sourceDir, helper, '# new helper\n')
  await writeFile(sourceDir, 'core/nested/tool.py', '# nested\n')
  await writeFile(sourceDir, 'core/skip.pyc', 'bytecode')
  await writeFile(sourceDir, 'scripts/skip.py', '# not core')
  await writeFile(targetDir, helper, '# old helper\n')
  await writeFile(targetDir, stale, '# obsolete\n')
  await writeFile(targetDir, 'core/cache.pyc', 'untouched')
  const preview = await deployPlugin({ sourceDir, targetDir, dryRun: true })
  assert.deepEqual(preview.plan.copy.filter(p => p.endsWith('.py')), [helper, 'core/nested/tool.py'])
  assert.deepEqual(preview.plan.delete, [stale])
  assert.equal(await exists(path.join(targetDir, stale)), true)
  const result = await deployPlugin({ sourceDir, targetDir })
  assert.deepEqual(result.copied, preview.plan.copy)
  assert.deepEqual(result.deleted, [stale])
  assert.equal(await fs.readFile(path.join(targetDir, helper), 'utf8'), '# new helper\n')
  assert.equal(await fs.readFile(path.join(targetDir, 'core/nested/tool.py'), 'utf8'), '# nested\n')
  assert.equal(await exists(path.join(targetDir, stale)), false)
  assert.equal(await exists(path.join(targetDir, 'scripts/skip.py')), false)
  assert.equal(await exists(path.join(targetDir, 'core/skip.pyc')), false)
  assert.equal(await fs.readFile(path.join(targetDir, 'core/cache.pyc'), 'utf8'), 'untouched')
})

test('dry-run prints the plan and does not create, copy, delete, or refresh', async t => {
  const root = await makeTempRoot()
  const sourceDir = path.join(root, 'source')
  const targetDir = path.join(root, 'target')
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  await makeSource(sourceDir)
  await writeFile(targetDir, 'core/stale.mjs', 'keep during dry-run\n')
  const lines = []
  const result = await deployPlugin({ sourceDir, targetDir, dryRun: true, refresh: true })
  printPlan(result.plan, line => lines.push(line))

  assert.equal(result.dryRun, true)
  assert.equal(result.refreshed, false)
  assert.equal(lines.includes('copy manifest.json'), true)
  assert.equal(lines.includes('copy core/bridge.mjs'), true)
  assert.equal(lines.includes('delete core/stale.mjs'), true)
  assert.equal(await fs.readFile(path.join(targetDir, 'core/stale.mjs'), 'utf8'), 'keep during dry-run\n')
  assert.equal(await exists(path.join(targetDir, 'manifest.json')), false)
})

test('target argument overrides ALMA_MUSE_DEPLOY_DIR and defaults source from import.meta.url', () => {
  const envTarget = path.join(os.tmpdir(), 'alma-muse-env-target')
  const cliTarget = path.join(os.tmpdir(), 'alma-muse-cli-target')
  const fromEnv = parseArgs([], { ALMA_MUSE_DEPLOY_DIR: envTarget })
  const fromCli = parseArgs(['--target', cliTarget], { ALMA_MUSE_DEPLOY_DIR: envTarget })

  assert.equal(fromEnv.targetDir, envTarget)
  assert.equal(fromCli.targetDir, cliTarget)
  assert.equal(path.resolve(fromCli.sourceDir), path.resolve(DEFAULT_SOURCE_DIR))
  assert.equal(fromCli.refresh, false)
})

test('refreshes Alma and enables muse through a loopback mock only', async t => {
  const root = await makeTempRoot()
  const sourceDir = path.join(root, 'source')
  const targetDir = path.join(root, 'target')
  const requests = []
  const server = http.createServer((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      requests.push({
        method: request.method,
        url: request.url,
        body: Buffer.concat(chunks).toString('utf8'),
      })
      response.writeHead(204)
      response.end()
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await fs.rm(root, { recursive: true, force: true })
  })

  await makeSource(sourceDir)
  const address = server.address()
  const apiBase = `http://127.0.0.1:${address.port}`
  const result = await deployPlugin({
    sourceDir,
    targetDir,
    apiBase,
    refresh: true,
    enableModel: true,
  })

  assert.equal(result.refreshed, true)
  assert.equal(result.modelEnabled, true)
  assert.deepEqual(requests, [
    { method: 'POST', url: '/api/plugins/refresh', body: '' },
    {
      method: 'PUT',
      url: '/api/providers/plugin:alma-muse-plugin:muse-ai/models',
      body: JSON.stringify({
        models: ['muse'],
        availableModels: [{ id: 'muse', capabilityOverrides: { functionCalling: true, vision: true } }],
      }),
    },
  ])
})

test('rejects non-loopback API bases and requires refresh for model enablement', async () => {
  assert.equal(validateApiBase('http://127.0.0.1:23001').hostname, '127.0.0.1')
  assert.equal(validateApiBase('http://[::1]:23001').hostname, '[::1]')
  assert.throws(() => validateApiBase('http://example.com:23001'), /loopback/)
  assert.throws(() => validateApiBase('http://127.0.0.1:23001/path?token=secret'), /query/)
  assert.throws(() => parseArgs(['--enable-model']), /requires --refresh/)
})
