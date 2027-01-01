import { afterEach, describe, expect, it, vi } from 'vitest'
import * as client from './client'
import { echoflowApi } from './echoflow'

const { api } = client

afterEach(() => vi.restoreAllMocks())

describe('SiHub OAuth requests', () => {
  const path = '/api/echoflowsihub-app-oauth'
  const identity = { subject: 'user', bindingId: 'channel' }
  const grant = { ...identity, grantId: '6cfa3956-0806-464e-b8c6-1bf4d41ec8cb' }

  it('binds catalog reads, explicit selections, sync and logout to the displayed authorization', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({ loggedIn: true, ...grant, expiresAt: 100 })
    const post = vi.spyOn(api, 'post').mockResolvedValue({ models: [] })
    const remove = vi.spyOn(api, 'delete').mockResolvedValue({ revoked: true })
    const status = await echoflowApi.echoflowsihubStatus()
    expect(get).toHaveBeenCalledExactlyOnceWith(path)
    if (!status.loggedIn || !status.bindingId) throw new Error('Expected a bound account')
    const source = { kind: 'oauth' as const, ...status, bindingId: status.bindingId }
    await echoflowApi.channel(source)
    await echoflowApi.channel(source, { model: 'chosen', group: 'ignored' })
    await echoflowApi.echoflowsihubSync(status.subject, status.bindingId, status.grantId)
    await echoflowApi.echoflowsihubLogout(source)
    expect(post.mock.calls).toStrictEqual([
      [path + '/models', grant],
      [path + '/models', { ...grant, model: 'chosen' }],
      [path + '/models', { ...grant, sync: true }],
    ])
    expect(remove).toHaveBeenCalledExactlyOnceWith(path, grant)
  })

  it('keeps explicit legacy expectations distinct from calls to a strict older host', async () => {
    const post = vi.spyOn(api, 'post').mockResolvedValue({ models: [] })
    const remove = vi.spyOn(api, 'delete').mockResolvedValue({ revoked: true })
    await echoflowApi.channel({ kind: 'oauth', ...identity })
    await echoflowApi.echoflowsihubSync(identity.subject, identity.bindingId)
    await echoflowApi.echoflowsihubLogout()
    const legacy = { ...identity, grantId: null }
    await echoflowApi.channel({ kind: 'oauth', ...legacy })
    await echoflowApi.echoflowsihubSync(identity.subject, identity.bindingId, null)
    await echoflowApi.echoflowsihubLogout(legacy)
    expect(post.mock.calls).toStrictEqual([
      [path + '/models', identity],
      [path + '/models', { ...identity, sync: true }],
      [path + '/models', legacy],
      [path + '/models', { ...legacy, sync: true }],
    ])
    expect(remove.mock.calls).toStrictEqual([[path], [path, legacy]])
  })

  it('propagates grant_changed without retrying with an unbound payload', async () => {
    const conflict = { status: 409, body: { error: 'grant_changed' } }
    const post = vi.spyOn(api, 'post').mockRejectedValue(conflict)
    const remove = vi.spyOn(api, 'delete').mockRejectedValue(conflict)
    await expect(echoflowApi.echoflowsihubSync(grant.subject, grant.bindingId, grant.grantId)).rejects.toBe(conflict)
    await expect(echoflowApi.echoflowsihubLogout(grant)).rejects.toBe(conflict)
    expect(post).toHaveBeenCalledExactlyOnceWith(path + '/models', { ...grant, sync: true })
    expect(remove).toHaveBeenCalledExactlyOnceWith(path, grant)
  })

  it('preserves the original provider target on a versioned OAuth selection', async () => {
    const post = vi.spyOn(api, 'post').mockResolvedValue({ models: [] })
    const target = { providerId: 'channel', expectedRevision: 'a'.repeat(64), model: 'chosen' }
    await echoflowApi.channel({ kind: 'oauth', ...grant }, { ...target, group: 'ignored' })
    expect(post).toHaveBeenCalledExactlyOnceWith(path + '/models', { ...grant, ...target })
  })

  it('never forwards an authorization from the previous connection to a remote host', async () => {
    vi.spyOn(client, 'getBaseUrl').mockReturnValue('https://remote.invalid')
    const post = vi.spyOn(api, 'post').mockResolvedValue({ models: [] })
    const remove = vi.spyOn(api, 'delete').mockResolvedValue({ revoked: true })
    await expect(echoflowApi.channel({ kind: 'oauth', ...grant })).rejects.toMatchObject({ status: 403 })
    await expect(echoflowApi.echoflowsihubSync(grant.subject, grant.bindingId, grant.grantId)).rejects.toMatchObject({ status: 403 })
    await expect(echoflowApi.echoflowsihubLogout(grant)).rejects.toMatchObject({ status: 403 })
    expect(post).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })
})

