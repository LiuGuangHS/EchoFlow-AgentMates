import { feature } from 'bun:bundle'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createSandboxedTestEnvironment,
  removeTestSandbox,
} from '../../scripts/pr/test-environment.js'
import { asSessionId } from '../types/ids.js'

function sandboxHome() {
  const home = process.env.HOME
  if (!home || process.cwd() !== realpathSync(join(home, 'project')) ||
      process.env.CLAUDE_CONFIG_DIR !== join(home, '.claude')) {
    throw new Error('Expected an isolated PID registry')
  }
  return home
}

const mode = process.env.PID_REGISTRY_TEST_MODE
if (!mode) {
  // Feature switches, shutdown callbacks and optional modules are process-wide.
  test.each(['off', 'on', 'discovery'])('PID registry and --continue with background sessions %s', mode => {
    const home = mkdtempSync(join(tmpdir(), 'pid-registry-'))
    try {
      const project = join(home, 'project')
      mkdirSync(project)
      const child = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
        ...(mode === 'off' ? [] : ['--feature=BG_SESSIONS', '--feature=UDS_INBOX']),
        'test', '--max-concurrency=1', '--timeout=20000',
        '--preload', join(import.meta.dir, '../../preload.ts'), import.meta.path,
      ], {
        cwd: project,
        env: createSandboxedTestEnvironment(home, {
          PATH: process.env.PATH ?? '',
          PID_REGISTRY_TEST_MODE: mode,
          CLAUDE_CODE_SESSION_KIND: 'bg',
          CLAUDE_CODE_MESSAGING_SOCKET: join(home, 'inherited.sock'),
          TEST_ENABLE_SESSION_PERSISTENCE: '1',
          CLAUDE_CODE_SIMPLE: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          ECHOFLOW_LOCAL_SKIP_REMOTE_PREFETCH: '1',
          DISABLE_TELEMETRY: '1',
          ANTHROPIC_API_KEY: 'offline-pid-fixture',
        }),
        timeout: 15_000,
      })
      expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
    } finally {
      removeTestSandbox(home, 'pid-registry')
    }
  }, 20_000)
} else if (mode === 'discovery') {
  const home = sandboxHome()
  const discover = mock(async (): Promise<{ kind: string, sessionId: string }[]> => {
    throw new Error('discovery failed')
  })
  let socket: string | undefined = join(home, 'bound.sock')
  mock.module('./udsClient.js', () => ({ listAllLiveSessions: discover }))
  mock.module('./udsMessaging.js', () => ({ getUdsMessagingSocketPath: () => socket }))
  const sessions = await import('./concurrentSessions.js')
  const { getSessionId } = await import('../bootstrap/state.js')
  const { runCleanupFunctions } = await import('./cleanupRegistry.js')
  afterEach(runCleanupFunctions)

  test('a bound inbox is published only while active and discovery falls back only on failure', async () => {
    const pidFile = join(home, '.claude', 'sessions', process.pid + '.json')
    expect(await sessions.registerSession()).toBe(true)
    expect(JSON.parse(await fs.readFile(pidFile, 'utf8'))).toMatchObject({ messagingSocketPath: socket })
    socket = undefined
    await sessions.updateSessionName('unbound')
    expect(JSON.parse(await fs.readFile(pidFile, 'utf8'))).not.toHaveProperty('messagingSocketPath')
    expect(await sessions.getActiveBackgroundSessionIds()).toEqual(new Set([getSessionId()]))
    expect(discover).toHaveBeenCalledTimes(1)
    const live = crypto.randomUUID()
    discover.mockResolvedValue([
      { kind: 'daemon', sessionId: live },
      { kind: 'interactive', sessionId: getSessionId() },
    ])
    expect(await sessions.getActiveBackgroundSessionIds()).toEqual(new Set([live]))
    discover.mockResolvedValue([])
    expect(await sessions.getActiveBackgroundSessionIds()).toEqual(new Set())
  })
} else {
  const home = sandboxHome()
  const state = await import('../bootstrap/state.js')
  const sessions = await import('./concurrentSessions.js')
  const { runCleanupFunctions } = await import('./cleanupRegistry.js')
  const directory = join(home, '.claude', 'sessions')
  const pidFile = join(directory, process.pid + '.json')
  const enabled = mode === 'on'
  const readPid = (): Record<string, unknown> => JSON.parse(readFileSync(pidFile, 'utf8'))
  afterEach(runCleanupFunctions)

  test('registration honors feature flags and excludes inherited sockets', async () => {
    expect(mode).toBe(feature('BG_SESSIONS') ? 'on' : 'off')
    expect(mode).toBe(feature('UDS_INBOX') ? 'on' : 'off')
    expect(process.env.CLAUDE_CODE_MESSAGING_SOCKET).toBe(join(home, 'inherited.sock'))
    expect(await sessions.registerSession()).toBe(true)
    expect(readPid()).toMatchObject({ pid: process.pid, kind: enabled ? 'bg' : 'interactive' })
    expect(readPid()).not.toHaveProperty('messagingSocketPath')
  })

  test('clearing a resumed session publishes the fresh local session exactly once', async () => {
    const previous = asSessionId(crypto.randomUUID())
    state.switchSession(previous, '/old-project')
    expect(await sessions.registerSession()).toBe(true)
    expect(readPid().sessionId).toBe(previous)
    const changes: { id: string, project: string | null }[] = []
    const unsubscribe = state.onSessionSwitch(id => {
      changes.push({ id, project: state.getSessionProjectDir() })
    })
    try {
      const next = state.regenerateSessionId({ setCurrentAsParent: true })
      expect(next).not.toBe(previous)
      expect(state.getParentSessionId()).toBe(previous)
      expect(changes).toEqual([{ id: next, project: null }])
      expect(await sessions.registerSession()).toBe(true)
      expect(readPid().sessionId).toBe(next)
    } finally {
      unsubscribe()
    }
  })

  // Pause the first PID write after a partial record has actually reached disk.
  function pauseWrite() {
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const write = fs.writeFile
    let paused = false
    const spy = spyOn(fs, 'writeFile').mockImplementation(async (path, data, options) => {
      if (paused || !String(path).startsWith(pidFile)) return write(path, data, options)
      paused = true
      await write(path, '{', options)
      started.resolve()
      await resume.promise
      await write(path, data)
    })
    return {
      started: started.promise,
      resume: resume.resolve,
      [Symbol.dispose]() {
        resume.resolve()
        spy.mockRestore()
      },
    }
  }

  test('registration waits for a concurrent resume and rename', async () => {
    using write = pauseWrite()
    const registering = sessions.registerSession()
    await write.started
    const duplicate = sessions.registerSession()
    const renamed = sessions.updateSessionName('first name')
    const resumed = asSessionId(crypto.randomUUID())
    state.switchSession(resumed)
    write.resume()
    expect(await registering).toBe(true)
    expect(readPid()).toMatchObject({ sessionId: resumed, name: 'first name' })
    expect(await duplicate).toBe(true)
    await renamed
  })

  test('overlapping updates publish complete records and preserve unrelated metadata', async () => {
    expect(await sessions.registerSession()).toBe(true)
    await fs.writeFile(pidFile, JSON.stringify({ ...readPid(), extra: 'keep' }))
    const original = readFileSync(pidFile, 'utf8')
    using write = pauseWrite()
    const renamed = sessions.updateSessionName('worker')
    await write.started
    const during = readFileSync(pidFile, 'utf8')
    const resumed = asSessionId(crypto.randomUUID())
    state.switchSession(resumed)
    const bridge = sessions.updateSessionBridgeId('fixture-bridge')
    const activity = sessions.updateSessionActivity({ status: 'waiting', waitingFor: 'approval' })
    write.resume()
    await Promise.all([renamed, bridge, activity])
    expect(during).toBe(original)
    expect(readPid()).toMatchObject({
      sessionId: resumed, name: 'worker', bridgeSessionId: 'fixture-bridge', extra: 'keep',
      ...(enabled ? { status: 'waiting', waitingFor: 'approval' } : {}),
    })
    if (!enabled) expect(readPid()).not.toHaveProperty('status')
    await sessions.updateSessionBridgeId(null)
    expect(readPid()).toMatchObject({ bridgeSessionId: null, name: 'worker' })
  })

  test('failed publication leaves the previous record intact and the next update repairs a missed switch', async () => {
    const write = fs.writeFile
    using spy = spyOn(fs, 'writeFile')
    const failNextWrite = () => spy.mockImplementationOnce(async (path, _data, options) => {
      await write(path, '{', options)
      throw new Error('interrupted PID write')
    })
    failNextWrite()
    expect(await sessions.registerSession()).toBe(false)
    expect(await fs.readdir(directory)).toEqual([])
    expect(await sessions.registerSession()).toBe(true)
    const original = readPid()
    failNextWrite()
    await sessions.updateSessionName('interrupted')
    expect(readPid()).toEqual(original)
    const resumed = asSessionId(crypto.randomUUID())
    failNextWrite()
    state.switchSession(resumed)
    await sessions.updateSessionName('retry')
    expect(readPid()).toMatchObject({ sessionId: resumed, name: 'retry' })
    expect(await fs.readdir(directory)).toEqual([process.pid + '.json'])
  })

  test.each(['registration', 'update'])('cleanup during %s leaves no record or writer', async phase => {
    if (phase === 'update') expect(await sessions.registerSession()).toBe(true)
    using write = pauseWrite()
    const pending = phase === 'registration' ? sessions.registerSession() : sessions.updateSessionName('busy')
    await write.started
    const cleanup = runCleanupFunctions()
    const late = sessions.updateSessionBridgeId('late')
    write.resume()
    await Promise.all([pending, cleanup, late])
    if (phase === 'registration') expect(await pending).toBe(false)
    state.switchSession(asSessionId(crypto.randomUUID()))
    await sessions.updateSessionName('closed')
    expect(await fs.readdir(directory)).toEqual([])
  })

  test('--continue skips only live background writers when discovery is unavailable', async () => {
    const { loadConversationForResume } = await import('./conversationRecovery.js')
    const { sanitizePath } = await import('./sessionStoragePortable.js')
    const cwd = state.getOriginalCwd()
    const archive = join(home, '.claude', 'projects', sanitizePath(cwd))
    await fs.mkdir(archive, { recursive: true })
    await fs.mkdir(directory, { recursive: true })
    async function seed(content: string, time: number) {
      const sessionId = crypto.randomUUID()
      const path = join(archive, sessionId + '.jsonl')
      await fs.writeFile(path, JSON.stringify({
        sessionId, uuid: crypto.randomUUID(), parentUuid: null, isSidechain: false, cwd,
        timestamp: new Date(time * 1000).toISOString(), type: 'user', message: { role: 'user', content },
      }) + '\n')
      await fs.utimes(path, time, time)
      return sessionId
    }
    const previous = await seed('RESUMABLE_TRANSCRIPT', 1_730_000_000)
    const active = await seed('ACTIVE_TRANSCRIPT', 1_730_000_100)
    const resume = () => loadConversationForResume(undefined, undefined)
    state.switchSession(asSessionId(previous))
    expect(await sessions.registerSession()).toBe(true)
    state.switchSession(asSessionId(active))
    expect((await resume())?.sessionId).toBe(enabled ? previous : active)
    await runCleanupFunctions()
    expect((await resume())?.sessionId).toBe(active)

    const stale = join(directory, '2147483647.json')
    await fs.writeFile(stale, JSON.stringify({ pid: 2147483647, kind: 'daemon', sessionId: active }))
    await fs.writeFile(join(directory, '0.json'), JSON.stringify({ pid: 0, kind: 'bg', sessionId: previous }))
    await fs.writeFile(join(directory, 'notes.json'), 'incomplete')
    await fs.writeFile(pidFile, '{')
    expect((await resume())?.sessionId).toBe(active)
    await fs.writeFile(pidFile, JSON.stringify({ pid: process.ppid, kind: 'bg', sessionId: active }))
    expect((await resume())?.sessionId).toBe(active)
    for (const kind of ['interactive', 'bg', 'daemon', 'daemon-worker']) {
      await fs.writeFile(pidFile, JSON.stringify({ pid: process.pid, kind, sessionId: active }))
      const selected = await resume()
      const skip = enabled && kind !== 'interactive'
      expect(selected?.sessionId, kind).toBe(skip ? previous : active)
      if (skip) {
        expect(JSON.stringify(selected?.messages)).toContain('RESUMABLE_TRANSCRIPT')
        expect(JSON.stringify(selected?.messages)).not.toContain('ACTIVE_TRANSCRIPT')
      }
    }
    expect(await fs.readdir(directory)).toContain('2147483647.json')
    if (enabled) {
      await fs.unlink(join(archive, previous + '.jsonl'))
      expect(await resume()).toBeNull()
    }
  })
}
