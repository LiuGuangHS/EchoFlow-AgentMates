import { beforeEach, describe, expect, it, vi } from 'vitest'
import { browserHost } from '../lib/desktopHost/browserHost'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

describe('adapterStore IM pairing behavior', () => {
  const adaptersApi = {
    getConfig: vi.fn(),
    updateConfig: vi.fn(),
    startWechatLogin: vi.fn(),
    pollWechatLogin: vi.fn(),
    startWhatsAppLogin: vi.fn(),
    pollWhatsAppLogin: vi.fn(),
    unbindWechat: vi.fn(),
    unbindDingtalk: vi.fn(),
    unbindWhatsApp: vi.fn(),
    beginDingtalkRegistration: vi.fn(),
    pollDingtalkRegistration: vi.fn(),
    beginFeishuRegistration: vi.fn(),
    pollFeishuRegistration: vi.fn(),
    cancelFeishuRegistration: vi.fn(),
    unbindFeishu: vi.fn(),
    startWecomLogin: vi.fn(),
    pollWecomLogin: vi.fn(),
    unbindWecom: vi.fn(),
    startQqLogin: vi.fn(),
    pollQqLogin: vi.fn(),
    unbindQq: vi.fn(),
    getSlackManifest: vi.fn(),
    unbindSlack: vi.fn(),
  }

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    adaptersApi.updateConfig.mockImplementation(async (patch) => patch)
    vi.doMock('../api/adapters', () => ({ adaptersApi }))
    vi.doMock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
    Reflect.deleteProperty(window, 'desktopHost')
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
    Reflect.deleteProperty(window, '__TAURI__')
  })

  it('restarts adapter sidecar through an injected desktop host after config changes', async () => {
    const restartSidecar = vi.fn().mockResolvedValue(undefined)
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      capabilities: {
        ...browserHost.capabilities,
      },
      adapters: {
        restartSidecar,
      },
    }

    const { useAdapterStore } = await import('./adapterStore')

    await useAdapterStore.getState().updateConfig({ telegram: { botToken: 'token' } })

    await vi.waitFor(() => {
      expect(restartSidecar).toHaveBeenCalledTimes(1)
    })
  })

  it('does not block config changes when desktop sidecar restart fails', async () => {
    const restartError = new Error('restart failed')
    const restartSidecar = vi.fn().mockRejectedValue(restartError)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      adapters: {
        restartSidecar,
      },
    }

    const { useAdapterStore } = await import('./adapterStore')

    await useAdapterStore.getState().updateConfig({ telegram: { botToken: 'token' } })

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith(
        '[adapterStore] restart_adapters_sidecar failed:',
        restartError,
      )
    })
    expect(adaptersApi.updateConfig).toHaveBeenCalledWith({ telegram: { botToken: 'token' } })
    expect(useAdapterStore.getState().restartWarning).toBe('restart failed')

    warn.mockRestore()
  })

  it('removes a WeChat paired user without clearing the bound account', async () => {
    const { useAdapterStore } = await import('./adapterStore')
    useAdapterStore.setState({
      config: {
        wechat: {
          accountId: 'wx-account',
          botToken: '****oken',
          userId: 'wx-login-user',
          pairedUsers: [
            { userId: 'wx-user-1', displayName: 'User 1', pairedAt: 1 },
            { userId: 'wx-user-2', displayName: 'User 2', pairedAt: 2 },
          ],
        },
      },
    })

    await useAdapterStore.getState().removePairedUser('wechat', 'wx-user-1')

    expect(adaptersApi.unbindWechat).not.toHaveBeenCalled()
    expect(adaptersApi.updateConfig).toHaveBeenCalledWith({
      wechat: {
        pairedUsers: [{ userId: 'wx-user-2', displayName: 'User 2', pairedAt: 2 }],
      },
    })
  })

  it('unbinds the WeChat account only through the explicit account action', async () => {
    const nextConfig = { wechat: { pairedUsers: [] } }
    adaptersApi.unbindWechat.mockResolvedValue(nextConfig)

    const { useAdapterStore } = await import('./adapterStore')

    await useAdapterStore.getState().unbindWechatAccount()

    expect(adaptersApi.unbindWechat).toHaveBeenCalledTimes(1)
    expect(useAdapterStore.getState().config).toBe(nextConfig)
  })

  it('unbinds the DingTalk bot through the explicit bot action', async () => {
    const nextConfig = { dingtalk: { pairedUsers: [], allowedUsers: [] } }
    adaptersApi.unbindDingtalk.mockResolvedValue(nextConfig)

    const { useAdapterStore } = await import('./adapterStore')

    await useAdapterStore.getState().unbindDingtalkBot()

    expect(adaptersApi.updateConfig).not.toHaveBeenCalled()
    expect(adaptersApi.unbindDingtalk).toHaveBeenCalledTimes(1)
    expect(useAdapterStore.getState().config).toBe(nextConfig)
  })

  it('unbinds the WhatsApp account only through the explicit account action', async () => {
    const nextConfig = { whatsapp: { pairedUsers: [], allowedUsers: [] } }
    adaptersApi.unbindWhatsApp.mockResolvedValue(nextConfig)

    const { useAdapterStore } = await import('./adapterStore')

    await useAdapterStore.getState().unbindWhatsAppAccount()

    expect(adaptersApi.unbindWhatsApp).toHaveBeenCalledTimes(1)
    expect(useAdapterStore.getState().config).toBe(nextConfig)
  })

  it('discards a stale config fetch that resolves after a newer request', async () => {
    const first = deferred<{ telegram: { botToken: string } }>()
    const second = deferred<{ feishu: { appId: string } }>()
    adaptersApi.getConfig
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const { useAdapterStore } = await import('./adapterStore')

    const firstFetch = useAdapterStore.getState().fetchConfig()
    const secondFetch = useAdapterStore.getState().fetchConfig()
    second.resolve({ feishu: { appId: 'newer' } })
    await secondFetch
    first.resolve({ telegram: { botToken: 'older' } })
    await firstFetch

    expect(useAdapterStore.getState().config).toEqual({ feishu: { appId: 'newer' } })
    expect(useAdapterStore.getState().hasLoaded).toBe(true)
  })

  it('serializes config updates and exposes only the latest response', async () => {
    const first = deferred<{ telegram: { botToken: string } }>()
    const second = deferred<{ feishu: { appId: string } }>()
    adaptersApi.updateConfig
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const { useAdapterStore } = await import('./adapterStore')

    const firstUpdate = useAdapterStore.getState().updateConfig({ telegram: { botToken: 'one' } })
    const secondUpdate = useAdapterStore.getState().updateConfig({ feishu: { appId: 'two' } })
    await vi.waitFor(() => expect(adaptersApi.updateConfig).toHaveBeenCalledTimes(1))

    first.resolve({ telegram: { botToken: '****one' } })
    await vi.waitFor(() => expect(adaptersApi.updateConfig).toHaveBeenCalledTimes(2))
    expect(useAdapterStore.getState().config).toEqual({})

    second.resolve({ feishu: { appId: 'two' } })
    await Promise.all([firstUpdate, secondUpdate])
    expect(useAdapterStore.getState().config).toEqual({ feishu: { appId: 'two' } })
  })
})

