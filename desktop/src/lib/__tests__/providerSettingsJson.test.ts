import { describe, expect, it } from 'vitest'
import { legacyEnvName } from '../../../../src/shared/brandCompatibility'

import {
  API_KEY_JSON_PLACEHOLDER,
  maskSettingsJsonSecrets,
  providerSettingsChanges,
  providerSettingsEnvChanges,
  restoreSettingsJsonSecrets,
  stripProviderSettingsJsonEnv,
} from '../providerSettingsJson'

describe('provider settings JSON helpers', () => {
  it('only removes omitted shared environment keys for an explicit full preview', () => {
    const original = { env: { KEEP: 'keep', REMOVE: 'old', PRESET: 'preset', ANTHROPIC_API_KEY: 'fixture' } }
    const edited = { env: { KEEP: 'keep' } }
    expect(providerSettingsChanges(original, edited, ['PRESET'])).toEqual([])
    expect(providerSettingsChanges(original, edited, ['PRESET'], true)).toEqual([
      { env: true, key: 'REMOVE', previous: 'old', remove: true },
    ])
  })

  it('leaves a future environment value alone when a JSON preview round-trips it', () => {
    const original = { env: { EXTRA: { values: ['newer', 'format'] }, CUSTOM: 'before' } }
    const edited = JSON.parse(JSON.stringify(original))
    edited.env.CUSTOM = 'after'
    expect(providerSettingsChanges(original, edited, [], true)).toEqual([
      { env: true, key: 'CUSTOM', previous: 'before', value: 'after' },
    ])
  })

  it('omits absent and generated fields from fragment changes and retains an explicit null', () => {
    const changed = providerSettingsChanges({ a: true, b: false }, {
      a: undefined, b: null, env: {
        CUSTOM_ENV: 'saved', ECHOFLOW_IMAGE_API_KEY: 'fixture', AGENTMATES_IMAGE_PROVIDER_ID: 'other',
        CLAUDE_CODE_ATTRIBUTION_HEADER: '1', DEEPSEEK_OAUTH_FILE: 'other-path',
      },
    }, [])
    expect(changed).toEqual([
      { key: 'b', previous: false, value: null },
      { key: 'CUSTOM_ENV', value: 'saved', env: true },
    ])
  })

  it('keeps previous shared values for explicit edits and ignores omitted fields and preview defaults', () => {
    const original = { untouched: true, theme: 'dark', env: { OMITTED: 'keep', CUSTOM: 'before' } }
    const edited = {
      theme: 'light', model: 'preview', modelContext: {}, requestCompatibility: {}, schemaVersion: 1,
      skipWebFetchPreflight: true,
      env: { CUSTOM: '', PRESET_ONLY: 'preset', CLAUDE_CODE_PROVIDER_CLIENT_IDENTITY: 'derived' },
    }
    expect(providerSettingsChanges(original, edited, ['preset_only'])).toEqual([
      { key: 'theme', previous: 'dark', value: 'light' },
      { env: true, key: 'CUSTOM', previous: 'before', value: '' },
    ])
  })

  it('excludes derived account and image fields across brand prefixes while keeping custom settings', () => {
    const env = {
      CUSTOM_ENV: 'keep', CLAUDE_CODE_ATTRIBUTION_HEADER: '1', CLAUDE_CODE_MODEL_MAX_OUTPUT_TOKENS: '{}',
      GROK_OAUTH_FILE: 'fixture-grok', DEEPSEEK_OAUTH_FILE: 'fixture-deepseek', OPENAI_CODEX_OAUTH_FILE: 'fixture-openai',
      ECHOFLOW_IMAGE_API_KEY: 'fixture-image', AGENTMATES_IMAGE_PROVIDER_ID: 'old-id',
      AGENTMATES_IMAGE_PROTOCOL: 'old-protocol', ECHOFLOW_IMAGE_PROVIDER_KIND: 'other',
      ECHOFLOW_GROK_MODEL_CATALOG: 'other-catalog',
      [legacyEnvName('IMAGE_MODEL')]: 'old-model',
      [legacyEnvName('IMAGE_BASE_URL').toLowerCase()]: 'old-url',
      [legacyEnvName('DEEPSEEK_OAUTH_PROVIDER')]: '1',
      AGENTMATES_GROK_OAUTH_PROVIDER: '1', ECHOFLOW_OPENAI_OAUTH_PROVIDER: '1', PRESET_ONLY: 'old',
    }
    expect(stripProviderSettingsJsonEnv(env, ['preset_only'])).toEqual({ CUSTOM_ENV: 'keep' })
  })

  it('counts only visible shared edits and distinguishes an empty value from a removed key', () => {
    const original = { KEEP: 'same', REMOVE: 'old' }
    const managed = {
      [legacyEnvName('IMAGE_API_KEY')]: 'fixture', CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS: '16000',
      CLAUDE_CODE_MODEL_CONTEXT_WINDOWS: '{}', ECHOFLOW_SEND_DISABLED_THINKING: '1', PRESET: 'new',
    }
    expect(providerSettingsEnvChanges(original, { ...original, ...managed }, ['PRESET'], true)).toBeUndefined()
    expect(providerSettingsEnvChanges(original, { KEEP: 'same' }, [], false)).toBeUndefined()
    expect(providerSettingsEnvChanges(original, { KEEP: 'same' }, [], true)).toEqual({ updates: {}, removed: ['REMOVE'] })
    expect(providerSettingsEnvChanges(original, { REMOVE: '', EXTRA: 'added' }, [], false)).toEqual({
      updates: { REMOVE: '', EXTRA: 'added' }, removed: [],
    })
  })

  it('masks both Anthropic API key env vars even when the values differ', () => {
    const raw = JSON.stringify({
      env: {
        ANTHROPIC_API_KEY: 'stale-api-key',
        ANTHROPIC_AUTH_TOKEN: 'current-auth-token',
        OTHER_VALUE: 'visible',
      },
    })

    const masked = JSON.parse(maskSettingsJsonSecrets(raw)) as { env: Record<string, string> }

    expect(masked.env.ANTHROPIC_API_KEY).toBe(API_KEY_JSON_PLACEHOLDER)
    expect(masked.env.ANTHROPIC_AUTH_TOKEN).toBe(API_KEY_JSON_PLACEHOLDER)
    expect(masked.env.OTHER_VALUE).toBe('visible')
  })

  it('keeps cc-switch proxy-managed placeholders visible', () => {
    const raw = JSON.stringify({
      env: {
        ANTHROPIC_API_KEY: 'PROXY_MANAGED',
        ANTHROPIC_AUTH_TOKEN: 'proxy-managed',
        OTHER_VALUE: 'visible',
      },
    })

    const masked = JSON.parse(maskSettingsJsonSecrets(raw)) as { env: Record<string, string> }

    expect(masked.env.ANTHROPIC_API_KEY).toBe('PROXY_MANAGED')
    expect(masked.env.ANTHROPIC_AUTH_TOKEN).toBe('proxy-managed')
    expect(masked.env.OTHER_VALUE).toBe('visible')
  })

  it('restores masked Anthropic API key env vars from their previous field values', () => {
    const previousRaw = JSON.stringify({
      env: {
        ANTHROPIC_API_KEY: 'previous-api-key',
        ANTHROPIC_AUTH_TOKEN: 'previous-auth-token',
      },
    })
    const edited = {
      env: {
        ANTHROPIC_API_KEY: API_KEY_JSON_PLACEHOLDER,
        ANTHROPIC_AUTH_TOKEN: API_KEY_JSON_PLACEHOLDER,
      },
    }

    const restored = restoreSettingsJsonSecrets(edited, previousRaw, 'fallback-key')

    expect(restored.env.ANTHROPIC_API_KEY).toBe('previous-api-key')
    expect(restored.env.ANTHROPIC_AUTH_TOKEN).toBe('previous-auth-token')
  })

  it('strips provider-managed env vars from existing settings before preview merge', () => {
    const cleaned = stripProviderSettingsJsonEnv(
      {
        ANTHROPIC_API_KEY: 'old-api-key',
        ANTHROPIC_AUTH_TOKEN: 'old-auth-token',
        ANTHROPIC_BASE_URL: 'https://old.example.com',
        ANTHROPIC_MODEL: 'old-model',
        ANTHROPIC_DEFAULT_FABLE_MODEL: 'old-fable',
        ANTHROPIC_DEFAULT_FABLE_MODEL_NAME: 'Old Fable',
        CLAUDE_CODE_MODEL_CONTEXT_WINDOWS: '{"old":100000}',
        CLAUDE_CODE_PROVIDER_CLIENT_IDENTITY: 'omit',
        CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
        ECHOFLOW_OPENAI_OAUTH_PROVIDER: '1',
        OPENAI_CODEX_OAUTH_FILE: '/tmp/openai-oauth.json',
        ECHOFLOW_SEND_DISABLED_THINKING: '1',
        USER_DEFINED: 'keep-me',
      },
      [],
    )

    expect(cleaned).toEqual({ USER_DEFINED: 'keep-me' })
  })
})
