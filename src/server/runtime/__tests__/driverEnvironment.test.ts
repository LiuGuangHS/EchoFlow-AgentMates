import { afterEach, beforeEach, expect, test } from 'bun:test'
import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeSdk } from '../__fixtures__/fakeSdkQuery.js'
import { createClaudeAgentSdkDriver } from '../claudeAgentSdkDriver.js'
import { createDshDriver } from '../dshDriver.js'

const privateKeys = [
  'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'DEEPSEEK_API_KEY', 'DEEPSEEK_OAUTH_FILE',
  'ECHOFLOW_DEEPSEEK_OAUTH_PROVIDER', 'ANTHROPIC_BASE_URL', 'HTTPS_PROXY', 'OPENAI_API_KEY',
]
const previous = new Map<string, string | undefined>()
let cwd: string

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'runtime-env-'))
  for (const key of [...privateKeys, 'ANTHROPIC_API_KEY', 'ECHOFLOW_API_KEY', 'DSH_HOME', 'CLAUDE_CONFIG_DIR']) {
    previous.set(key, process.env[key])
    process.env[key] = key.endsWith('_HOME') || key.endsWith('_DIR') ? cwd : 'parent-fixture'
  }
})

afterEach(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  previous.clear()
  rmSync(cwd, { recursive: true, force: true })
})

test('SDK query receives only the selected key and its own config directory', async () => {
  const sdk = createFakeSdk()
  const driver = createClaudeAgentSdkDriver({ query: sdk.query })
  const connection = await driver.start({
    installation: {} as never, runId: 'sdk', cwd,
    env: { ANTHROPIC_API_KEY: 'selected-sdk', LANG: undefined },
  })
  try {
    await connection.openSession({ sessionId: 'session', cwd })
    const env = sdk.calls[0]!.options.env
    expect(env.ANTHROPIC_API_KEY).toBe('selected-sdk')
    expect(env.CLAUDE_CONFIG_DIR).toBe(cwd)
    expect(env.LANG).toBeUndefined()
    expect(env.PATH).toBe(process.env.PATH)
    expect([...privateKeys, 'ECHOFLOW_API_KEY', 'DSH_HOME'].filter(key => env[key] !== undefined)).toEqual([])
    process.env.CLAUDE_CONFIG_DIR = join(cwd, 'different-account')
    env.ANTHROPIC_API_KEY = 'changed-by-first-query'
    await connection.openSession({ sessionId: 'second', cwd })
    const next = sdk.calls[1]!.options.env
    expect(next.CLAUDE_CONFIG_DIR).toBe(cwd)
    expect(next.ANTHROPIC_API_KEY).toBe('selected-sdk')
  } finally {
    await connection.close()
  }
})

test('DSH ACP launches with the selected gateway key and no inherited account or API key', async () => {
  const fixture = join(import.meta.dir, '..', '__fixtures__', 'fixtureAcpAgent.ts')
  let env: NodeJS.ProcessEnv = {}
  const spawn = ((file: string, args: string[], options: SpawnOptions) => {
    env = options.env ?? {}
    return nodeSpawn(file, args, options)
  }) as typeof nodeSpawn
  const driver = createDshDriver({ resolveCommand: () => [process.execPath, '--no-env-file', '--no-install', fixture], spawn })
  const connection = await driver.start({
    installation: {} as never, runId: 'dsh', cwd,
    env: { ECHOFLOW_API_KEY: 'selected-gateway', LANG: undefined },
  })
  try {
    expect(env.ECHOFLOW_API_KEY).toBe('selected-gateway')
    expect(env.DSH_HOME).toBe(cwd)
    expect(env.LANG).toBeUndefined()
    expect(env.PATH).toBe(process.env.PATH)
    expect([...privateKeys, 'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR'].filter(key => env[key] !== undefined)).toEqual([])
  } finally {
    await connection.close()
  }
})
