import { expect, test } from 'bun:test'
import { projectRemoteProvider } from '../server/remoteBrowserPolicy.js'
import { SavedProviderSchema } from '../server/types/provider.js'
import { isAccountCatalog, readPairedProviderAccess } from './pairedProviderCatalog.js'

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
