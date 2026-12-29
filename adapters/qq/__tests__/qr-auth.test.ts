import { afterEach, describe, expect, it } from 'bun:test'
import { LEGACY_IM_OAUTH_SOURCES } from '../../../src/shared/brandCompatibility.js'
import {
  cancelQqQrLogin,
  pollQqQrLogin,
  resetQqQrLoginsForTest,
  setQqQrConnector,
  startQqQrLogin,
  type StartQrConnect,
} from '../qr-auth.js'

type Controls = {
  started: Promise<void>
  displayQr: (url: string) => void
  succeed: (credentials: Array<{ appId: string; appSecret: string; userOpenid?: string }>) => void
  fail: (error: Error) => void
  disposed: () => number
  options: () => { displayQrCodeToConsole?: boolean; source?: string } | undefined
}

/**
 * A stand-in for the connector SDK that lets a test drive its callbacks.
 *
 * `startQqQrLogin` resolves the connector asynchronously, so a test that drives
 * a callback on the very next line would otherwise race the registration.
 * Actions queued before the connector starts are replayed the moment it does.
 */
function installFakeConnector(): Controls {
  const started = Promise.withResolvers<void>()
  let callbacks: Parameters<StartQrConnect>[0] | null = null
  let options: Parameters<StartQrConnect>[1]
  let disposeCount = 0
  const queued: Array<(cb: Parameters<StartQrConnect>[0]) => void> = []

  const run = (action: (cb: Parameters<StartQrConnect>[0]) => void) => {
    if (callbacks) action(callbacks)
    else queued.push(action)
  }

  const impl: StartQrConnect = (cb, opts) => {
    callbacks = cb
    options = opts
    started.resolve()
    for (const action of queued.splice(0)) action(cb)
    return () => {
      disposeCount += 1
    }
  }
  setQqQrConnector(impl)

  return {
    started: started.promise,
    displayQr: (url) => run((cb) => cb.onQrDisplayed?.(url)),
    succeed: (credentials) => run((cb) => cb.onSuccess(credentials)),
    fail: (error) => run((cb) => cb.onFailure(error)),
    disposed: () => disposeCount,
    options: () => options,
  }
}

afterEach(() => {
  resetQqQrLoginsForTest()
  setQqQrConnector(null)
})

describe('startQqQrLogin', () => {
  it('resolves with the QR URL the connector reports and never prints it', async () => {
    const controls = installFakeConnector()
    const pending = startQqQrLogin({ sessionKey: 'k1' })
    controls.displayQr('https://qq.example/scan?token=1')

    const started = await pending

    expect(started).toMatchObject({
      sessionKey: 'k1',
      verificationUrl: 'https://qq.example/scan?token=1',
    })
    // A desktop app renders the QR itself; console output would be noise and
    // would leak the code into the sidecar log.
    expect(controls.options()?.displayQrCodeToConsole).toBe(false)
    expect(controls.options()?.source).toBe(LEGACY_IM_OAUTH_SOURCES.default)
  })

  it('rejects and disposes the connector when it fails before showing a code', async () => {
    const controls = installFakeConnector()
    const pending = startQqQrLogin({ sessionKey: 'k2' })
    controls.fail(new Error('connector exploded'))

    await expect(pending).rejects.toThrow('connector exploded')
    expect(controls.disposed()).toBe(1)
  })

  it('cancels before connector resolution without launching a stale scan', async () => {
    const controls = installFakeConnector()
    const pending = startQqQrLogin({ sessionKey: 'early' })
    cancelQqQrLogin('early')
    controls.displayQr('https://qq.example/late')

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(controls.options()).toBeUndefined()
    expect(pollQqQrLogin({ sessionKey: 'early' })).toMatchObject({ status: 'not_started' })
  })

  it.each(['old', 'replacement'])('retires a pending %s key even if its first QR arrives last', async (sessionKey) => {
    const first = installFakeConnector()
    const pending = startQqQrLogin({ sessionKey }).catch(error => error)
    await first.started
    const second = installFakeConnector()
    const replacement = startQqQrLogin({ sessionKey: 'replacement' })
    second.displayQr('https://qq.example/current')
    await replacement
    first.displayQr('https://qq.example/late')
    first.succeed([{ appId: 'old', appSecret: 'old-secret' }])
    expect(await pending).toMatchObject({ name: 'AbortError' })
    expect(first.disposed()).toBe(1)
    if (sessionKey !== 'replacement') {
      expect(pollQqQrLogin({ sessionKey })).toMatchObject({ status: 'not_started' })
    }
    second.succeed([{ appId: 'new', appSecret: 'new-secret' }])
    expect(pollQqQrLogin({ sessionKey: 'replacement' })).toMatchObject({ connected: true, appId: 'new' })
    expect(second.disposed()).toBe(1)
  })

  it('returns the latest QR if it rotates before start resolves', async () => {
    const controls = installFakeConnector()
    const pending = startQqQrLogin({ sessionKey: 'fast' })
    controls.displayQr('https://qq.example/first')
    controls.displayQr('https://qq.example/current')
    expect((await pending).verificationUrl).toBe('https://qq.example/current')
    expect(pollQqQrLogin({ sessionKey: 'fast' })).toMatchObject({ status: 'waiting', verificationUrl: undefined })
  })

  // Each start mints a fresh key, so without superseding, an abandoned scan
  // keeps a connector polling the vendor until its TTL expires — and every
  // retry stacks another one on top.
  it('disposes an abandoned attempt when a new scan starts', async () => {
    const first = installFakeConnector()
    const startedFirst = startQqQrLogin({ sessionKey: 'abandoned' })
    first.displayQr('https://qq.example/one')
    await startedFirst

    const second = installFakeConnector()
    const startedSecond = startQqQrLogin({ sessionKey: 'fresh' })
    second.displayQr('https://qq.example/two')
    await startedSecond

    expect(first.disposed()).toBe(1)
    expect(pollQqQrLogin({ sessionKey: 'abandoned' })).toMatchObject({ status: 'not_started' })
    expect(pollQqQrLogin({ sessionKey: 'fresh' })).toMatchObject({ status: 'waiting' })
  })

  it('supersedes a previous attempt on the same session key', async () => {
    const first = installFakeConnector()
    const startedFirst = startQqQrLogin({ sessionKey: 'same' })
    first.displayQr('https://qq.example/one')
    await startedFirst

    const second = installFakeConnector()
    const startedSecond = startQqQrLogin({ sessionKey: 'same' })
    second.displayQr('https://qq.example/two')
    await startedSecond

    expect(first.disposed()).toBe(1)
    expect(pollQqQrLogin({ sessionKey: 'same' })).toMatchObject({ status: 'waiting' })
  })
})