describe('EchoFlow main account requests', () => {
  it('keeps server-formatted usage and the preparation reason while accepting an older usage response', async () => {
    const counts = { usage: { app: 7 }, tokenUsage: { token: 7 } }
    const get = vi.spyOn(api, 'get')
      .mockResolvedValueOnce({ ...counts, tokenUsageText: { token: '7 credits' } })
      .mockResolvedValueOnce(counts)
      .mockResolvedValueOnce({ status: {
        signedIn: true, ready: false, enabled: true, canPrepare: true, reason: 'token_unavailable',
        freeModels: [], chatFreeModels: [],
      } })
    expect((await echoflowApi.tokenUsage()).tokenUsageText?.token).toBe('7 credits')
    expect(await echoflowApi.tokenUsage()).toEqual(counts)
    const { status } = await echoflowApi.freeTier()
    expect(status.canPrepare).toBe(true)
    expect(status.reason).toBe('token_unavailable')
    expect(get.mock.calls).toEqual([
      ['/api/echoflow/token-usage'], ['/api/echoflow/token-usage'], ['/api/echoflow/free-tier'],
    ])
  })

  it('checks the owner on both cached and forced allowance reads', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({})
    await echoflowApi.freeTier(false, 'account/id')
    await echoflowApi.freeTier(true, 'account/id')
    expect(get.mock.calls).toEqual([
      ['/api/echoflow/free-tier?userId=account%2Fid'],
      ['/api/echoflow/free-tier?refresh=1&userId=account%2Fid'],
    ])
  })

  it('pins refresh and disconnection to the displayed user and preserves legacy calls', async () => {
    const put = vi.spyOn(api, 'put').mockResolvedValue({})
    const remove = vi.spyOn(api, 'delete').mockResolvedValue({})
    await echoflowApi.refreshAccount('main', '123')
    await echoflowApi.disconnectAccount('dedicated', '456')
    await echoflowApi.refreshAccount('main')
    await echoflowApi.disconnectAccount('dedicated')
    const path = '/api/echoflow/account'
    expect(put.mock.calls).toEqual([[path, { endpoint: 'main', userId: '123' }], [path, { endpoint: 'main' }]])
    expect(remove.mock.calls).toEqual([[path, { endpoint: 'dedicated', userId: '456' }], [path, { endpoint: 'dedicated' }]])
  })

  it('pins advanced key operations to the account that owns the open editor', async () => {
    const userId = 'user@7'
    const get = vi.spyOn(api, 'get').mockResolvedValue({})
    const post = vi.spyOn(api, 'post').mockResolvedValue({})
    const put = vi.spyOn(api, 'put').mockResolvedValue({})
    await echoflowApi.createToken('main', 'example', userId)
    await echoflowApi.bindTokenKey('main', '7', 'fixture-key', userId)
    await echoflowApi.resetTokenKey('7', userId)
    await echoflowApi.listGroups('main', userId)
    await echoflowApi.tokenUsage(userId)
    const change = { userId, ids: ['7'], updateFields: ['group_ids'], fields: { groupIds: [1] } }
    await echoflowApi.updateTokens(change)
    expect(post.mock.calls).toEqual([
      ['/api/echoflow/create-token', { endpoint: 'main', name: 'example', userId }],
      ['/api/echoflow/bind-token-key', { endpoint: 'main', tokenId: '7', key: 'fixture-key', userId }],
      ['/api/echoflow/reset-token-key', { endpoint: 'main', tokenId: '7', userId }],
    ])
    expect(get.mock.calls).toEqual([
      ['/api/echoflow/groups?endpoint=main&userId=user%407'], ['/api/echoflow/token-usage?userId=user%407'],
    ])
    expect(put).toHaveBeenCalledExactlyOnceWith('/api/echoflow/update-tokens', { endpoint: 'main', ...change })
  })

  it('prepares the selected account token and pins free setup to that same user', async () => {
    const token = { id: 'token', name: 'app', keyPreview: 'masked', hasKey: true }
    const post = vi.spyOn(api, 'post').mockResolvedValueOnce({ token }).mockResolvedValue({ provider: {} })
    expect(await echoflowApi.prepareMainToken('user')).toEqual({ token })
    await echoflowApi.createFreeProvider({ userId: 'user', tokenId: token.id, model: 'selected' })
    await echoflowApi.createFreeProvider()
    expect(post.mock.calls).toEqual([
      ['/api/echoflow/prepare-main-token', { userId: 'user' }],
      ['/api/echoflow/free-provider', { userId: 'user', tokenId: 'token', model: 'selected' }],
      ['/api/echoflow/free-provider', {}],
    ])
  })
})
