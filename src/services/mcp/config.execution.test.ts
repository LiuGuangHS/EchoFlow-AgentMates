import '../../../preload.ts'
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { McpServerConfigForProcessTransport } from '../../entrypoints/sdk/coreTypes.js'
import {
  filterMcpServersByPolicy,
  getMcpServerSignature,
  isMcpServerDisabledForExecution,
  parseMcpConfigFromFilePath,
  resolveProjectMcpDirectorySync,
} from './config.js'
import { getGlobalClaudeFile } from '../../utils/env.js'
import {
  _setGlobalConfigCacheForTesting,
  DEFAULT_GLOBAL_CONFIG,
  getProjectPathForConfig,
} from '../../utils/config.js'
import { getFsImplementation, setFsImplementation } from '../../utils/fsOperations.js'
import * as platform from '../../utils/platform.js'
import * as settings from '../../utils/settings/settings.js'

let root: string
let previousConfigDir: string | undefined
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'qa005-config-'))
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = root
  getGlobalClaudeFile.cache.clear?.()
})
afterEach(async () => {
  mock.restore()
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  getGlobalClaudeFile.cache.clear?.()
  getProjectPathForConfig.cache.clear?.()
  _setGlobalConfigCacheForTesting(null)
  await rm(root, { recursive: true, force: true })
})

describe('MCP project configuration reads', () => {
  test('uses the configured filesystem for both directory identity checks', async () => {
    const original = getFsImplementation()
    const paths: string[] = []
    const adapter = {
      ...original,
      delegate: original,
      statSync(path: string) {
        paths.push(path)
        return this.delegate.statSync(path)
      },
    }
    const canonical = await realpath(root)
    const file = join(root, '.mcp.json')
    await writeFile(file, '{}')
    setFsImplementation(adapter)
    try {
      expect(resolveProjectMcpDirectorySync(root)).toBe(canonical)
      expect(paths).toEqual([root, canonical])
      expect(() => resolveProjectMcpDirectorySync(file)).toThrow('Project directory is unavailable')
    } finally {
      setFsImplementation(original)
    }
  })

  test('expands legacy stdio before Windows npx warnings and leaves the file intact', async () => {
    spyOn(platform, 'getPlatform').mockReturnValue('windows')
    const filePath = join(root, '.mcp.json')
    const contents = JSON.stringify({
      futureTop: { keep: true },
      mcpServers: {
        legacy: { command: '${MCP_FIXTURE_NPX:-npx}', futureField: 42 },
        explicit: { type: 'stdio', command: 'C:\\bin\\npx', args: ['tool'] },
        wrapped: { command: 'cmd', args: ['/c', 'npx'] },
        remote: { type: 'sse', url: 'https://fixture.invalid/${MCP_FIXTURE_PATH:-npx}' },
      },
    })
    await writeFile(filePath, contents)
    const { config, errors } = parseMcpConfigFromFilePath({ filePath, expandVars: true, scope: 'project' })
    expect(errors.map(error => error.path)).toEqual(['mcpServers.legacy', 'mcpServers.explicit'])
    expect(errors.every(error => error.mcpErrorMetadata?.severity === 'warning')).toBe(true)
    const legacy = config?.mcpServers.legacy
    if (!legacy) throw new Error('Missing legacy server')
    expect(legacy).not.toHaveProperty('type')
    expect(getMcpServerSignature(legacy)).toBe('stdio:["npx"]')
    expect(config?.mcpServers.remote).toMatchObject({ type: 'sse', url: 'https://fixture.invalid/npx' })
    expect(await readFile(filePath, 'utf8')).toBe(contents)
  })

  test('applies command policy to wire stdio without args and keeps URL policy separate', () => {
    spyOn(settings, 'getSettingsForSource').mockReturnValue(null)
    spyOn(settings, 'getInitialSettings').mockReturnValue({
      allowedMcpServers: [{ serverCommand: ['npx'] }, { serverUrl: 'https://fixture.invalid/*' }],
      deniedMcpServers: [{ serverCommand: ['npx', 'blocked'] }],
    })
    const legacy = { command: 'npx' }
    const remote: McpServerConfigForProcessTransport = { type: 'sse', url: 'https://fixture.invalid/npx' }
    const sdk: McpServerConfigForProcessTransport = { type: 'sdk', name: 'managed-by-sdk' }
    const servers: Record<string, McpServerConfigForProcessTransport> = {
      legacy, remote, sdk, denied: { command: 'npx', args: ['blocked'] }, other: { command: 'other' },
    }
    expect(filterMcpServersByPolicy(servers)).toEqual({
      allowed: { legacy, remote, sdk }, blocked: ['denied', 'other'],
    })
  })
})

describe('MCP execution policy freshness', () => {
  test('reads another process write immediately even when the global cache still permits it', async () => {
    // Make the projects independent even when the temporary directory is in a checkout.
    await mkdir(join(root, '.git'))
    await mkdir(join(root, 'other', '.git'), { recursive: true })
    const key = getProjectPathForConfig(root)
    _setGlobalConfigCacheForTesting({
      ...DEFAULT_GLOBAL_CONFIG,
      projects: {
        [key]: {
          allowedTools: [],
          mcpContextUris: [],
          projectOnboardingSeenCount: 0,
          disabledMcpServers: [],
        },
      },
    })
    const file = getGlobalClaudeFile()
    expect(isMcpServerDisabledForExecution('echo', root)).toBe(false)
    const proc = Bun.spawn([process.execPath, '-e', 'require("fs").writeFileSync(process.argv[1], process.argv[2])', file,
      JSON.stringify({ projects: { [key]: { disabledMcpServers: ['echo'] } } })], { stdout: 'pipe', stderr: 'pipe' })
    expect(await proc.exited).toBe(0)
    expect(isMcpServerDisabledForExecution('echo', root)).toBe(true)
    expect(isMcpServerDisabledForExecution('echo', join(root, 'other'))).toBe(false)
    await writeFile(file, JSON.stringify({ projects: { [key]: { disabledMcpServers: [] } } }))
    expect(isMcpServerDisabledForExecution('echo', root)).toBe(false)
  })

  test('does not authorize execution from unreadable policy shapes', async () => {
    const key = getProjectPathForConfig(root)
    for (const contents of [
      '{', 'null', '[]', '{"projects":null}', '{"projects":[]}',
      JSON.stringify({ projects: { [key]: null } }),
      JSON.stringify({ projects: { [key]: [] } }),
      JSON.stringify({ projects: { [key]: { disabledMcpServers: 'echo' } } }),
      JSON.stringify({ projects: { [key]: { disabledMcpServers: [42] } } }),
    ]) {
      await writeFile(getGlobalClaudeFile(), contents)
      expect(() => isMcpServerDisabledForExecution('echo', root)).toThrow('Cannot read MCP enablement state')
    }
  })
})
