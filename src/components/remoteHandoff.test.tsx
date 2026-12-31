import '../../preload.ts'
import { afterEach, beforeEach, expect, mock, spyOn, test, vi } from 'bun:test'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import * as bootstrap from '../bootstrap/state.js'
import { call as desktopCommand } from '../commands/desktop/desktop.js'
import { useTeleportResume } from '../hooks/useTeleportResume.js'
import { Text } from '../ink.js'
import reconciler from '../ink/reconciler.js'
import { renderSync } from '../ink/root.js'
import { DEFAULT_BINDINGS } from '../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../keybindings/KeybindingContext.js'
import { parseBindings } from '../keybindings/parser.js'
import * as analytics from '../services/analytics/index.js'
import * as ingress from '../services/api/sessionIngress.js'
import * as oauth from '../services/oauth/client.js'
import * as policies from '../services/policyLimits/index.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import * as auth from '../utils/auth.js'
import * as preconditions from '../utils/background/remote/preconditions.js'
import * as browser from '../utils/browser.js'
import * as config from '../utils/config.js'
import type { TeleportRemoteResponse } from '../utils/conversationRecovery.js'
import * as desktop from '../utils/desktopDeepLink.js'
import * as repository from '../utils/detectRepository.js'
import * as git from '../utils/git.js'
import * as shutdown from '../utils/gracefulShutdown.js'
import * as log from '../utils/log.js'
import * as storage from '../utils/sessionStorage.js'
import * as settings from '../utils/settings/settings.js'
import { withTimeout } from '../utils/sleep.js'
import * as teleport from '../utils/teleport.js'
import * as api from '../utils/teleport/api.js'
import * as login from './ConsoleOAuthFlow.js'
import * as spinner from './Spinner.js'
import { TeleportError } from './TeleportError.js'
import { TeleportResumeWrapper } from './TeleportResumeWrapper.js'

const noop = () => {}

beforeEach(() => {
  spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  spyOn(analytics, 'logEvent').mockImplementation(noop)
  spyOn(log, 'logError').mockImplementation(noop)
  spyOn(shutdown, 'gracefulShutdownSync').mockImplementation(noop)
  spyOn(shutdown, 'gracefulShutdown').mockResolvedValue(undefined)
  spyOn(spinner, 'Spinner').mockReturnValue(null)
})

afterEach(() => {
  vi.useRealTimers()
  mock.restore()
})

function terminal(child: React.ReactNode) {
  const store = createStore(getDefaultAppState())
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop })
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 32 })
  let frame = ''
  let change = Promise.withResolvers<void>()
  stdout.setEncoding('utf8')
  stdout.on('data', (text: string) => {
    const output = Bun.stripANSI(text).trim()
    if (!output) return
    frame = output
    change.resolve()
    change = Promise.withResolvers<void>()
  })
  const wrap = (node: React.ReactNode) => (
    <AppStoreContext.Provider value={store}>
      <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
        pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={noop}
        activeContexts={new Set()} registerActiveContext={noop} unregisterActiveContext={noop}
        handlerRegistryRef={{ current: new Map() }}>
        {node}
      </KeybindingProvider>
    </AppStoreContext.Provider>
  )
  const app = renderSync(wrap(child), { stdin, stdout, stderr: stdout, exitOnCtrlC: false, patchConsole: false })
  async function screen(label: string) {
    while (!frame.includes(label)) await change.promise
    return frame
  }
  return {
    render: (node: React.ReactNode) => app.rerender(wrap(node)),
    screen: (label: string) => withTimeout(screen(label), 2000, 'Missing frame for ' + label),
    async press(key: string) {
      reconciler.flushPassiveEffects()
      stdin.write(key)
      await setImmediate()
    },
    async [Symbol.asyncDispose]() {
      try {
        app.unmount()
        await app.waitUntilExit()
      } finally {
        stdin.destroy()
        stdout.destroy()
      }
    },
  }
}

function desktopIO() {
  const check = spyOn(desktop, 'getDesktopInstallStatus').mockResolvedValue({ status: 'ready', version: '2' })
  const flush = spyOn(storage, 'flushSessionStorage').mockResolvedValue(undefined)
  const open = spyOn(desktop, 'openCurrentSessionInDesktop').mockResolvedValue({ success: true })
  const download = spyOn(browser, 'openBrowser').mockResolvedValue(true)
  return { check, flush, open, download }
}

