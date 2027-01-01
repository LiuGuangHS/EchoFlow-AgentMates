import { afterEach, describe, expect, it, vi } from 'vitest'

import { en } from '../i18n/locales/en'
import { browserHost } from './desktopHost/browserHost'
import * as phone from './phoneWorkspace'
import * as publicAccess from './publicAccessRuntime'
import {
  PROVIDER_MODELS_ERROR_KEYS,
  groupProviderModels,
  findSiHubProvider,
  localSiHubGrantId,
  needsSiHubLogin,
  supportsSiHubSignIn,
  canUsePhoneDraftProvider,
  hasPhoneProviderKey,
  providerModelsErrorKey,
} from './providerModels'
import type { ProviderModelsErrorCode } from '../types/provider'

describe('EchoFlow SiHub binding', () => {
  const account = { loggedIn: true, subject: 'alice', bindingId: 'one', expiresAt: 900 } as const
  const source = { kind: 'echoflowsihub-app-oauth' as const, subject: account.subject, bindingId: account.bindingId, models: [] }
  const saved = {
    id: 'saved', name: 'Account', presetId: 'echoflowsihub', apiKey: '', credentialSource: source,
    baseUrl: 'https://fixture.invalid', apiFormat: 'anthropic' as const,
    models: { main: 'main', haiku: '', sonnet: '', opus: '' },
  }

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('requires a matching grant even if the subject, binding and active provider id survive a login', () => {
    const current = { ...account, grantId: 'current' }
    const active = { ...saved, id: 'active', credentialSource: { ...source, grantId: 'stale' } }
    const updated = { ...saved, credentialSource: { ...source, grantId: 'current' } }
    expect(needsSiHubLogin(active.credentialSource, current)).toBe(true)
    expect(needsSiHubLogin(source, current)).toBe(true)
    expect(needsSiHubLogin(updated.credentialSource, account)).toBe(true)
    expect(needsSiHubLogin(updated.credentialSource, current)).toBe(false)
    expect(findSiHubProvider([active, saved, updated], current, active.id)).toBe(updated)
    expect(findSiHubProvider([active, saved], current, active.id)).toBeUndefined()
  })

  it('keeps local OAuth operations out of paired and public contexts even on loopback', () => {
    const workspace = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue({} as phone.PhoneWorkspace)
    expect(supportsSiHubSignIn()).toBe(false)
    workspace.mockReturnValue(null)
    vi.spyOn(publicAccess, 'isPublicAccessRuntime').mockReturnValue(true)
    expect(supportsSiHubSignIn()).toBe(false)
  })

  it('guards a saved local selection independently of the host login feature', () => {
    vi.stubGlobal('desktopHost', { ...browserHost, kind: 'electron', isDesktop: true })
    expect(supportsSiHubSignIn()).toBe(false)
    const local = { ...saved, credentialSource: { ...source, grantId: 'current' } }
    expect(localSiHubGrantId([local], local.id)).toBe('current')
    expect(localSiHubGrantId([{ ...local, hasModelCatalog: true }], local.id)).toBeUndefined()
  })

  it('accepts only the current subject and binding without classifying an ordinary provider as signed out', () => {
    expect(needsSiHubLogin(source, undefined)).toBe(true)
    expect(needsSiHubLogin(source, { loggedIn: false })).toBe(true)
    expect(needsSiHubLogin(source, { ...account, bindingId: undefined })).toBe(true)
    expect(needsSiHubLogin(source, { ...account, subject: 'bob' })).toBe(true)
    expect(needsSiHubLogin(source, { ...account, bindingId: 'two' })).toBe(true)
    expect(needsSiHubLogin(source, account)).toBe(false)
    expect(needsSiHubLogin(undefined, null)).toBe(false)
  })

  it('uses the active matching channel when old versions saved more than one', () => {
    const active = { ...saved, id: 'active' }
    const old = { ...saved, id: 'old', credentialSource: { ...source, bindingId: 'old' } }
    expect(findSiHubProvider([old, saved, active], account, active.id)).toBe(active)
    expect(findSiHubProvider([old, saved, active], account, old.id)).toBe(saved)
    expect(findSiHubProvider([old], account, old.id)).toBeUndefined()
  })
})

