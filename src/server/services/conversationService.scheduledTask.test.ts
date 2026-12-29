import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ConversationService, ControlRequestOutcomeUnknownError, type ScheduledTaskProcess } from './conversationService.js'
import { resetTerminalShellEnvironmentCacheForTests } from '../../utils/terminalShellEnvironment.js'
import { deleteEnvWithLegacy, readLegacyProductEnv } from '../../shared/brandCompatibility.js'

describe('scheduled turn network refresh', () => {
  let directory: string
  let previousConfig: string | undefined
  let previousShellEnv: string | undefined

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'scheduled-network-'))
    previousConfig = process.env.CLAUDE_CONFIG_DIR
    previousShellEnv = readLegacyProductEnv('DISABLE_TERMINAL_SHELL_ENV')
    process.env.CLAUDE_CONFIG_DIR = directory
    process.env.ECHOFLOW_DISABLE_TERMINAL_SHELL_ENV = '1'
    resetTerminalShellEnvironmentCacheForTests()
    await settings()
  })

  afterEach(async () => {
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfig
    if (previousShellEnv === undefined) deleteEnvWithLegacy(process.env, 'DISABLE_TERMINAL_SHELL_ENV')
    else process.env.ECHOFLOW_DISABLE_TERMINAL_SHELL_ENV = previousShellEnv
    resetTerminalShellEnvironmentCacheForTests()
    await rm(directory, { recursive: true, force: true })
  })

  async function settings(timeout = 600_000) {
    await writeFile(join(directory, 'settings.json'), JSON.stringify({ network: {
      aiRequestTimeoutMs: timeout, proxy: { mode: 'manual', url: 'http://global.invalid:17890' },
    } }))
  }

  function fixture() {
    const service = new ConversationService() as any
    let proxy: { mode: string; url?: string } = { mode: 'manual', url: 'http://old-provider.invalid:17891' }
    const getProvider = mock(async () => ({ proxy }))
    service.providerService = { getProvider }
    const frames: any[] = []
    const events: string[] = []
    const session = {
      providerId: 'fixture-provider', outputCallbacks: [] as Array<(frame: any) => void>,
      networkRoutingFingerprint: '', networkDerivedFirstTokenTimeout: true,
      networkDerivedStreamMaxDuration: true, networkDerivedToolInputDuration: true,
      pendingControlRequests: new Map(), pendingOutbound: [],
      sdkSocket: { send(line: string) {
        const frame = JSON.parse(line)
        frames.push(frame)
        events.push(frame.type)
        if (frame.type === 'control_request') queueMicrotask(() => {
          for (const callback of [...session.outputCallbacks]) callback({ type: 'control_response', response: {
            request_id: frame.request_id, subtype: 'success', response: { status: 'queued' },
          } })
        })
      } },
    }
    service.sessions.set('scheduled-session', session)
    return { service, session, frames, events, getProvider, setProxy(value: typeof proxy) { proxy = value } }
  }

  const scheduled = { subtype: 'enqueue_scheduled_task', text: 'Check the project', message_id: 'occurrence' }

  test.each(['manual', 'direct'])('refreshes provider %s routing and budgets before recording delivery and enqueueing', async mode => {
    const f = fixture()
    await f.service.refreshNetworkEnvironmentBeforeTurn('scheduled-session', f.session)
    f.setProxy(mode === 'manual' ? { mode, url: 'http://new-provider.invalid:17892' } : { mode })
    await settings(180_000)
    const beforeSend = mock(async () => { f.events.push('receipt'); return true })
    expect(await f.service.requestControl('scheduled-session', scheduled, 1000, undefined, () => true, beforeSend)).toEqual({ status: 'queued' })
    expect(f.events).toEqual(['update_environment_variables', 'receipt', 'control_request'])
    expect(f.frames[0].variables).toMatchObject({
      HTTP_PROXY: mode === 'manual' ? 'http://new-provider.invalid:17892' : '',
      HTTPS_PROXY: mode === 'manual' ? 'http://new-provider.invalid:17892' : '',
      API_TIMEOUT_MS: '180000', CLAUDE_STREAM_FIRST_TOKEN_TIMEOUT_MS: '180000',
      CLAUDE_STREAM_MAX_DURATION_MS: '600000',
    })
    expect(f.frames[1].request).toEqual(scheduled)
    expect(f.session.pendingControlRequests.size).toBe(0)
    await f.service.requestControl('scheduled-session', scheduled, 1000)
    expect(f.frames.filter(frame => frame.type === 'update_environment_variables')).toHaveLength(1)
  })

  test.each(['abort', 'revoked', 'replaced'])('does not record or enqueue a task %s while network settings are loading', async reason => {
    const f = fixture()
    await f.service.refreshNetworkEnvironmentBeforeTurn('scheduled-session', f.session)
    let enter!: () => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    f.getProvider.mockImplementation(async () => {
      enter()
      await held
      return { proxy: { mode: 'direct' } }
    })
    const controller = new AbortController()
    let allowed = true
    const beforeSend = mock(async () => true)
    const pending = f.service.requestControl('scheduled-session', scheduled, 1000, controller.signal, () => allowed, beforeSend)
    // The initial implementation skips the getter entirely; use the control
    // result as the other race arm so its regression fails without hanging.
    await Promise.race([entered, pending])
    if (reason === 'abort') controller.abort(new Error('cancelled scheduled task'))
    if (reason === 'revoked') allowed = false
    if (reason === 'replaced') f.service.sessions.set('scheduled-session', { ...f.session })
    release()
    await expect(pending).rejects.toThrow()
    expect(beforeSend).not.toHaveBeenCalled()
    expect(f.frames.some(frame => frame.type === 'control_request')).toBe(false)
    expect(f.session.pendingControlRequests.size).toBe(0)
  })

  test('pins a dispatched task to its original process until exit and output drain, even after replacement', async () => {
    const f = fixture()
    const exit = Promise.withResolvers<number>()
    const output = Promise.withResolvers<void>()
    const kill = mock((signal: string) => {
      if (signal === 'SIGKILL') exit.resolve(0)
    })
    Object.assign(f.session, {
      proc: { pid: 0, exited: exit.promise, exitCode: null, kill },
      pendingPermissionRequests: new Map(), outputDrain: output.promise,
    })
    const dispatch = mock((_owner: ScheduledTaskProcess) => { f.events.push('dispatch') })
    const send = (beforeSend: () => Promise<boolean>) =>
      f.service.requestControl('scheduled-session', scheduled, 1000, undefined, undefined, beforeSend, dispatch)
    await expect(send(async () => false)).rejects.toThrow('changed before delivery')
    expect(dispatch).not.toHaveBeenCalled()
    f.events.length = 0
    await send(async () => { f.events.push('ready'); return true })
    expect(f.events).toEqual(['ready', 'dispatch', 'control_request'])
    const owner = dispatch.mock.calls[0]![0]
    expect(owner.isCurrent()).toBe(true)
    const stopping = f.service.stopSessionAndWait('scheduled-session', 1, { keepTeamWorkers: true })
    const replacement = { proc: { pid: 0, kill: mock(() => {}) } }
    f.service.sessions.set('scheduled-session', replacement)
    expect(owner.isCurrent()).toBe(false)
    await stopping
    expect(kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']])
    expect(replacement.proc.kill).not.toHaveBeenCalled()
    expect(f.service.sessions.get('scheduled-session')).toBe(replacement)
    // The service's bounded wait can end before the old output streams close.
    expect(owner.drained.aborted).toBe(false)
    output.resolve()
    await Bun.sleep(0)
    expect(owner.drained.aborted).toBe(true)
  })

  test('does not forward the frame to a replacement created during dispatch', async () => {
    const f = fixture()
    const exit = Promise.withResolvers<number>()
    Object.assign(f.session, { proc: { exited: exit.promise }, outputDrain: Promise.resolve() })
    const send = mock(() => {})
    const replace = () => f.service.sessions.set('scheduled-session', { ...f.session, sdkSocket: { send } })
    await expect(f.service.requestControl('scheduled-session', scheduled, 1000, undefined, undefined, undefined, replace))
      .rejects.toThrow('not running')
    expect(send).not.toHaveBeenCalled()
    expect(f.frames).toHaveLength(0)
    expect(f.session.pendingControlRequests.size).toBe(0)
    exit.resolve(0)
  })

  test('a refused scheduled frame fails immediately without leaving a pending control', async () => {
    const f = fixture()
    const send = mock(() => false)
    f.service.sendSdkMessage = send
    await expect(f.service.requestControl('scheduled-session', scheduled, 50)).rejects.toThrow('not accepted')
    expect(send).toHaveBeenCalledTimes(1)
    expect(f.session.pendingControlRequests.size).toBe(0)
    expect(f.session.outputCallbacks).toHaveLength(0)
  })

  test('a refused session message remains retryable, while backpressure still waits for its receipt', async () => {
    const f = fixture()
    const request = { subtype: 'enqueue_session_message', message_id: 'same-delivery' }
    const acknowledge = f.session.sdkSocket.send
    let writes = 0
    f.session.sdkSocket.send = line => {
      if (++writes === 1) return 0
      acknowledge(line)
      return -1
    }
    await expect(f.service.requestControl('scheduled-session', request, 50)).rejects.toThrow('not accepted')
    expect(f.session.pendingControlRequests.size).toBe(0)
    expect(f.session.outputCallbacks).toHaveLength(0)
    expect(await f.service.requestControl('scheduled-session', request, 1000)).toEqual({ status: 'queued' })
    expect(f.frames.map(frame => frame.request.message_id)).toEqual(['same-delivery'])
    expect(writes).toBe(2)
  })

  test('a socket throwing after the write still leaves an observable owner', async () => {
    const f = fixture()
    const exit = Promise.withResolvers<number>()
    Object.assign(f.session, { proc: { exited: exit.promise }, outputDrain: Promise.resolve() })
    f.session.sdkSocket.send = line => {
      if (JSON.parse(line).type === 'control_request') throw new Error('lost response')
    }
    const dispatch = mock((_owner: ScheduledTaskProcess) => {})
    await expect(f.service.requestControl('scheduled-session', scheduled, 1000, undefined, undefined, undefined, dispatch))
      .rejects.toBeInstanceOf(ControlRequestOutcomeUnknownError)
    expect(dispatch).toHaveBeenCalledTimes(1)
    const owner = dispatch.mock.calls[0]![0]
    f.service.sessions.delete('scheduled-session')
    expect(owner.isCurrent()).toBe(false)
    expect(owner.drained.aborted).toBe(false)
    exit.resolve(0)
    await Bun.sleep(0)
    expect(owner.drained.aborted).toBe(true)
  })

  test('interrupt control does not refresh network settings or provider state', async () => {
    const f = fixture()
    expect(await f.service.requestControl('scheduled-session', { subtype: 'interrupt' }, 1000)).toEqual({ status: 'queued' })
    expect(f.getProvider).not.toHaveBeenCalled()
    expect(f.frames.map(frame => frame.type)).toEqual(['control_request'])
  })

  test('marks a sent control request as outcome-unknown when its response times out', async () => {
    const f = fixture()
    f.session.sdkSocket = {
      send(line: string) {
        f.frames.push(JSON.parse(line))
      },
    }

    await expect(f.service.requestControl('scheduled-session', { subtype: 'enqueue_session_message' }, 20))
      .rejects.toBeInstanceOf(ControlRequestOutcomeUnknownError)
    expect(f.frames).toHaveLength(1)
    expect(f.session.pendingControlRequests.size).toBe(0)
  })

  test('does not queue a control frame for a future SDK connection after losing its socket during admission', async () => {
    const f = fixture()
    const request = { subtype: 'enqueue_session_message' }
    await expect(f.service.requestControl('scheduled-session', request, 50, undefined, undefined, async () => {
      f.service.detachSdkConnection('scheduled-session', f.session.sdkSocket)
      return true
    })).rejects.toThrow(/not running/)
    f.service.attachSdkConnection('scheduled-session', { send: (line: string) => f.frames.push(JSON.parse(line)) })
    expect(f.frames).toHaveLength(0)
    expect(f.session.pendingControlRequests.size).toBe(0)
  })

  test('losing the process after the socket write leaves the collaboration outcome unknown', async () => {
    const f = fixture()
    f.session.sdkSocket.send = line => {
      f.frames.push(JSON.parse(line))
      queueMicrotask(() => f.service.cancelPendingControlRequests(f.session, new Error('CLI exited')))
    }
    await expect(f.service.requestControl('scheduled-session', { subtype: 'enqueue_session_message' }, 1000))
      .rejects.toBeInstanceOf(ControlRequestOutcomeUnknownError)
    expect(f.frames).toHaveLength(1)
    expect(f.session.outputCallbacks).toHaveLength(0)
    expect(f.session.pendingControlRequests.size).toBe(0)
  })

  test('a throwing socket does not leak pending request callbacks', async () => {
    const f = fixture()
    f.session.sdkSocket.send = () => { throw new Error('socket write failed') }
    await expect(f.service.requestControl('scheduled-session', { subtype: 'enqueue_session_message' }, 1000))
      .rejects.toThrow('socket write failed')
    expect(f.session.outputCallbacks).toHaveLength(0)
    expect(f.session.pendingControlRequests.size).toBe(0)
  })

  test.each([
    { status: 'consumed', message_id: 'other' }, { status: 'consumed' }, {},
    { status: 'unknown', message_id: 'ours' },
  ])('ignores an unrelated or incomplete delivery acknowledgment %j', async response => {
    const f = fixture()
    f.session.sdkSocket.send = line => {
      const frame = JSON.parse(line)
      for (const callback of [...f.session.outputCallbacks]) callback({ type: 'control_response', response: {
        request_id: frame.request_id, subtype: 'success', response,
      } })
    }
    for (const subtype of ['enqueue_session_message', 'enqueue_scheduled_task']) {
      await expect(f.service.requestControl('scheduled-session', { subtype, message_id: 'ours' }, 1000))
        .rejects.toBeInstanceOf(ControlRequestOutcomeUnknownError)
    }
    expect(f.session.pendingControlRequests.size).toBe(0)
  })

  test('scheduled work interrupted after the control frame was written has an unknown outcome', async () => {
    const f = fixture()
    f.session.sdkSocket.send = line => {
      const frame = JSON.parse(line)
      if (frame.type !== 'control_request') return
      f.frames.push(frame)
      f.service.cancelPendingControlRequests(f.session, new Error('CLI exited'))
    }
    await expect(f.service.requestControl('scheduled-session', scheduled, 1000))
      .rejects.toBeInstanceOf(ControlRequestOutcomeUnknownError)
    expect(f.frames).toHaveLength(1)
    expect(f.session.pendingControlRequests.size).toBe(0)
  })
})