test('desktop download requires confirmation and never flushes an unavailable installation', async () => {
  const io = desktopIO()
  io.check.mockResolvedValueOnce({ status: 'not-installed' })
    .mockResolvedValueOnce({ status: 'version-too-old', version: '1.0' })
  const done = mock()
  {
    await using view = terminal(await desktopCommand(done))
    expect(await view.screen('Download now?')).toContain('not installed')
    await view.press('n')
    expect(done).toHaveBeenCalledWith(expect.stringContaining('desktop app is required'), { display: 'system' })
    expect(io.download).not.toHaveBeenCalled()
  }
  {
    await using view = terminal(await desktopCommand(done))
    expect(await view.screen('Download now?')).toContain('found v1.0')
    await view.press('Y')
    expect(io.download).toHaveBeenCalledTimes(1)
  }
  expect(done).toHaveBeenCalledTimes(2)
  expect(io.flush).not.toHaveBeenCalled()
  expect(io.open).not.toHaveBeenCalled()
  expect(shutdown.gracefulShutdown).not.toHaveBeenCalled()
})

test.each(['check', 'flush', 'open'] as const)('desktop %s failure stays dismissible without shutdown', async step => {
  const io = desktopIO()
  if (step === 'open') io.open.mockResolvedValue({ success: false, error: 'fixture failure' })
  else io[step].mockRejectedValue(new Error('fixture failure'))
  const done = mock()
  await using view = terminal(await desktopCommand(done))
  expect(await view.screen('fixture failure')).toContain('Press any key to continue')
  expect(done).not.toHaveBeenCalled()
  await view.press('x')
  expect(done.mock.calls).toEqual([['fixture failure', { display: 'system' }]])
  expect(io.open).toHaveBeenCalledTimes(step === 'open' ? 1 : 0)
  expect(shutdown.gracefulShutdown).not.toHaveBeenCalled()
})

test('a refreshed completion callback does not reopen the desktop session or finish twice', async () => {
  const io = desktopIO()
  const saved = Promise.withResolvers<void>()
  io.flush.mockReturnValue(saved.promise)
  const old = mock()
  const current = mock()
  await using view = terminal(await desktopCommand(old))
  await view.screen('Saving session')
  view.render(await desktopCommand(current))
  expect(io.open).not.toHaveBeenCalled()
  vi.useFakeTimers()
  saved.resolve()
  await view.screen('Opening in Claude Desktop')
  vi.advanceTimersByTime(500)
  expect(io.flush).toHaveBeenCalledTimes(1)
  expect(io.open).toHaveBeenCalledTimes(1)
  expect(old).not.toHaveBeenCalled()
  expect(current.mock.calls).toEqual([['Session transferred to Claude Desktop', { display: 'system' }]])
  expect(shutdown.gracefulShutdown).toHaveBeenCalledTimes(1)
  expect(shutdown.gracefulShutdown).toHaveBeenCalledWith(0, 'other')
})

test('closing the desktop command during a flush prevents a late open', async () => {
  const io = desktopIO()
  const saved = Promise.withResolvers<void>()
  io.flush.mockReturnValue(saved.promise)
  const done = mock()
  vi.useFakeTimers()
  {
    await using view = terminal(await desktopCommand(done))
    await view.screen('Saving session')
  }
  saved.resolve()
  await setImmediate()
  vi.advanceTimersByTime(500)
  expect(io.open).not.toHaveBeenCalled()
  expect(done).not.toHaveBeenCalled()
  expect(shutdown.gracefulShutdown).not.toHaveBeenCalled()
})

test('closing the desktop command releases the pending success notification', async () => {
  const io = desktopIO()
  const done = mock()
  vi.useFakeTimers()
  {
    await using view = terminal(await desktopCommand(done))
    await view.screen('Opening in Claude Desktop')
    expect(io.open).toHaveBeenCalledTimes(1)
  }
  vi.advanceTimersByTime(500)
  expect(done).not.toHaveBeenCalled()
  expect(shutdown.gracefulShutdown).not.toHaveBeenCalled()
})

