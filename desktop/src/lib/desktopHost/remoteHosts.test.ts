import { expect, it, vi } from 'vitest'
import { ELECTRON_IPC_CHANNELS } from '../../../electron/ipc/channels'
import { isElectronIpcChannelAllowedForPetWindow } from '../../../electron/ipc/capabilities'
import { browserHost } from './browserHost'
import { createElectronHost } from './electronHost'
import { isRemoteHostRequest, readRemotePairLink } from './remoteHosts'

it('rejects legacy tokens, credentials, external redirects and invalid pairing addresses', () => {
  const secret = 'x'.repeat(43)
  const link = 'https://fixture.test/remote#pair=' + secret
  expect(readRemotePairLink(link)).toEqual({ baseUrl: 'https://fixture.test', secret })
  for (const invalid of [link.replace('https', 'http'), link.replace('/remote', '/other'), link.replace('fixture', 'user@fixture'),
    link.replace('#', '?'), link + '&token=local', 'http://localhost:3456?token=x', 'https://a.test/?url=' + link]) {
    expect(readRemotePairLink(invalid)).toBeUndefined()
  }
})

it('allows exactly one known platform through the reconnect IPC boundary', async () => {
  const invoke = vi.fn()
  const { remoteHosts } = createElectronHost({ invoke, subscribe: vi.fn() })
  const request = { action: 'reconnectIm', id: 'host', generation: 1, platform: 'wechat' } as const
  await remoteHosts!.request(request)
  expect(invoke).toHaveBeenCalledWith(ELECTRON_IPC_CHANNELS.remoteHost, request)
  for (const change of [{ platform: 'unknown' }, { platform: ['wechat'] }, { platform: undefined }, { platforms: ['slack'] },
    { token: 'private' }, { config: {} }, { generation: -1 }, { action: 'restartIm' }]) {
    await expect(remoteHosts!.request({ ...request, ...change } as never)).rejects.toThrow('Invalid Electron IPC payload')
  }
  expect(invoke).toHaveBeenCalledOnce()
})

it('only accepts a nonempty set of known IM platforms without configuration fields', () => {
  const request = { action: 'selectIm', id: 'host', generation: 1, platforms: ['wechat'] }
  expect(isRemoteHostRequest(request)).toBe(true)
  for (const change of [{ platforms: [] }, { platforms: ['wechat', 'wechat'] }, { platforms: ['unknown'] },
    { token: 'secret' }, { authDir: 'path' }, { userId: 'id' }, { action: 'restartIm' }]) {
    expect(isRemoteHostRequest({ ...request, ...change })).toBe(false)
  }
})

it('keeps MCP configuration and receipts out of renderer requests', () => {
  const request = { action: 'syncMcp', generation: 1, id: 'host', candidate: 'known', operation: 'preflight' }
  for (const operation of ['preflight', 'apply', 'replace', 'rollback']) {
    expect(isRemoteHostRequest({ ...request, operation })).toBe(true)
  }
  for (const change of [{ operation: 'run' }, { scope: 'project' }, { receipt: 'custom' }, { config: {} }]) {
    expect(isRemoteHostRequest({ ...request, ...change })).toBe(false)
  }
})

it('binds cancellation to one batch and its host generation', () => {
  const request = { action: 'cancelSync', generation: 1, id: 'host', candidate: 'first' }
  expect(isRemoteHostRequest(request)).toBe(true)
  for (const change of [{ candidate: '' }, { candidate: undefined }, { selection: ['first'] }, { generation: -1 }]) {
    expect(isRemoteHostRequest({ ...request, ...change })).toBe(false)
  }
})

it('limits skill IPC to a candidate and a known operation', () => {
  const request = { action: 'syncSkill', generation: 1, id: 'host', candidate: 'known', operation: 'upload' }
  for (const operation of ['upload', 'replace', 'rollback', 'cancel']) {
    expect(isRemoteHostRequest({ ...request, operation })).toBe(true)
  }
  for (const change of [{ operation: 'copy' }, { candidate: '../name' }, { version: 'custom' }, { data: 'content' }]) {
    expect(isRemoteHostRequest({ ...request, ...change })).toBe(false)
  }
})

it('limits manual login IPC to a known provider, attempt and bounded callback', async () => {
  const invoke = vi.fn()
  const { remoteHosts } = createElectronHost({ invoke, subscribe: vi.fn() })
  const target = { generation: 7, id: 'host', provider: 'grok', attempt: 'fixture' } as const
  await remoteHosts!.request({ ...target, action: 'manualLogin' })
  await remoteHosts!.request({ ...target, action: 'waitLogin' })
  await remoteHosts!.request({ ...target, action: 'submitLogin', callback: 'code#state' })
  expect(invoke).toHaveBeenCalledTimes(3)
  for (const callback of ['', 'x'.repeat(16385), null]) {
    expect(isRemoteHostRequest({ ...target, action: 'submitLogin', callback })).toBe(false)
  }
  expect(isRemoteHostRequest({ ...target, action: 'manualLogin', authorizeUrl: 'https://fixture.test' })).toBe(false)
  expect(isRemoteHostRequest({ ...target, action: 'waitLogin', attempt: '' })).toBe(false)
})

it('exports only validated desktop actions and denies arbitrary URLs, flags or tokens', async () => {
  const invoke = vi.fn()
  const { remoteHosts } = createElectronHost({ invoke, subscribe: vi.fn() })
  const target = { generation: 1, id: 'host' }
  expect(browserHost.remoteHosts).toBeUndefined()
  expect(isElectronIpcChannelAllowedForPetWindow(ELECTRON_IPC_CHANNELS.remoteHost)).toBe(false)
  await remoteHosts!.request({ action: 'switch', ...target })
  expect(invoke).toHaveBeenCalledWith(ELECTRON_IPC_CHANNELS.remoteHost, { action: 'switch', ...target })
  for (const bad of [
    { action: 'switch', id: 'a' }, { action: 'login', ...target, provider: 'other' },
    { action: 'status', localRuntimeControl: true }, { action: 'restartIm', ...target, args: ['other'] },
    { action: 'bounds', ...target, bounds: { x: 0, y: 0, width: Infinity, height: 200 } },
    { action: 'apply', ...target, selection: ['a', 'a'] }, { action: 'switch', ...target, token: 'local' },
  ]) {
    expect(isRemoteHostRequest(bad)).toBe(false)
    await expect(remoteHosts!.request(bad as never)).rejects.toThrow('Invalid Electron IPC payload')
  }
  expect(invoke).toHaveBeenCalledOnce()
})