describe('adapterStore scan-to-bind flows', () => {
  const adaptersApi = {
    getConfig: vi.fn(),
    updateConfig: vi.fn(),
    startWechatLogin: vi.fn(),
    pollWechatLogin: vi.fn(),
    startWhatsAppLogin: vi.fn(),
    pollWhatsAppLogin: vi.fn(),
    unbindWechat: vi.fn(),
    unbindDingtalk: vi.fn(),
    unbindWhatsApp: vi.fn(),
    beginDingtalkRegistration: vi.fn(),
    pollDingtalkRegistration: vi.fn(),
    beginFeishuRegistration: vi.fn(),
    pollFeishuRegistration: vi.fn(),
    cancelFeishuRegistration: vi.fn(),
    unbindFeishu: vi.fn(),
    startWecomLogin: vi.fn(),
    pollWecomLogin: vi.fn(),
    unbindWecom: vi.fn(),
    startQqLogin: vi.fn(),
    pollQqLogin: vi.fn(),
    unbindQq: vi.fn(),
    getSlackManifest: vi.fn(),
    unbindSlack: vi.fn(),
  }

  beforeEach(() => {
    vi.resetModules()
    for (const method of Object.values(adaptersApi)) method.mockReset()
    vi.doMock('../api/adapters', () => ({ adaptersApi }))
    vi.doMock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
    Reflect.deleteProperty(window, 'desktopHost')
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
    Reflect.deleteProperty(window, '__TAURI__')
  })

  function installDesktop() {
    const restartSidecar = vi.fn().mockResolvedValue(undefined)
    window.desktopHost = { ...browserHost, kind: 'electron', isDesktop: true, adapters: { restartSidecar } }
    return restartSidecar
  }

  it.each([
    ['pollFeishuRegistration', 'unbindFeishuApp', 'unbindFeishu', { status: 'success', config: { feishu: { appId: 'old' } } }, { status: 'not_started' }],
    ['pollWecomLogin', 'unbindWecomBot', 'unbindWecom', { wecom: { botId: 'old' } }, { connected: false, status: 'not_started' }],
    ['pollWechatLogin', 'unbindWechatAccount', 'unbindWechat', { wechat: { accountId: 'old' } }, { connected: false, status: 'not_started' }],
    ['pollWhatsAppLogin', 'unbindWhatsAppAccount', 'unbindWhatsApp', { whatsapp: { accountJid: 'old' } }, { connected: false, status: 'expired' }],
  ] as const)('ignores a late %s success after unbind', async (poll, unbind, apiCall, success, inactive) => {
    const restart = installDesktop()
    const late = deferred<typeof success>()
    adaptersApi[poll].mockReturnValueOnce(late.promise)
    const cleared = { defaultProjectDir: '/keep' }
    adaptersApi[apiCall].mockResolvedValueOnce(cleared)
    const { useAdapterStore } = await import('./adapterStore')
    const store = useAdapterStore.getState()

    const pending = store[poll]('old')
    await store[unbind]()
    late.resolve(success)
    expect(await pending).toEqual(inactive)
    expect(await store[poll]('old')).toEqual(inactive)
    expect(adaptersApi[poll]).toHaveBeenCalledTimes(1)
    expect(useAdapterStore.getState().config).toEqual(cleared)
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it('keeps WeChat gateway progress and applies only the replacement account', async () => {
    const restart = installDesktop()
    const old = deferred<unknown>()
    adaptersApi.startWechatLogin.mockResolvedValueOnce({ sessionKey: 'new' })
    adaptersApi.pollWechatLogin.mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ connected: false, status: 'scaned_but_redirect', message: 'switch' })
      .mockResolvedValueOnce({ wechat: { accountId: 'new' }, wecom: { botId: 'stale' } })
    const { useAdapterStore } = await import('./adapterStore')
    useAdapterStore.setState({ config: { wecom: { botId: 'keep' } } })
    const store = useAdapterStore.getState()
    const pending = store.pollWechatLogin('old')
    const { sessionKey } = await store.startWechatLogin()
    expect(await store.pollWechatLogin(sessionKey)).toEqual({ connected: false, status: 'scaned_but_redirect', message: 'switch' })
    expect(await store.pollWechatLogin(sessionKey)).toEqual({ connected: true })
    old.resolve({ wechat: { accountId: 'old' } })
    expect(await pending).toEqual({ connected: false, status: 'not_started' })
    expect(useAdapterStore.getState().config).toEqual({ wechat: { accountId: 'new' }, wecom: { botId: 'keep' } })
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it('keeps a replacement Feishu scan when the old one is cancelled and resolves late', async () => {
    const restart = installDesktop()
    const old = deferred<unknown>()
    adaptersApi.pollFeishuRegistration.mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ status: 'success', config: { feishu: { appId: 'new' } } })
    adaptersApi.beginFeishuRegistration.mockResolvedValueOnce({ sessionKey: 'new' })
    adaptersApi.cancelFeishuRegistration.mockResolvedValueOnce(undefined)
    const { useAdapterStore } = await import('./adapterStore')
    const store = useAdapterStore.getState()
    const pending = store.pollFeishuRegistration('old')
    const next = await store.beginFeishuRegistration()
    await store.cancelFeishuRegistration('old')
    expect(await store.pollFeishuRegistration(next.sessionKey)).toEqual({ status: 'success' })
    old.resolve({ status: 'success', config: { feishu: { appId: 'old' } } })
    expect(await pending).toEqual({ status: 'not_started' })
    expect(useAdapterStore.getState().config.feishu?.appId).toBe('new')
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it('keeps parallel bindings and ignores stale unrelated fields in full snapshots', async () => {
    const restart = installDesktop()
    const late = deferred<unknown>()
    adaptersApi.pollWecomLogin.mockReturnValueOnce(late.promise)
    adaptersApi.pollFeishuRegistration.mockResolvedValueOnce({
      status: 'success', config: { feishu: { appId: 'new' }, defaultProjectDir: '/old' },
    })
    adaptersApi.unbindWhatsApp.mockResolvedValueOnce({ whatsapp: { pairedUsers: [] } })
    const { useAdapterStore } = await import('./adapterStore')
    useAdapterStore.setState({ config: { defaultProjectDir: '/keep', whatsapp: { accountJid: 'old' } } })
    const store = useAdapterStore.getState()
    const pending = store.pollWecomLogin('wecom')
    await store.unbindWhatsAppAccount()
    expect(await store.pollFeishuRegistration('feishu')).toEqual({ status: 'success' })
    late.resolve({ wecom: { botId: 'new' }, feishu: { appId: 'old' }, whatsapp: { accountJid: 'old' } })
    expect(await pending).toEqual({ connected: true })
    expect(useAdapterStore.getState().config).toEqual({
      defaultProjectDir: '/keep', whatsapp: { pairedUsers: [] }, feishu: { appId: 'new' }, wecom: { botId: 'new' },
    })
    expect(restart).toHaveBeenCalledTimes(3)
  })

  it('keeps a new WhatsApp binding when unbind finishes late and discards the old QR rotation', async () => {
    const restart = installDesktop()
    const old = deferred<unknown>()
    const cleared = deferred<unknown>()
    adaptersApi.unbindWhatsApp.mockReturnValueOnce(cleared.promise)
    adaptersApi.startWhatsAppLogin.mockResolvedValueOnce({ sessionKey: 'new' })
    adaptersApi.pollWhatsAppLogin.mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ connected: false, status: 'waiting', qrDataUrl: 'current' })
      .mockResolvedValueOnce({ whatsapp: { accountJid: 'new' } })
    const { useAdapterStore } = await import('./adapterStore')
    const store = useAdapterStore.getState()
    const pending = store.pollWhatsAppLogin('old')
    const unbind = store.unbindWhatsAppAccount()
    old.resolve({ connected: false, status: 'waiting', qrDataUrl: 'old' })
    expect(await pending).toEqual({ connected: false, status: 'expired' })
    const next = await store.startWhatsAppLogin()
    expect(await store.pollWhatsAppLogin(next.sessionKey)).toMatchObject({ qrDataUrl: 'current' })
    expect(await store.pollWhatsAppLogin(next.sessionKey)).toEqual({ connected: true })
    cleared.resolve({ whatsapp: { pairedUsers: [] } })
    await unbind
    expect(useAdapterStore.getState().config.whatsapp?.accountJid).toBe('new')
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it('revokes a pending WeCom start before unbind resolves and accepts a fresh scan', async () => {
    const restart = installDesktop()
    const old = deferred<unknown>()
    const cleared = deferred<unknown>()
    adaptersApi.startWecomLogin.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ sessionKey: 'new' })
    adaptersApi.unbindWecom.mockReturnValueOnce(cleared.promise)
    adaptersApi.pollWecomLogin.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ wecom: { botId: 'new' } })
    const { useAdapterStore } = await import('./adapterStore')
    const store = useAdapterStore.getState()
    const start = store.startWecomLogin()
    const unbind = store.unbindWecomBot()
    old.resolve({ sessionKey: 'old', qrDataUrl: 'obsolete' })
    const obsolete = await start.catch(error => error)
    cleared.resolve({})
    await unbind
    expect(obsolete).toMatchObject({ name: 'AbortError' })
    const next = await store.startWecomLogin()
    expect(await store.pollWecomLogin('old')).toEqual({ connected: false, status: 'not_started' })
    await expect(store.pollWecomLogin(next.sessionKey)).rejects.toThrow('offline')
    expect(await store.pollWecomLogin(next.sessionKey)).toEqual({ connected: true })
    expect(useAdapterStore.getState().config.wecom?.botId).toBe('new')
    expect(restart).toHaveBeenCalledTimes(2)
  })

  it('revokes the current Feishu poll locally even if cancellation fails', async () => {
    const restart = installDesktop()
    const late = deferred<unknown>()
    adaptersApi.pollFeishuRegistration.mockReturnValueOnce(late.promise)
    adaptersApi.cancelFeishuRegistration.mockRejectedValueOnce(new Error('offline'))
    const { useAdapterStore } = await import('./adapterStore')
    const store = useAdapterStore.getState()
    const poll = store.pollFeishuRegistration('old')
    await store.cancelFeishuRegistration('old')
    late.resolve({ status: 'success', config: { feishu: { appId: 'old' } } })
    expect(await poll).toEqual({ status: 'not_started' })
    expect(useAdapterStore.getState().config).toEqual({})
    expect(restart).not.toHaveBeenCalled()
  })

  it('keeps the unbind restart warning when a previous restart finishes later', async () => {
    const slow = deferred<void>()
    const restart = installDesktop()
    restart.mockReturnValueOnce(slow.promise).mockRejectedValueOnce(new Error('unbind restart failed'))
    adaptersApi.pollWhatsAppLogin.mockResolvedValueOnce({ whatsapp: { accountJid: 'old' } })
    adaptersApi.unbindWhatsApp.mockResolvedValueOnce({})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { useAdapterStore } = await import('./adapterStore')
      const store = useAdapterStore.getState()
      await store.pollWhatsAppLogin('old')
      await store.unbindWhatsAppAccount()
      slow.resolve()
      await slow.promise
      await Promise.resolve()
      expect(useAdapterStore.getState().restartWarning).toBe('unbind restart failed')
      expect(useAdapterStore.getState().config).toEqual({})
    } finally {
      warn.mockRestore()
    }
  })

  it('adopts the config a successful Feishu registration returns', async () => {
    adaptersApi.pollFeishuRegistration.mockResolvedValue({
      status: 'success',
      config: { feishu: { appId: 'cli_new', appSecret: '****cret' } },
    })
    const { useAdapterStore } = await import('./adapterStore')

    const result = await useAdapterStore.getState().pollFeishuRegistration('session-1')

    expect(result).toEqual({ status: 'success' })
    expect(useAdapterStore.getState().config.feishu?.appId).toBe('cli_new')
  })

  it('leaves the config untouched while a Feishu scan is still pending', async () => {
    adaptersApi.pollFeishuRegistration.mockResolvedValue({
      status: 'waiting',
      intervalSeconds: 5,
      message: 'waiting',
    })
    const { useAdapterStore } = await import('./adapterStore')

    const result = await useAdapterStore.getState().pollFeishuRegistration('session-1')

    expect(result).toMatchObject({ status: 'waiting', intervalSeconds: 5 })
    expect(useAdapterStore.getState().config.feishu).toBeUndefined()
  })

  // The poll answers with either the saved config or a not-yet state, and the
  // store has to tell them apart without knowing which platforms are present.
  it.each([
    ['pollWecomLogin', 'pollWecomLogin', { wecom: { botId: 'bot-1' } }],
    ['pollQqLogin', 'pollQqLogin', { qq: { appId: 'app-1' } }],
  ] as const)('treats a config response from %s as connected', async (storeAction, apiCall, config) => {
    adaptersApi[apiCall].mockResolvedValue(config)
    const { useAdapterStore } = await import('./adapterStore')

    const result = await useAdapterStore.getState()[storeAction]('session-1')

    expect(result).toEqual({ connected: true })
    expect(useAdapterStore.getState().config).toEqual(config)
  })

  it.each([
    ['pollWecomLogin', 'pollWecomLogin'],
    ['pollQqLogin', 'pollQqLogin'],
  ] as const)('passes a not-yet state from %s straight through', async (storeAction, apiCall) => {
    adaptersApi[apiCall].mockResolvedValue({
      connected: false,
      status: 'waiting',
      message: 'scan it',
    })
    const { useAdapterStore } = await import('./adapterStore')

    const result = await useAdapterStore.getState()[storeAction]('session-1')

    expect(result).toMatchObject({ connected: false, status: 'waiting', message: 'scan it' })
    expect(useAdapterStore.getState().config).toEqual({})
  })

  it('forwards a rotated QQ QR image to the caller', async () => {
    adaptersApi.pollQqLogin.mockResolvedValue({
      connected: false,
      status: 'waiting',
      message: 'scan it',
      qrDataUrl: 'data:image/png;base64,rotated',
    })
    const { useAdapterStore } = await import('./adapterStore')

    const result = await useAdapterStore.getState().pollQqLogin('session-1')

    expect(result.qrDataUrl).toBe('data:image/png;base64,rotated')
  })

  it.each([
    ['unbindFeishuApp', 'unbindFeishu'],
    ['unbindWecomBot', 'unbindWecom'],
    ['unbindQqBot', 'unbindQq'],
    ['unbindSlackApp', 'unbindSlack'],
  ] as const)('stores the cleared config returned by %s', async (storeAction, apiCall) => {
    adaptersApi[apiCall].mockResolvedValue({ defaultProjectDir: '/tmp/project' })
    const { useAdapterStore } = await import('./adapterStore')

    await useAdapterStore.getState()[storeAction]()

    expect(adaptersApi[apiCall]).toHaveBeenCalledTimes(1)
    expect(useAdapterStore.getState().config).toEqual({ defaultProjectDir: '/tmp/project' })
  })

  it('swallows a cancel failure so unbinding still proceeds', async () => {
    adaptersApi.cancelFeishuRegistration.mockRejectedValue(new Error('already gone'))
    const { useAdapterStore } = await import('./adapterStore')

    await expect(useAdapterStore.getState().cancelFeishuRegistration('session-1')).resolves
      .toBeUndefined()
  })
})