describe('pollQqQrLogin', () => {
  async function started(sessionKey = 'poll') {
    const controls = installFakeConnector()
    const pending = startQqQrLogin({ sessionKey })
    controls.displayQr('https://qq.example/scan')
    await pending
    return controls
  }

  it('waits until the connector reports credentials', async () => {
    const controls = await started()

    expect(pollQqQrLogin({ sessionKey: 'poll' })).toMatchObject({ connected: false, status: 'waiting' })

    controls.succeed([{ appId: 'app-1', appSecret: 'secret-1', userOpenid: 'ou-1' }])

    expect(pollQqQrLogin({ sessionKey: 'poll' })).toEqual({
      connected: true,
      appId: 'app-1',
      appSecret: 'secret-1',
      userOpenid: 'ou-1',
    })
  })

  it('latches success so a later poll cannot resurrect the attempt', async () => {
    const controls = await started()
    controls.succeed([{ appId: 'app-1', appSecret: 'secret-1' }])

    expect(pollQqQrLogin({ sessionKey: 'poll' })).toMatchObject({ connected: true })
    expect(pollQqQrLogin({ sessionKey: 'poll' })).toMatchObject({ status: 'not_started' })
  })

  it('keeps the first terminal callback until a poll consumes it once', async () => {
    const controls = await started()
    controls.succeed([{ appId: 'first', appSecret: 'secret-1' }])
    controls.fail(new Error('late failure'))
    expect(pollQqQrLogin({ sessionKey: 'poll' })).toMatchObject({ connected: true, appId: 'first' })
    expect(pollQqQrLogin({ sessionKey: 'poll' })).toMatchObject({ status: 'not_started' })
    expect(controls.disposed()).toBe(1)
  })

  it('treats incomplete credentials as a failure rather than binding a broken bot', async () => {
    const controls = await started()
    controls.succeed([{ appId: 'app-1', appSecret: '' }])

    expect(pollQqQrLogin({ sessionKey: 'poll' })).toMatchObject({ connected: false, status: 'failed' })
  })

  it('maps an expiry failure to expired and any other failure to failed', async () => {
    const expiring = await started('expiry')
    expiring.fail(new Error('device code expired'))
    expect(pollQqQrLogin({ sessionKey: 'expiry' })).toMatchObject({ status: 'expired' })

    const failing = await started('other')
    failing.fail(new Error('network down'))
    expect(pollQqQrLogin({ sessionKey: 'other' })).toMatchObject({ status: 'failed' })
  })

  it('returns the latest unacknowledged rotation again without replaying success', async () => {
    const controls = await started()
    const poll = (qrRevision: number) => pollQqQrLogin({ sessionKey: 'poll', qrRevision })
    expect(poll(0)).not.toHaveProperty('qrRevision')
    controls.displayQr('https://qq.example/second')
    const lost = poll(0)
    expect(lost).toMatchObject({ verificationUrl: 'https://qq.example/second', qrRevision: 1 })
    expect(poll(0)).toEqual(lost)
    expect(poll(1)).toMatchObject({ status: 'waiting', verificationUrl: undefined })
    controls.displayQr('https://qq.example/third')
    expect(poll(1)).toMatchObject({ verificationUrl: 'https://qq.example/third', qrRevision: 2 })
    controls.succeed([{ appId: 'fixture', appSecret: 'secret' }])
    expect(poll(1)).toMatchObject({ connected: true })
    expect(poll(1)).toMatchObject({ status: 'not_started' })
  })

  it('reports a rotated QR exactly once so the UI redraws without flicker', async () => {
    const controls = await started()

    controls.displayQr('https://qq.example/refreshed')

    const afterRotation = pollQqQrLogin({ sessionKey: 'poll' })
    expect(afterRotation).toMatchObject({
      status: 'waiting',
      verificationUrl: 'https://qq.example/refreshed',
    })

    // A repeat poll must not keep re-delivering the same URL, or the settings
    // page would regenerate the image on every tick.
    const settled = pollQqQrLogin({ sessionKey: 'poll' })
    expect(settled.connected).toBe(false)
    expect((settled as { verificationUrl?: string }).verificationUrl).toBeUndefined()
  })

  it('reports an unknown session key instead of throwing', () => {
    expect(pollQqQrLogin({ sessionKey: 'missing' })).toMatchObject({ status: 'not_started' })
  })

  it('disposes the connector when the attempt is cancelled', async () => {
    const controls = await started()

    cancelQqQrLogin('poll')

    expect(controls.disposed()).toBe(1)
    expect(pollQqQrLogin({ sessionKey: 'poll' })).toMatchObject({ status: 'not_started' })
  })
})
