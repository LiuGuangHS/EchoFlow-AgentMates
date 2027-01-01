import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { strictEqual } from 'node:assert/strict'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'

import { applyConfigEnvironmentVariables, applySafeConfigEnvironmentVariables } from './managedEnv.js'
import { deleteEnvWithLegacy, envNamesWithLegacy, readLegacyProductEnv } from '../shared/brandCompatibility.js'

let tmpDir: string
const originalEnv = {
  ECHOFLOW_AGENT_TEAMS_ENABLED: readLegacyProductEnv('AGENT_TEAMS_ENABLED'),
  ECHOFLOW_AGENT_TEAMS_DEFAULT: readLegacyProductEnv('AGENT_TEAMS_DEFAULT'),
  ECHOFLOW_SESSION_ID: readLegacyProductEnv('SESSION_ID'),
  CLAUDE_CODE_RESUME_INTERRUPTED_TURN: process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN,
  claude_code_resume_interrupted_turn: process.env.claude_code_resume_interrupted_turn,
  CLAUDE_CODE_ENTRYPOINT: process.env.CLAUDE_CODE_ENTRYPOINT,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST,
  CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
  CLAUDE_CODE_ACCOUNT_UUID: process.env.CLAUDE_CODE_ACCOUNT_UUID,
  CLAUDE_CODE_USER_EMAIL: process.env.CLAUDE_CODE_USER_EMAIL,
  CLAUDE_CODE_ORGANIZATION_UUID: process.env.CLAUDE_CODE_ORGANIZATION_UUID,
  ECHOFLOW_CLAUDE_OAUTH_GRANT_ID: process.env.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID,
  ANTHROPIC_CUSTOM_HEADERS: process.env.ANTHROPIC_CUSTOM_HEADERS,
  ANTHROPIC_UNIX_SOCKET: process.env.ANTHROPIC_UNIX_SOCKET,
  anthropic_custom_headers: process.env.anthropic_custom_headers,
  claude_code_account_uuid: process.env.claude_code_account_uuid,
  ECHOFLOW_LOCAL_ACCESS_TOKEN: readLegacyProductEnv('LOCAL_ACCESS_TOKEN'),
  ECHOFLOW_DESKTOP_SERVER_URL: readLegacyProductEnv('DESKTOP_SERVER_URL'),
  ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
  ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL,
  ECHOFLOW_IMAGE_PROVIDER_KIND: readLegacyProductEnv('IMAGE_PROVIDER_KIND'),
  ECHOFLOW_IMAGE_PROVIDER_ID: readLegacyProductEnv('IMAGE_PROVIDER_ID'),
  ECHOFLOW_IMAGE_MODEL: readLegacyProductEnv('IMAGE_MODEL'),
  ECHOFLOW_IMAGE_PROTOCOL: readLegacyProductEnv('IMAGE_PROTOCOL'),
  CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS: process.env.CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS,
  CLAUDE_CODE_PROVIDER_CLIENT_IDENTITY: process.env.CLAUDE_CODE_PROVIDER_CLIENT_IDENTITY,
}

function restoreEnv(key: keyof typeof originalEnv): void {
  const value = originalEnv[key]
  const legacyMatch = /^ECHOFLOW_(.+)$/.exec(key)
  const keys = legacyMatch ? envNamesWithLegacy(legacyMatch[1]!) : [key]
  for (const envKey of keys) delete process.env[envKey]
  if (value !== undefined) {
    process.env[key] = value
  }
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, JSON.stringify(value, null, 2), 'utf-8')
}