describe('phone draft provider availability', () => {
  it('requires a local key and never treats an account catalog as a local credential', () => {
    const provider = {
      id: 'account', name: 'Account', presetId: 'custom', apiKey: '', hasApiKey: true, hasModelCatalog: true,
      baseUrl: 'https://fixture.invalid', apiFormat: 'anthropic' as const,
      models: { main: 'main', haiku: '', sonnet: '', opus: '' },
    }
    expect(hasPhoneProviderKey(provider)).toBe(false)
    expect(canUsePhoneDraftProvider(provider.id, [provider], true)).toBe(false)
    expect(canUsePhoneDraftProvider(provider.id, [provider], false)).toBe(true)
    expect(hasPhoneProviderKey({ ...provider, hasModelCatalog: false })).toBe(true)
  })
})

describe('groupProviderModels', () => {
  it('sorts groups alphabetically and keeps the provider order inside a group', () => {
    const groups = groupProviderModels(
      [
        { id: 'zeta-1', ownedBy: 'openai' },
        { id: 'alpha-1', ownedBy: 'anthropic' },
        { id: 'zeta-2', ownedBy: 'openai' },
      ],
      'Other',
    )

    expect(groups.map((group) => group.group)).toEqual(['anthropic', 'openai'])
    expect(groups[1]!.models.map((model) => model.id)).toEqual(['zeta-1', 'zeta-2'])
  })

  it('falls back to the caller supplied group when ownedBy is absent or blank', () => {
    const groups = groupProviderModels(
      [
        { id: 'no-owner' },
        { id: 'blank-owner', ownedBy: '   ' },
        { id: 'owned', ownedBy: 'xai' },
      ],
      '其他',
    )

    expect(groups.map((group) => group.group)).toEqual(['xai', '其他'])
    expect(groups.find((group) => group.group === '其他')?.models.map((m) => m.id))
      .toEqual(['no-owner', 'blank-owner'])
  })

  it('drops repeated ids so the picker cannot render duplicate React keys', () => {
    const groups = groupProviderModels(
      [
        { id: 'gpt-5', ownedBy: 'openai' },
        { id: 'gpt-5', ownedBy: 'openai' },
        { id: ' ', ownedBy: 'openai' },
      ],
      'Other',
    )

    expect(groups).toHaveLength(1)
    expect(groups[0]!.models.map((model) => model.id)).toEqual(['gpt-5'])
  })

  it('groups case variants of the same owner next to each other', () => {
    const groups = groupProviderModels(
      [
        { id: 'b', ownedBy: 'openai' },
        { id: 'a', ownedBy: 'Anthropic' },
        { id: 'c', ownedBy: 'OpenAI' },
      ],
      'Other',
    )

    // `OpenAI` and `openai` stay adjacent instead of landing on opposite ends
    // of a case-sensitive sort.
    expect(groups.map((group) => group.group)).toEqual(['Anthropic', 'openai', 'OpenAI'])
  })

  it('returns nothing for an empty list', () => {
    expect(groupProviderModels([], 'Other')).toEqual([])
  })
})

describe('providerModelsErrorKey', () => {
  const codes: ProviderModelsErrorCode[] = [
    'missing-config',
    'auth-failed',
    'endpoint-not-found',
    'timeout',
    'not-supported',
    'network',
    'unknown',
  ]

  it.each(codes)('maps %s onto a translated message', (code) => {
    const key = providerModelsErrorKey(code)
    expect(en[key]).toBeTruthy()
    expect(en[key]).not.toBe(key)
  })

  it('gives every code a distinct message so the cause stays readable', () => {
    const messages = codes.map((code) => en[providerModelsErrorKey(code)])
    expect(new Set(messages).size).toBe(codes.length)
  })

  // A code the server adds later must not render a raw key to the user.
  it('falls back to the generic message for an unknown code', () => {
    const key = providerModelsErrorKey('rate-limited' as ProviderModelsErrorCode)
    expect(key).toBe(PROVIDER_MODELS_ERROR_KEYS.unknown)
  })
})