function prerequisites() {
  const needsLogin = spyOn(preconditions, 'checkNeedsClaudeAiLogin').mockResolvedValue(false)
  const clean = spyOn(preconditions, 'checkIsGitClean').mockResolvedValue(true)
  const oauthFlow = spyOn(login, 'ConsoleOAuthFlow').mockReturnValue(<Text>fixture login</Text>)
  const files = spyOn(git, 'getFileStatus').mockResolvedValue({ tracked: ['changed.ts'], untracked: [] })
  const stash = spyOn(git, 'stashToCleanState').mockResolvedValue(true)
  return { needsLogin, clean, oauthFlow, files, stash }
}

test('exiting the login prompt cancels before authentication or stash', async () => {
  const io = prerequisites()
  io.needsLogin.mockResolvedValue(true)
  io.clean.mockResolvedValue(false)
  const complete = mock()
  await using view = terminal(<TeleportError onComplete={complete} />)
  await view.screen('Login with Claude account')
  await view.press('\x1b[B')
  await view.press('\r')
  expect(shutdown.gracefulShutdownSync).toHaveBeenCalledWith(0)
  expect(io.oauthFlow).not.toHaveBeenCalled()
  expect(io.files).not.toHaveBeenCalled()
  expect(io.stash).not.toHaveBeenCalled()
  expect(complete).not.toHaveBeenCalled()
})

test('login and stash completions recheck prerequisites in order', async () => {
  const io = prerequisites()
  io.needsLogin.mockResolvedValueOnce(true)
  io.clean.mockResolvedValueOnce(false).mockResolvedValueOnce(false)
  const finished = Promise.withResolvers<void>()
  const complete = mock(() => finished.resolve())
  await using view = terminal(<TeleportError onComplete={complete} />)
  await view.screen('Login with Claude account')
  await view.press('\r')
  await view.screen('fixture login')
  const flow = io.oauthFlow.mock.calls[0]?.[0]
  if (!flow) throw new Error('Missing login props')
  expect(flow).toMatchObject({ mode: 'login', forceLoginMethod: 'claudeai' })
  flow.onDone()
  expect(await view.screen('Stash changes and continue')).toContain('changed.ts')
  expect(complete).not.toHaveBeenCalled()
  await view.press('\r')
  await withTimeout(finished.promise, 2000, 'Stash did not complete the checks')
  expect(io.stash.mock.calls).toEqual([['Teleport auto-stash']])
  expect(io.needsLogin).toHaveBeenCalledTimes(3)
  expect(io.clean).toHaveBeenCalledTimes(3)
  expect(complete).toHaveBeenCalledTimes(1)
})

test('ignoring a dirty checkout still requires login and skips only the stash', async () => {
  const io = prerequisites()
  io.needsLogin.mockResolvedValueOnce(true)
  io.clean.mockResolvedValue(false)
  const finished = Promise.withResolvers<void>()
  const complete = mock(() => finished.resolve())
  await using view = terminal(
    <TeleportError onComplete={complete} errorsToIgnore={new Set(['needsGitStash'])} />,
  )
  await view.screen('Login with Claude account')
  expect(complete).not.toHaveBeenCalled()
  await view.press('\r')
  await view.screen('fixture login')
  const flow = io.oauthFlow.mock.calls[0]?.[0]
  if (!flow) throw new Error('Missing login props')
  flow.onDone()
  await withTimeout(finished.promise, 2000, 'Ignored stash blocked login completion')
  expect(complete).toHaveBeenCalledTimes(1)
  expect(io.stash).not.toHaveBeenCalled()
})

test('a superseded prerequisite check cannot complete a later login prompt', async () => {
  const io = prerequisites()
  const pending = Promise.withResolvers<boolean>()
  io.needsLogin.mockReturnValueOnce(pending.promise).mockResolvedValue(true)
  io.clean.mockResolvedValue(false)
  const old = mock()
  const current = mock()
  await using view = terminal(<TeleportError onComplete={old} errorsToIgnore={new Set(['needsGitStash'])} />)
  await setImmediate()
  expect(io.needsLogin).toHaveBeenCalledTimes(1)
  view.render(<TeleportError onComplete={current} />)
  await view.screen('Login with Claude account')
  pending.resolve(false)
  await setImmediate()
  expect(old).not.toHaveBeenCalled()
  expect(current).not.toHaveBeenCalled()
})