describe('managedEnv', () => {
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'managed-env-'))
    process.env.CLAUDE_CONFIG_DIR = tmpDir
    delete process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    delete process.env.CLAUDE_CODE_ACCOUNT_UUID
    delete process.env.CLAUDE_CODE_USER_EMAIL
    delete process.env.CLAUDE_CODE_ORGANIZATION_UUID
    delete process.env.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID
    delete process.env.ANTHROPIC_CUSTOM_HEADERS
    delete process.env.ANTHROPIC_UNIX_SOCKET
    delete process.env.anthropic_custom_headers
    delete process.env.claude_code_account_uuid
    deleteEnvWithLegacy(process.env, 'AGENT_TEAMS_ENABLED')
    deleteEnvWithLegacy(process.env, 'AGENT_TEAMS_DEFAULT')
    process.env.CLAUDE_CODE_ENTRYPOINT = 'sdk-cli'
    deleteEnvWithLegacy(process.env, 'LOCAL_ACCESS_TOKEN')
    deleteEnvWithLegacy(process.env, 'DESKTOP_SERVER_URL')
    delete process.env.ANTHROPIC_BASE_URL
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_AUTH_TOKEN
    delete process.env.ANTHROPIC_MODEL
    deleteEnvWithLegacy(process.env, 'IMAGE_PROVIDER_KIND')
    deleteEnvWithLegacy(process.env, 'IMAGE_PROVIDER_ID')
    deleteEnvWithLegacy(process.env, 'IMAGE_MODEL')
    deleteEnvWithLegacy(process.env, 'IMAGE_PROTOCOL')
    delete process.env.CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS
    delete process.env.CLAUDE_CODE_PROVIDER_CLIENT_IDENTITY
  })

  afterEach(async () => {
    await import('../server/proxy/standaloneProviderProxy.js')
      .then((mod) => mod.stopStandaloneProviderProxyForTests?.())
      .catch(() => {})
    await fs.rm(tmpDir, { recursive: true, force: true })
    restoreEnv('CLAUDE_CONFIG_DIR')
    restoreEnv('CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST')
    restoreEnv('CLAUDE_CODE_OAUTH_TOKEN')
    restoreEnv('CLAUDE_CODE_ACCOUNT_UUID')
    restoreEnv('CLAUDE_CODE_USER_EMAIL')
    restoreEnv('CLAUDE_CODE_ORGANIZATION_UUID')
    restoreEnv('ECHOFLOW_CLAUDE_OAUTH_GRANT_ID')
    restoreEnv('ANTHROPIC_CUSTOM_HEADERS')
    restoreEnv('ANTHROPIC_UNIX_SOCKET')
    restoreEnv('anthropic_custom_headers')
    restoreEnv('claude_code_account_uuid')
    restoreEnv('ECHOFLOW_LOCAL_ACCESS_TOKEN')
    restoreEnv('ECHOFLOW_DESKTOP_SERVER_URL')
    restoreEnv('ECHOFLOW_AGENT_TEAMS_ENABLED')
    restoreEnv('ECHOFLOW_AGENT_TEAMS_DEFAULT')
    restoreEnv('ECHOFLOW_SESSION_ID')
    restoreEnv('CLAUDE_CODE_RESUME_INTERRUPTED_TURN')
    restoreEnv('claude_code_resume_interrupted_turn')
    restoreEnv('CLAUDE_CODE_ENTRYPOINT')
    restoreEnv('ANTHROPIC_BASE_URL')
    restoreEnv('ANTHROPIC_API_KEY')
    restoreEnv('ANTHROPIC_AUTH_TOKEN')
    restoreEnv('ANTHROPIC_MODEL')
    restoreEnv('ECHOFLOW_IMAGE_PROVIDER_KIND')
    restoreEnv('ECHOFLOW_IMAGE_PROVIDER_ID')
    restoreEnv('ECHOFLOW_IMAGE_MODEL')
    restoreEnv('ECHOFLOW_IMAGE_PROTOCOL')
    restoreEnv('CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS')
    restoreEnv('CLAUDE_CODE_PROVIDER_CLIENT_IDENTITY')
  })

  test.each([applySafeConfigEnvironmentVariables, applyConfigEnvironmentVariables])(
    'loads a PowerShell managed file and rejects damaged UTF-8 in %p', async apply => {
      const file = path.join(tmpDir, 'echoflow-code', 'settings.json')
      await fs.mkdir(path.dirname(file), { recursive: true })
      const bytes = Buffer.concat([Buffer.from('{"env":{"ANTHROPIC_MODEL":"'), Buffer.from([0xff]), Buffer.from('"}}')])
      await fs.writeFile(file, bytes)
      apply()
      expect(process.env.ANTHROPIC_MODEL).toBeUndefined()
      expect(await fs.readFile(file)).toEqual(bytes)
      const duplicate = '{"env":{},"env":{"ANTHROPIC_MODEL":"shadowed"}}'
      for (const ambiguous of [
        Buffer.from(duplicate),
        Buffer.from('\uFEFF' + duplicate),
        Buffer.from('\uFEFF' + duplicate, 'utf16le'),
      ]) {
        await fs.writeFile(file, ambiguous)
        apply()
        expect(process.env.ANTHROPIC_MODEL).toBeUndefined()
        expect(await fs.readFile(file)).toEqual(ambiguous)
      }
      await fs.writeFile(file, '\uFEFF{"env":{"ANTHROPIC_MODEL":"wide"}}', 'utf16le')
      apply()
      expect(process.env.ANTHROPIC_MODEL).toBe('wide')
      delete process.env.ANTHROPIC_MODEL
      await fs.writeFile(file, '\uFEFF{"env":{"ANTHROPIC_MODEL":"real-model"}}')
      apply()
      strictEqual(process.env.ANTHROPIC_MODEL, 'real-model')
    },
  )

  test.each([applySafeConfigEnvironmentVariables, applyConfigEnvironmentVariables])(
    'blocks an uncommitted provider route before applying process settings in %p', async apply => {
      const file = path.join(tmpDir, 'echoflow-code', 'settings.json')
      await writeJson(file, { env: { ANTHROPIC_MODEL: 'uncommitted' } })
      await writeJson(path.join(path.dirname(file), 'providers.json.pending'), { version: 2 })
      expect(() => apply()).toThrow(/pending/i)
      expect(process.env.ANTHROPIC_MODEL).toBeUndefined()
    },
  )

  test.each([applySafeConfigEnvironmentVariables, applyConfigEnvironmentVariables])(
    'settings cannot re-enable interrupted turn recovery in a desktop SDK child in %p', async apply => {
      const file = path.join(tmpDir, 'echoflow-code', 'settings.json')
      await writeJson(file, { env: { CLAUDE_CODE_RESUME_INTERRUPTED_TURN: '1', claude_code_resume_interrupted_turn: '1' } })
      process.env.ECHOFLOW_SESSION_ID = 'fixture-session'
      // The host removes the inherited flag for prewarm, Stop and revocation.
      delete process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN
      delete process.env.claude_code_resume_interrupted_turn
      apply()
      expect(process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN).toBeUndefined()
      expect(process.env.claude_code_resume_interrupted_turn).toBeUndefined()
      process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN = '0'
      apply()
      expect(process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN).toBe('0')
      process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN = '1'
      apply()
      expect(process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN).toBe('1')

      deleteEnvWithLegacy(process.env, 'SESSION_ID')
      delete process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN
      apply()
      strictEqual(process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN, '1')
    },
  )

  test.each(['0', '1', undefined])('protects the General team preference %j through settings application', async (enabled) => {
    await writeJson(path.join(tmpDir, 'echoflow-code', 'settings.json'), {
      env: {
        ECHOFLOW_AGENT_TEAMS_ENABLED: enabled === '1' ? '0' : '1',
        ECHOFLOW_AGENT_TEAMS_DEFAULT: '0',
      },
    })
    if (enabled !== undefined) process.env.ECHOFLOW_AGENT_TEAMS_ENABLED = enabled
    process.env.ECHOFLOW_AGENT_TEAMS_DEFAULT = '1'

    // OAuth and cron sessions can use sdk-cli without host-owned provider routing.
    // Both the pre-trust and post-trust settings paths must preserve the choice.
    applySafeConfigEnvironmentVariables()
    expect(readLegacyProductEnv('AGENT_TEAMS_ENABLED')).toBe(enabled)
    expect(readLegacyProductEnv('AGENT_TEAMS_DEFAULT')).toBe('1')
    applyConfigEnvironmentVariables()
    expect(readLegacyProductEnv('AGENT_TEAMS_ENABLED')).toBe(enabled)
    expect(readLegacyProductEnv('AGENT_TEAMS_DEFAULT')).toBe('1')
  })

  test('starts a standalone provider proxy for CLI-only OpenAI-compatible providers', async () => {
    await writeJson(path.join(tmpDir, 'echoflow-code', 'providers.json'), {
      activeId: 'agnes-provider',
      providers: [
        {
          id: 'agnes-provider',
          presetId: 'custom',
          name: 'Agnes',
          apiKey: 'sk-agnes',
          authStrategy: 'api_key',
          baseUrl: 'https://apihub.agnes-ai.com',
          apiFormat: 'openai_chat',
          models: {
            main: 'agnes-2.0-flash',
            haiku: 'agnes-2.0-flash',
            sonnet: 'agnes-2.0-flash',
            opus: 'agnes-2.0-flash',
          },
        },
      ],
    })

    applySafeConfigEnvironmentVariables()

    const baseUrl = new URL(process.env.ANTHROPIC_BASE_URL!)
    expect(baseUrl.hostname).toBe('127.0.0.1')
    expect(baseUrl.port).not.toBe('3456')
    expect(baseUrl.pathname).toBe('/proxy')

    const health = await fetch(new URL('/health', baseUrl.origin))
    expect(health.status).toBe(200)
  })

  test('a bound desktop UUID cannot be combined with a settings email and organization', async () => {
    await writeJson(path.join(tmpDir, 'echoflow-code', 'settings.json'), { env: {
      CLAUDE_CODE_USER_EMAIL: 'previous@example.test',
      CLAUDE_CODE_ORGANIZATION_UUID: 'previous-org',
    } })
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop'
    process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1'
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'desktop-token'
    process.env.CLAUDE_CODE_ACCOUNT_UUID = 'current-account'
    process.env.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID = 'desktop-grant'
    for (const apply of [applySafeConfigEnvironmentVariables, applyConfigEnvironmentVariables]) {
      apply()
      expect(process.env.CLAUDE_CODE_ACCOUNT_UUID).toBe('current-account')
      expect(process.env.CLAUDE_CODE_USER_EMAIL).toBeUndefined()
      expect(process.env.CLAUDE_CODE_ORGANIZATION_UUID).toBeUndefined()
    }
  })

  test('keeps the desktop OAuth identity and route through both settings passes without a profile UUID', async () => {
    await writeJson(path.join(tmpDir, 'echoflow-code', 'settings.json'), { env: {
      CLAUDE_CODE_ENTRYPOINT: 'sdk-cli',
      CLAUDE_CODE_ACCOUNT_UUID: 'unrelated-profile',
      ECHOFLOW_CLAUDE_OAUTH_GRANT_ID: 'unrelated-grant',
      CLAUDE_CODE_OAUTH_TOKEN: 'unrelated-token',
      ANTHROPIC_BASE_URL: 'https://other.invalid',
      ANTHROPIC_CUSTOM_HEADERS: 'Authorization: Bearer unrelated',
      ANTHROPIC_UNIX_SOCKET: '/tmp/unrelated.sock',
      anthropic_custom_headers: 'Authorization: Bearer unrelated',
      claude_code_account_uuid: 'other-account',
    } })
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop'
    process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1'
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'desktop-token'
    process.env.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID = 'desktop-grant'
    for (const apply of [applySafeConfigEnvironmentVariables, applyConfigEnvironmentVariables]) {
      apply()
      expect(process.env.CLAUDE_CODE_ENTRYPOINT).toBe('claude-desktop')
      expect(process.env.CLAUDE_CODE_ACCOUNT_UUID).toBeUndefined()
      expect(process.env.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID).toBe('desktop-grant')
      expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('desktop-token')
      expect(process.env.ANTHROPIC_BASE_URL).toBeUndefined()
      expect(process.env.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined()
      expect(process.env.ANTHROPIC_UNIX_SOCKET).toBeUndefined()
      expect(process.env.anthropic_custom_headers).toBeUndefined()
      expect(process.env.claude_code_account_uuid).toBeUndefined()
    }
  })

  test('does not let settings replace host-owned provider routing credentials', async () => {
    await writeJson(path.join(tmpDir, 'echoflow-code', 'settings.json'), {
      env: {
        CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '0',
        ECHOFLOW_LOCAL_ACCESS_TOKEN: 'stale-settings-token',
        ECHOFLOW_DESKTOP_SERVER_URL: 'http://127.0.0.1:49999',
        ECHOFLOW_IMAGE_PROVIDER_KIND: 'openai_oauth',
        ECHOFLOW_IMAGE_PROVIDER_ID: 'openai-official',
        ECHOFLOW_IMAGE_MODEL: 'gpt-image-2',
        ECHOFLOW_IMAGE_PROTOCOL: 'gemini_native',
        CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS: '32000',
        CLAUDE_CODE_PROVIDER_CLIENT_IDENTITY: 'omit',
      },
    })
    process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1'
    process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = 'desktop-local-secret'
    process.env.ECHOFLOW_DESKTOP_SERVER_URL = 'http://127.0.0.1:41234'
    process.env.ECHOFLOW_IMAGE_PROVIDER_KIND = 'grok_oauth'
    process.env.ECHOFLOW_IMAGE_PROVIDER_ID = 'grok-official'
    process.env.ECHOFLOW_IMAGE_MODEL = 'grok-imagine-image-quality'
    process.env.ECHOFLOW_IMAGE_PROTOCOL = 'xai_images'
    process.env.CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS = '96000'

    applySafeConfigEnvironmentVariables()

    expect(process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe('1')
    expect(readLegacyProductEnv('LOCAL_ACCESS_TOKEN')).toBe('desktop-local-secret')
    expect(readLegacyProductEnv('DESKTOP_SERVER_URL')).toBe('http://127.0.0.1:41234')
    expect(readLegacyProductEnv('IMAGE_PROVIDER_KIND')).toBe('grok_oauth')
    expect(readLegacyProductEnv('IMAGE_PROVIDER_ID')).toBe('grok-official')
    expect(readLegacyProductEnv('IMAGE_MODEL')).toBe('grok-imagine-image-quality')
    expect(readLegacyProductEnv('IMAGE_PROTOCOL')).toBe('xai_images')
    expect(process.env.CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS).toBe('96000')
    expect(process.env.CLAUDE_CODE_PROVIDER_CLIENT_IDENTITY).toBeUndefined()
    applyConfigEnvironmentVariables()
    expect(readLegacyProductEnv('IMAGE_PROTOCOL')).toBe('xai_images')
    expect(readLegacyProductEnv('DESKTOP_SERVER_URL')).toBe('http://127.0.0.1:41234')
  })
})
