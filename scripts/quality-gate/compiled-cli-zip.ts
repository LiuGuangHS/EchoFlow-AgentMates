import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { buildEchoFlowOwnershipMarker } from '../../src/utils/echoFlowConfigRoot'
import { createSandboxedTestEnvironment } from '../pr/test-environment'

// Both callers stage the executable in a private temporary directory and own its cleanup.
export async function assertCompiledCliZipInstall(executable: string, target: 'desktop' | 'mobile') {
  const fixture = dirname(executable)
  // Keep cwd and executable together so neither can resolve a checkout's node_modules.
  assert.throws(
    () => createRequire(executable).resolve('fflate'),
    /Cannot find (?:module|package) ['"]fflate['"]/,
  )
  assert.throws(
    () => createRequire(executable).resolve('@anthropic-ai/mcpb/browser'),
    /Cannot find (?:module|package) ['"]@anthropic-ai\/mcpb/,
  )

  const home = join(fixture, 'home')
  const config = join(home, target === 'mobile' ? '.claude' : 'storage')
  const plugins = join(config, 'plugins')
  const market = join(fixture, 'market')
  const manifest = JSON.stringify({
    name: 'demo', version: '1.0.0', description: 'Offline ZIP fixture', mcpServers: './demo.mcpb',
  })
  const bundle = zipSync({
    'manifest.json': strToU8(JSON.stringify({
      manifest_version: '0.3', name: 'bundled', version: '1.0.0',
      description: 'Offline MCP bundle', author: { name: 'Fixture' },
      server: {
        type: 'node', entry_point: 'index.js',
        mcp_config: { command: 'node', args: ['${__dirname}/index.js'] },
      },
    })),
    'index.js': strToU8('console.log("fixture")'),
  })
  await mkdir(plugins, { recursive: true })
  await writeFile(join(config, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
  await mkdir(join(market, '.claude-plugin'), { recursive: true })
  await mkdir(join(market, 'demo', '.claude-plugin'), { recursive: true })
  await writeFile(join(market, 'demo', '.claude-plugin', 'plugin.json'), manifest)
  const sourceBundle = join(market, 'demo', 'demo.mcpb')
  await writeFile(sourceBundle, bundle)
  await writeFile(join(market, '.claude-plugin', 'marketplace.json'), JSON.stringify({
    name: 'test-market', owner: { name: 'Fixture' },
    plugins: [{ name: 'demo', source: './demo', version: '1.0.0' }],
  }))
  await writeFile(join(plugins, 'known_marketplaces.json'), JSON.stringify({
    'test-market': {
      source: { source: 'directory', path: market },
      installLocation: market,
      lastUpdated: new Date(0).toISOString(),
    },
  }))

  const env = createSandboxedTestEnvironment(home, {
    CLAUDE_CONFIG_DIR: config,
    CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE: '1',
    CLAUDE_CODE_PLUGIN_CACHE_DIR: plugins,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    BUN_OPTIONS: '--no-env-file --no-install',
    BUN_INSTALL_CACHE_DIR: join(home, 'bun-cache'),
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
  })
  const prefix: string[] = []
  if (target === 'mobile') {
    env.ECHOFLOW_MOBILE_INSTANCE = randomUUID()
    env.PATH = join(home, 'tmp')
    prefix.push('cli', '--app-root', home)
  }

  const run = promisify(execFile)
  const options = { cwd: fixture, env, timeout: 30_000 }
  await run(executable, [...prefix, 'plugin', 'install', 'demo@test-market'], options)
  const archivePath = join(plugins, 'cache', 'test-market', 'demo', '1.0.0.zip')
  const archive = await readFile(archivePath)
  const files = unzipSync(archive)
  assert.equal(new TextDecoder().decode(files['.claude-plugin/plugin.json']), manifest)
  assert.deepEqual(files['demo.mcpb'], bundle, 'Cached ZIP must contain the original MCPB bytes')

  // Keep the marketplace manifest for version lookup, but rule out a source fallback.
  await unlink(sourceBundle)
  const { stdout } = await run(executable, [...prefix, 'plugin', 'list', '--json'], options)
  const installed: unknown = JSON.parse(stdout)
  assert.ok(Array.isArray(installed))
  const plugin = installed.find(entry => entry.id === 'demo@test-market')
  assert.ok(plugin, 'Missing installed demo@test-market')
  assert.equal(plugin.installPath, archivePath)
  assert.equal(plugin.enabled, true)
  assert.deepEqual(plugin.errors ?? [], [])
  assert.equal(plugin.mcpServers?.bundled?.command, 'node')
  assert.match(plugin.mcpServers.bundled.args[0], /[\\/]\.mcpb-cache[\\/][a-f0-9]+[\\/]index\.js$/)
  assert.deepEqual(await readFile(archivePath), archive)
}
