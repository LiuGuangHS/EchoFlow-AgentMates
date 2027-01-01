import { expect, test } from 'bun:test'
import { projectRemoteProvider } from '../server/remoteBrowserPolicy.js'
import { SavedProviderSchema } from '../server/types/provider.js'
import { isAccountCatalog, isProtectedProvider, readPairedProviderAccess } from './pairedProviderCatalog.js'

const provider = {
  id: 'fixture', name: 'Fixture', presetId: 'custom', baseUrl: 'https://fixture.invalid', apiKey: '',
  models: { main: 'main', haiku: '', sonnet: '', opus: '' },
}

test('server projections select the account catalog only for SiHub and free models', async () => {
  for (const credentialSource of [
    { kind: 'echoflowsihub-app-oauth', subject: 'private-user', bindingId: 'private-binding', models: [{ id: 'extra', protocol: 'openai_responses' }] },
    { kind: 'echoflow-main-free', tokenId: 'private-id', tokenName: 'private-name', freeModels: ['main', 'extra'] },
    { kind: 'echoflow-token', endpoint: 'main', tokenId: 'private-id', tokenName: 'private-name' },
  ]) {
    const original = SavedProviderSchema.parse({ ...provider, credentialSource })
    const projected = projectRemoteProvider(original)
    const account = credentialSource.kind !== 'echoflow-token'
    expect(isAccountCatalog(original)).toBe(account)
    expect(JSON.stringify(projected)).not.toContain('private-')
    const calls: string[] = []
    const result = await readPairedProviderAccess({ id: original.id, ...projected }, async id => {
      calls.push('status/' + id)
      return { hasAuth: true, source: 'none' }
    }, async id => {
      calls.push('catalog/' + id)
      return { hasAuth: true, models: [{ id: 'extra', name: 'Extra' }] }
    })
    expect(calls).toEqual([account ? 'catalog/fixture' : 'status/fixture'])
    expect(result.auth).toBe('ready')
    expect(result.models?.[0]?.id).toBe(account ? 'extra' : undefined)
  }
})

test('unconfirmed catalog rows never become selectable even if a saved key is reported', async () => {
  for (const hasAuth of [null, undefined, false]) {
    const result = await readPairedProviderAccess(
      { id: 'saved', hasModelCatalog: true, hasApiKey: true },
      async () => { throw new Error('unexpected auth-status') },
      async () => ({ hasAuth, models: [{ id: 'extra', name: 'Extra' }] }),
    )
    expect(result).toEqual({ auth: hasAuth === false ? 'missing' : 'error' })
  }
})

test('paired providers expose billing origin independently from catalog support', () => {
  const secret = { tokenId: 'private-id', tokenName: 'private-name', accountId: 'private-user' }
  const cases = [
    ['main-key', { kind: 'echoflow-token', endpoint: 'main', ...secret }],
    ['dedicated-key', { kind: 'echoflow-token', endpoint: 'dedicated', ...secret, personal: true, accountId: undefined }],
    ['dedicated-legacy', { kind: 'echoflow-token', endpoint: 'dedicated', ...secret }],
    ['main-free', { kind: 'echoflow-main-free', ...secret, freeModels: ['main'] }],
    ['dedicated-oauth', { kind: 'echoflowsihub-app-oauth', subject: 'private-user', bindingId: 'private-binding',
      models: [{ id: 'main', protocol: 'anthropic_messages' }] }],
  ] as const
  for (const [route, credentialSource] of cases) {
    const original = SavedProviderSchema.parse({ ...provider, credentialSource })
    const projected = projectRemoteProvider(original)
    expect(projected.accountRoute).toBe(route)
    expect(isProtectedProvider(projected)).toBe(true)
    expect(isProtectedProvider(original)).toBe(true)
    expect(JSON.stringify(projected)).not.toContain('private-')
    expect(projected).not.toHaveProperty('credentialSource')
    expect(isAccountCatalog(projected)).toBe(route === 'main-free' || route === 'dedicated-oauth')
  }
  const custom = projectRemoteProvider(SavedProviderSchema.parse({ ...provider, presetId: 'echoflowai', apiKey: 'private-key' }))
  expect(custom).not.toHaveProperty('accountRoute')
  expect(isProtectedProvider(custom)).toBe(false)
  expect(isProtectedProvider({ hasModelCatalog: true })).toBe(true)
})