test('a failed prerequisite check does not grant access or leave an unhandled rejection', async () => {
  const io = prerequisites()
  const failure = new Error('prerequisites unavailable')
  io.clean.mockRejectedValue(failure)
  const complete = mock()
  await using view = terminal(<TeleportError onComplete={complete} />)
  expect(await view.screen('Unable to check teleport prerequisites')).toContain('Exit')
  expect(log.logError).toHaveBeenCalledWith(failure)
  await view.press('\r')
  expect(shutdown.gracefulShutdownSync).toHaveBeenCalledWith(0)
  expect(complete).not.toHaveBeenCalled()
  expect(io.oauthFlow).not.toHaveBeenCalled()
  expect(io.stash).not.toHaveBeenCalled()
})

const session: api.CodeSession = {
  id: 'fixture-session', title: 'Review fixtures', description: '', turns: [], status: 'idle',
  repo: { owner: { login: 'demo' }, name: 'project' },
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z',
}

function remoteIO() {
  prerequisites()
  const saved = spyOn(bootstrap, 'setTeleportedSessionInfo').mockImplementation(noop)
  const policy = spyOn(policies, 'isPolicyAllowed').mockReturnValue(true)
  const token = spyOn(auth, 'getClaudeAIOAuthTokens').mockReturnValue({
    accessToken: 'fixture', refreshToken: null, expiresAt: null,
    scopes: ['user:inference'], subscriptionType: null, rateLimitTier: null,
  })
  spyOn(oauth, 'getOrganizationUUID').mockResolvedValue('fixture-org')
  spyOn(repository, 'detectCurrentRepository').mockResolvedValue('demo/project')
  const checkout = spyOn(repository, 'detectCurrentRepositoryWithHost')
    .mockResolvedValue({ host: 'github.com', owner: 'demo', name: 'project' })
  const list = spyOn(api, 'fetchCodeSessionsFromSessionsAPI').mockResolvedValue([
    { ...session, id: 'other', title: 'Unrelated', repo: { owner: { login: 'demo' }, name: 'other' } },
    session,
  ])
  const fetch = spyOn(api, 'fetchSession').mockResolvedValue({
    type: 'session', id: session.id, title: session.title, session_status: 'idle', environment_id: 'fixture',
    created_at: session.created_at, updated_at: session.updated_at,
    session_context: {
      cwd: '/fixture', custom_system_prompt: null, append_system_prompt: null, model: null,
      sources: [{ type: 'git_repository', url: 'https://github.com/demo/project.git' }],
      outcomes: [{
        type: 'git_repository',
        git_info: { type: 'github', repo: 'demo/project', branches: ['fixture-branch'] },
      }],
    },
  })
  const events = spyOn(ingress, 'getTeleportEvents').mockResolvedValue([])
  const fallback = spyOn(ingress, 'getSessionLogsViaOAuth').mockResolvedValue([])
  return { saved, policy, token, checkout, list, fetch, events, fallback }
}

test('the session picker revalidates a changed checkout before reading logs and resumes on a match', async () => {
  const io = remoteIO()
  const finished = Promise.withResolvers<void>()
  const done = mock((_result: TeleportRemoteResponse) => finished.resolve())
  const picker = <TeleportResumeWrapper source="cliArg" onComplete={done} onCancel={mock()} />
  {
    await using view = terminal(picker)
    expect(await view.screen('Review fixtures')).not.toContain('Unrelated')
    io.checkout.mockResolvedValueOnce({ host: 'github.com', owner: 'demo', name: 'other' })
    await view.press('\r')
    expect(await view.screen('Failed to resume session')).toContain('This repo is demo/other')
    expect(io.events).not.toHaveBeenCalled()
    expect(io.fallback).not.toHaveBeenCalled()
    expect(io.saved).not.toHaveBeenCalled()
    expect(done).not.toHaveBeenCalled()
  }
  await using view = terminal(picker)
  await view.screen('Review fixtures')
  await view.press('\r')
  await withTimeout(finished.promise, 2000, 'Matching checkout did not resume')
  expect(io.policy).toHaveBeenCalledWith('allow_remote_sessions')
  expect(io.fetch.mock.calls).toEqual([[session.id], [session.id]])
  expect(io.events.mock.calls).toEqual([[session.id, 'fixture', 'fixture-org']])
  expect(io.fallback).not.toHaveBeenCalled()
  expect(io.saved.mock.calls).toEqual([[{ sessionId: session.id }]])
  expect(done.mock.calls).toEqual([[{ log: [], branch: 'fixture-branch' }]])
})

test('the picker reports each failure once to the current handler and can retry in the matching checkout', async () => {
  const io = remoteIO()
  const checkout = Promise.withResolvers<repository.ParsedRepository>()
  io.checkout.mockReturnValueOnce(checkout.promise)
  const finished = Promise.withResolvers<void>()
  const done = mock((_result: TeleportRemoteResponse) => finished.resolve())
  const props = { onComplete: done, onCancel: mock(), source: 'localCommand' as const }
  const old = mock()
  const current = mock<(message: string, formatted?: string) => void>()
  await using view = terminal(<TeleportResumeWrapper {...props} onError={old} />)
  await view.screen('Review fixtures')
  io.list.mockResolvedValue([{ ...session, title: 'Retry fixtures' }])
  await view.press('\r')
  await view.screen('Resuming session')
  view.render(<TeleportResumeWrapper {...props} onError={current} />)
  checkout.resolve({ host: 'github.com', owner: 'demo', name: 'other' })
  await view.screen('Retry fixtures')
  expect(old).not.toHaveBeenCalled()
  const mismatch = 'You must run claude --teleport fixture-session from a checkout of demo/project.\nThis repo is demo/other.'
  expect(current).toHaveBeenCalledTimes(1)
  expect(current).toHaveBeenCalledWith(mismatch, expect.any(String))
  expect(Bun.stripANSI(current.mock.calls[0]?.[1] ?? '')).toBe(mismatch + '\n')
  expect(io.events).not.toHaveBeenCalled()
  expect(io.saved).not.toHaveBeenCalled()

  const denied = Promise.withResolvers<void>()
  const retry = mock((_message: string, _formatted?: string) => denied.resolve())
  view.render(<TeleportResumeWrapper {...props} onError={retry} />)
  reconciler.flushPassiveEffects()
  expect(retry).not.toHaveBeenCalled()
  io.policy.mockReturnValueOnce(false)
  await view.press('\r')
  await withTimeout(denied.promise, 2000, 'Missing policy failure on retry')
  expect(retry.mock.calls).toEqual([["Remote sessions are disabled by your organization's policy.", undefined]])
  expect(io.fetch.mock.calls).toEqual([[session.id]])
  expect(io.events).not.toHaveBeenCalled()
  expect(io.saved).not.toHaveBeenCalled()
  expect(done).not.toHaveBeenCalled()

  await view.screen('Retry fixtures')
  await view.press('\r')
  await withTimeout(finished.promise, 2000, 'Retry after switching back did not resume')
  expect(io.fetch.mock.calls).toEqual([[session.id], [session.id]])
  expect(io.events.mock.calls).toEqual([[session.id, 'fixture', 'fixture-org']])
  expect(io.fallback).not.toHaveBeenCalled()
  expect(io.saved.mock.calls).toEqual([[{ sessionId: session.id }]])
  expect(done.mock.calls).toEqual([[{ log: [], branch: 'fixture-branch' }]])
  expect(current).toHaveBeenCalledTimes(1)
  expect(retry).toHaveBeenCalledTimes(1)
  expect(props.onCancel).not.toHaveBeenCalled()
})

test.each(['Esc', 'Ctrl+C'])('removing onError keeps the inline CLI error cancellable with %s', async key => {
  const io = remoteIO()
  const checkout = Promise.withResolvers<repository.ParsedRepository>()
  io.checkout.mockReturnValueOnce(checkout.promise)
  const cancelled = Promise.withResolvers<void>()
  const props = { onComplete: mock(), onCancel: mock(() => cancelled.resolve()), source: 'cliArg' as const }
  const failed = mock()
  await using view = terminal(<TeleportResumeWrapper {...props} onError={failed} />)
  await view.screen('Review fixtures')
  await view.press('\r')
  await view.screen('Resuming session')
  view.render(<TeleportResumeWrapper {...props} />)
  checkout.resolve({ host: 'github.com', owner: 'demo', name: 'other' })
  const frame = await view.screen('Failed to resume session')
  expect(frame).toContain('This repo is demo/other.')
  expect(frame).toContain('Press Esc to cancel')
  await view.press(key === 'Esc' ? '\x1b' : '\x03')
  await withTimeout(cancelled.promise, 2000, 'Inline error ignored ' + key)
  expect(props.onCancel).toHaveBeenCalledTimes(1)
  view.render(<TeleportResumeWrapper {...props} onError={failed} />)
  reconciler.flushPassiveEffects()
  expect(failed).not.toHaveBeenCalled()
  expect(props.onComplete).not.toHaveBeenCalled()
  expect(io.events).not.toHaveBeenCalled()
  expect(io.saved).not.toHaveBeenCalled()
})

test.each(['success', 'failure'])('closing the picker before a late %s suppresses both callbacks', async status => {
  const io = remoteIO()
  const logs = Promise.withResolvers<Awaited<ReturnType<typeof ingress.getTeleportEvents>>>()
  io.events.mockReturnValueOnce(logs.promise)
  const done = mock()
  const failed = mock()
  await using view = terminal(
    <TeleportResumeWrapper source="localCommand" onComplete={done} onCancel={mock()} onError={failed} />,
  )
  await view.screen('Review fixtures')
  await view.press('\r')
  await view.screen('Resuming session')
  expect(io.events.mock.calls).toEqual([[session.id, 'fixture', 'fixture-org']])
  view.render(null)
  if (status === 'success') logs.resolve([])
  else logs.reject(new Error('late log failure'))
  await setImmediate()
  expect(done).not.toHaveBeenCalled()
  expect(failed).not.toHaveBeenCalled()
  expect(io.saved).not.toHaveBeenCalled()
  expect(io.fallback).not.toHaveBeenCalled()
})

test('a policy denial and a missing login never request a session or mark it resumed', async () => {
  const io = remoteIO()
  io.policy.mockReturnValue(false)
  let state!: ReturnType<typeof useTeleportResume>
  function Probe() {
    state = useTeleportResume('localCommand')
    return <Text>{state.error?.message}</Text>
  }
  await using view = terminal(<Probe />)
  expect(await state.resumeSession(session)).toBeNull()
  await view.screen('disabled by your organization')
  expect(state.error).toMatchObject({ isOperationError: false })
  expect(io.token).not.toHaveBeenCalled()
  io.policy.mockReturnValue(true)
  io.token.mockReturnValue(null)
  expect(await state.resumeSession(session)).toBeNull()
  await view.screen('/login')
  expect(state.error).toMatchObject({ isOperationError: true, formattedMessage: expect.stringContaining('/login') })
  expect(state.isResuming).toBe(false)
  reconciler.flushSyncFromReconciler(state.clearError)
  expect(state.error).toBeNull()
  expect(io.fetch).not.toHaveBeenCalled()
  expect(io.saved).not.toHaveBeenCalled()
})

test.each(['success', 'failure'])('late resume %s cannot replace the selected session or survive unmount', async status => {
  const saved = spyOn(bootstrap, 'setTeleportedSessionInfo').mockImplementation(noop)
  const first = Promise.withResolvers<TeleportRemoteResponse>()
  const last = Promise.withResolvers<TeleportRemoteResponse>()
  const resume = spyOn(teleport, 'teleportResumeCodeSession')
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ log: [], branch: 'current' })
    .mockReturnValue(last.promise)
  let state!: ReturnType<typeof useTeleportResume>
  function Probe() {
    state = useTeleportResume('localCommand')
    return <Text>{state.isResuming ? 'pending' : state.selectedSession?.id}</Text>
  }
  await using view = terminal(<Probe />)
  const old = state.resumeSession(session)
  const current = { ...session, id: 'current' }
  expect(await state.resumeSession(current)).toEqual({ log: [], branch: 'current' })
  if (status === 'success') first.resolve({ log: [], branch: 'stale' })
  else first.reject(new Error('stale failure'))
  expect(await old).toBeNull()
  await view.screen('current')
  expect(state.selectedSession).toBe(current)
  expect(state.isResuming).toBe(false)
  expect(state.error).toBeNull()
  const closing = state.resumeSession({ ...session, id: 'closing' })
  view.render(null)
  last.resolve({ log: [] })
  expect(await closing).toBeNull()
  expect(resume.mock.calls).toEqual([[session.id], ['current'], ['closing']])
  expect(saved.mock.calls).toEqual([[{ sessionId: 'current' }]])
})
