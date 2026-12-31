import '../../../preload.ts'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import * as execa from 'execa'
import React from 'react'
import { LegacyRoot } from 'react-reconciler/constants.js'
import { CODE_REVIEW_PLUGIN_WORKFLOW_CONTENT, WORKFLOW_CONTENT } from '../../constants/github-app.js'
import StdinContext from '../../ink/components/StdinContext.js'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import { createNode, type DOMNode } from '../../ink/dom.js'
import { EventEmitter } from '../../ink/events/emitter.js'
import { InputEvent } from '../../ink/events/input-event.js'
import { FocusManager } from '../../ink/focus.js'
import { INITIAL_STATE, parseMultipleKeypresses } from '../../ink/parse-keypress.js'
import reconciler from '../../ink/reconciler.js'
import { renderSync } from '../../ink/root.js'
import { DEFAULT_BINDINGS } from '../../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../../keybindings/KeybindingContext.js'
import { parseBindings } from '../../keybindings/parser.js'
import * as analytics from '../../services/analytics/index.js'
import { OAuthService } from '../../services/oauth/index.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import * as auth from '../../utils/auth.js'
import * as browser from '../../utils/browser.js'
import * as config from '../../utils/config.js'
import * as exec from '../../utils/execFileNoThrow.js'
import * as git from '../../utils/git.js'
import * as storage from '../../utils/secureStorage/index.js'
import * as settings from '../../utils/settings/settings.js'
import { call } from './install-github-app.js'
import * as setup from './setupGitHubActions.js'
import type { Workflow } from './types.js'

const originalExeca = { ...execa }
const setupGitHubActions = setup.setupGitHubActions
const noop = () => {}
let unmount: (() => void) | undefined

afterEach(() => {
  try {
    unmount?.()
  } finally {
    unmount = undefined
    mock.restore()
    mock.module('execa', () => originalExeca)
  }
})

function text(node: DOMNode): string {
  return node.nodeName === '#text' ? node.nodeValue : node.childNodes.map(text).join('')
}

function mockGitHubCLI(
  status: { exitCode: number; stdout: string },
  version = Promise.resolve({ exitCode: 0, stdout: 'gh fixture' }),
) {
  const probes = mock(async (command: string, _options: execa.Options) => {
    if (command === 'gh --version') return version
    if (command === 'gh auth status -a') return status
    throw new Error('Unexpected child process')
  })
  mock.module('execa', () => ({ ...originalExeca, execa: probes }))
  return probes
}

test('installation writes each selected workflow once in template order', async () => {
  spyOn(analytics, 'logEvent').mockImplementation(noop)
  spyOn(config, 'saveGlobalConfig').mockImplementation(noop)
  const open = spyOn(browser, 'openBrowser').mockResolvedValue(true)
  const gh = spyOn(exec, 'execFileNoThrow').mockImplementation(async (file, args) => {
    expect(file).toBe('gh')
    expect(args[0]).toBe('api')
    switch (args.at(-1)) {
      case '.id': return { code: 0, stdout: '42', stderr: '' }
      case '.default_branch': return { code: 0, stdout: 'main', stderr: '' }
      case '.object.sha': return { code: 0, stdout: 'a'.repeat(40), stderr: '' }
      case '.sha': return { code: 1, stdout: '', stderr: 'not found' }
    }
    if (args[2] === 'POST' || args[2] === 'PUT') return { code: 0, stdout: '', stderr: '' }
    throw new Error('Unexpected gh command')
  })
  await setupGitHubActions('fixture/repo', null, 'ANTHROPIC_API_KEY', noop, false,
    ['claude-review', 'claude', 'claude-review'], 'api_key')
  const writes = gh.mock.calls.filter(([, args]) => args[2] === 'PUT')
  expect(writes.map(([, args]) => args[3])).toEqual([
    'repos/fixture/repo/contents/.github/workflows/claude.yml',
    'repos/fixture/repo/contents/.github/workflows/claude-code-review.yml',
  ])
  expect(writes.map(([, args]) => args.find(arg => arg.startsWith('content=')))).toEqual([
    'content=' + Buffer.from(WORKFLOW_CONTENT).toString('base64'),
    'content=' + Buffer.from(CODE_REVIEW_PLUGIN_WORKFLOW_CONTENT).toString('base64'),
  ])
  expect(open).toHaveBeenCalledTimes(1)
})

test('repository selection waits for a valid repository before checking it with gh', async () => {
  mockGitHubCLI({ exitCode: 0, stdout: '' })
  spyOn(analytics, 'logEvent').mockImplementation(noop)
  spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  spyOn(settings, 'getSettingsWithErrors').mockReturnValue({ settings: {}, errors: [] })
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  spyOn(settings, 'getSettingsForSource').mockReturnValue({})
  spyOn(auth, 'getAnthropicApiKey').mockReturnValue(null)
  spyOn(auth, 'isAnthropicAuthEnabled').mockReturnValue(false)
  spyOn(git, 'getGithubRepo').mockResolvedValue(null)
  const open = spyOn(browser, 'openBrowser').mockResolvedValue(true)
  const checks = spyOn(exec, 'execFileNoThrow').mockResolvedValue({ code: 0, stdout: 'true', stderr: '' })

  const input = Object.assign(new PassThrough(), { isTTY: true, ref: noop, unref: noop, setRawMode: noop })
  const output = Object.assign(new PassThrough(), { columns: 120, rows: 32, isTTY: false })
  let frame = ''
  output.setEncoding('utf8')
  output.on('data', chunk => {
    const text = Bun.stripANSI(chunk).trim()
    if (text) frame = text
  })
  async function screen(label: string) {
    const deadline = Date.now() + 1500
    while (!frame.includes(label) && Date.now() < deadline) await Bun.sleep(10)
    expect(frame).toContain(label)
    reconciler.flushPassiveEffects()
  }

  let app: ReturnType<typeof renderSync> | undefined
  try {
    const store = createStore(getDefaultAppState())
    app = renderSync(<AppStoreContext.Provider value={store}>{await call(noop)}</AppStoreContext.Provider>, {
      stdin: input,
      stdout: output,
      stderr: output,
      exitOnCtrlC: false,
      patchConsole: false,
    })
    await screen('Select GitHub repository')
    input.write('\x1b[200~https://github.com/My-Team/\x1b[201~')
    await screen('github.com/My-Team/')
    input.write('\r')
    await screen('Enter a repository as owner/repo')
    expect(checks).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    input.write('\x1b[200~project.v2.git\x1b[201~')
    await screen('My-Team/project.v2.git')
    expect(frame).not.toContain('Enter a repository as owner/repo')
    input.write('\r')
    await screen('Please install the app for repository: My-Team/project.v2')
    expect(checks.mock.calls.map(([, args]) => args[1])).toEqual([
      'repos/My-Team/project.v2',
      'repos/My-Team/project.v2/contents/.github/workflows/claude.yml',
    ])
    expect(open).toHaveBeenCalledTimes(1)
  } finally {
    try {
      app?.unmount()
      await app?.waitUntilExit()
    } finally {
      input.destroy()
      output.destroy()
    }
  }
})

async function mount({
  key = '', workflow = false, secret = false, oauth = true,
  status = { exitCode: 0, stdout: 'Logged in' },
  version = Promise.resolve({ exitCode: 0, stdout: 'gh fixture' }),
} = {}) {
  const probes = mockGitHubCLI(status, version)
  spyOn(analytics, 'logEvent').mockImplementation(noop)
  spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  spyOn(settings, 'getSettingsWithErrors').mockReturnValue({ settings: {}, errors: [] })
  spyOn(settings, 'getInitialSettings').mockReturnValue({ prefersReducedMotion: true })
  spyOn(auth, 'getAnthropicApiKey').mockReturnValue(key || null)
  spyOn(auth, 'isAnthropicAuthEnabled').mockReturnValue(oauth)
  spyOn(git, 'getGithubRepo').mockResolvedValue('fixture/repo')
  spyOn(browser, 'openBrowser').mockResolvedValue(true)
  const gh = spyOn(exec, 'execFileNoThrow').mockImplementation(async (file, args) => {
    expect(file).toBe('gh')
    if (args.at(-1) === '.permissions.admin') return { code: 0, stdout: 'true', stderr: '' }
    if (args.at(-1) === '.sha') return { code: workflow ? 0 : 1, stdout: '', stderr: '' }
    if (args[0] === 'secret' && args[1] === 'list') {
      return { code: 0, stdout: secret ? 'ANTHROPIC_API_KEY\t2026-01-01' : '', stderr: '' }
    }
    throw new Error('Unexpected gh command')
  })
  const credentials = spyOn(storage, 'getSecureStorage').mockImplementation(() => {
    throw new Error('The wizard must preserve the current login')
  })
  const login = spyOn(OAuthService.prototype, 'startOAuthFlow').mockResolvedValue({
    accessToken: 'fixture-token', refreshToken: null, expiresAt: null,
    scopes: ['user:inference'], subscriptionType: null, rateLimitTier: null,
  })
  const install = spyOn(setup, 'setupGitHubActions').mockResolvedValue(undefined)
  function submission() {
    expect(install).toHaveBeenCalledTimes(1)
    const [repo, credential, secretName, progress, skipWorkflow, workflows, authType, context] =
      install.mock.calls[0]
    expect(progress).toBeFunction()
    return { repo, credential, secretName, skipWorkflow, workflows, authType, context }
  }
  const done = mock((_message?: string) => {})
  const input = new EventEmitter()
  const stdin = {
    stdin: process.stdin, internal_eventEmitter: input, internal_querier: null,
    internal_exitOnCtrlC: false, setRawMode: noop, isRawModeSupported: false,
  }
  const root = createNode('ink-root')
  root.focusManager = new FocusManager(() => false)
  let error: unknown
  const fail = (cause: unknown) => { error = cause }
  const container = reconciler.createContainer(
    root, LegacyRoot, null, false, null, 'github-app', fail, fail, fail, noop, null,
  )
  function render(node: React.ReactNode) {
    reconciler.updateContainerSync(node, container, null, noop)
    reconciler.flushSyncWork()
  }
  unmount = () => render(null)
  render(
    <TerminalSizeContext.Provider value={{ columns: 120, rows: 48 }}>
      <StdinContext.Provider value={stdin}>
        <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
          pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={noop}
          activeContexts={new Set()} registerActiveContext={noop} unregisterActiveContext={noop}
          handlerRegistryRef={{ current: new Map() }}>
          <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
            {await call(done)}
          </AppStoreContext.Provider>
        </KeybindingProvider>
      </StdinContext.Provider>
    </TerminalSizeContext.Provider>,
  )
  async function screen(label: string) {
    const deadline = Date.now() + 2000
    while (!error && !text(root).includes(label) && Date.now() < deadline) await Bun.sleep(5)
    if (error) throw error
    expect(text(root)).toContain(label)
  }
  async function press(sequence: string) {
    const [keys] = parseMultipleKeypresses(INITIAL_STATE, sequence)
    // Ink dispatches all keys from one read before flushing React updates.
    reconciler.flushPassiveEffects()
    reconciler.discreteUpdates(() => {
      for (const key of keys) {
        if (key.kind !== 'key') throw new Error('Expected terminal key')
        input.emit('input', new InputEvent(key))
      }
    }, undefined, undefined, undefined, undefined)
    reconciler.flushSyncWork()
    await Bun.sleep(1)
    if (error) throw error
  }
  return { press, screen, install, submission, login, credentials, done, gh, probes }
}

async function wizard(options: Parameters<typeof mount>[0] = {}) {
  const view = await mount(options)
  const { press, screen } = view
  await screen('Select GitHub repository')
  await press('\r')
  await screen('Install the Claude GitHub App')
  await press('\r')
  await screen(options.workflow ? 'Existing Workflow Found' : 'Select GitHub workflows to install')
  return view
}

test('leaving the CLI probe before version returns prevents further account checks', async () => {
  const version = Promise.withResolvers<{ exitCode: number; stdout: string }>()
  const { probes, screen } = await mount({ version: version.promise })
  await screen('Checking GitHub CLI installation')
  expect(probes.mock.calls).toEqual([['gh --version', expect.anything()]])
  unmount?.()
  version.resolve({ exitCode: 0, stdout: 'gh fixture' })
  await setImmediate()
  expect(probes).toHaveBeenCalledTimes(1)
  expect(git.getGithubRepo).not.toHaveBeenCalled()
})

test('leaving the repository warning cancels the queued browser launch', async () => {
  const { press, screen, gh } = await mount()
  await screen('Select GitHub repository')
  gh.mockResolvedValueOnce({ code: 0, stdout: 'false', stderr: '' })
  await press('\r')
  await screen('Admin permissions required')
  const confirming = press('\r')
  unmount?.()
  await confirming
  expect(browser.openBrowser).not.toHaveBeenCalled()
})

test('explicit missing scopes block setup and show refresh instructions', async () => {
  const { screen, install } = await mount({ status: { exitCode: 0, stdout: 'Token scopes: repo' } })
  await screen('GitHub CLI is missing required permissions: workflow.')
  await screen('gh auth refresh')
  expect(install).not.toHaveBeenCalled()
})

test('a GitHub CLI authentication warning renders its recovery instructions', async () => {
  const { screen, press, gh, install } = await mount({ status: { exitCode: 1, stdout: '' } })
  await screen('GitHub CLI not authenticated')
  await screen('Run: gh auth login')
  await press('\r')
  await screen('Select GitHub repository')
  expect(gh).not.toHaveBeenCalled()
  expect(browser.openBrowser).not.toHaveBeenCalled()
  expect(install).not.toHaveBeenCalled()

  gh.mockResolvedValueOnce({ code: 0, stdout: 'false', stderr: '' })
  await press('\r')
  await screen('Admin permissions required')
  expect(browser.openBrowser).not.toHaveBeenCalled()
  await press('\r')
  await screen('Install the Claude GitHub App')
  expect(browser.openBrowser).toHaveBeenCalledTimes(1)
})

test('a stale repository check cannot replace the new target or open the installer twice', async () => {
  const { press, screen, gh, submission } = await mount({ key: 'fixture-key' })
  await screen('Select GitHub repository')
  const pending = Promise.withResolvers<void>()
  gh.mockImplementationOnce(async () => {
    await pending.promise
    return { code: 0, stdout: 'true', stderr: '' }
  })
  try {
    await press('\r')
    await press('\x1b[B')
    await press('other/repo')
    await press('\r')
    await screen('Install the Claude GitHub App')
    pending.resolve()
    await setImmediate()
    await press('\r')
    await screen('Select GitHub workflows to install')
    await press('\r')
    await screen('Success')
    expect(submission().repo).toBe('other/repo')
    expect(browser.openBrowser).toHaveBeenCalledTimes(1)
  } finally {
    pending.resolve()
  }
})

test('a local key uses only the workflow confirmed in the dialog', async () => {
  const { press, screen, install, submission, login } = await wizard({ key: 'fixture-key' })
  await press(' ')
  await press('\x1b[B')
  await press(' ')
  await press('\r')
  await screen('You must select at least one workflow')
  expect(install).not.toHaveBeenCalled()
  await press(' ')
  await press('\r')
  await screen('Success')
  expect(submission()).toEqual({
    repo: 'fixture/repo', credential: 'fixture-key', secretName: 'ANTHROPIC_API_KEY',
    skipWorkflow: false, workflows: ['claude-review'], authType: 'api_key',
    context: { useCurrentRepo: true, workflowExists: false, secretExists: false },
  })
  expect(login).not.toHaveBeenCalled()
})

test('skip with a local key configures only the secret', async () => {
  const { press, screen, submission } = await wizard({ key: 'fixture-key', workflow: true })
  await press('\x1b[B')
  await press('\r')
  await screen('Your workflow file was kept unchanged')
  expect(submission()).toMatchObject({ skipWorkflow: true, credential: 'fixture-key' })
})

test('moving to Skip invalidates a pending update before the next confirmation', async () => {
  const { press, gh, install, screen, submission } = await wizard({ key: 'fixture-key', workflow: true })
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof exec.execFileNoThrow>>>()
  gh.mockImplementationOnce(() => pending.promise)
  await press('\r')
  expect(gh.mock.calls.at(-1)?.[1].slice(0, 2)).toEqual(['secret', 'list'])
  await press('\x1b[B')
  pending.resolve({ code: 0, stdout: '', stderr: '' })
  await setImmediate()
  expect(install).not.toHaveBeenCalled()
  await press('\r')
  await screen('Success')
  expect(submission().skipWorkflow).toBe(true)
})

test('repeated Enter shares one pending secret lookup and starts setup once', async () => {
  const { press, gh, install, screen, submission } = await wizard({ key: 'fixture-key' })
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof exec.execFileNoThrow>>>()
  gh.mockImplementationOnce(() => pending.promise)
  await press('\r')
  await press('\r')
  pending.resolve({ code: 0, stdout: '', stderr: '' })
  expect(gh.mock.calls.filter(([, args]) => args[0] === 'secret')).toHaveLength(1)
  expect(install).not.toHaveBeenCalled()
  await screen('Success')
  expect(submission().credential).toBe('fixture-key')
})

test('numeric Skip supersedes a pending update even without a navigation key', async () => {
  const { press, gh, screen, submission } = await wizard({ key: 'fixture-key', workflow: true })
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof exec.execFileNoThrow>>>()
  gh.mockImplementationOnce(() => pending.promise)
  await press('\r')
  await press('2')
  pending.resolve({ code: 0, stdout: 'ANTHROPIC_API_KEY', stderr: '' })
  await screen('Success')
  expect(submission().skipWorkflow).toBe(true)
})

test('a late workflow update check cannot replace a confirmed skip', async () => {
  const { press, screen, gh, install, submission } = await wizard({
    key: 'fixture-key', workflow: true, secret: true,
  })
  const first = Promise.withResolvers<Awaited<ReturnType<typeof exec.execFileNoThrow>>>()
  const listed = { code: 0, stdout: 'ANTHROPIC_API_KEY\t2026-01-01', stderr: '' }
  gh.mockImplementationOnce(() => first.promise)
  try {
    await press('\r')
    await press('\x1b[B')
    await press('\r')
    await screen('Setup API key secret')
    first.resolve(listed)
    await setImmediate()
    reconciler.flushSyncWork()

    // Run the real installer against a read-only GitHub CLI fixture.
    install.mockImplementationOnce(setupGitHubActions)
    using save = spyOn(config, 'saveGlobalConfig').mockImplementation(noop)
    gh.mockClear()
    gh.mockImplementation(async (file, args) => {
      expect(file).toBe('gh')
      switch (args.at(-1)) {
        case '.id': return { code: 0, stdout: '42', stderr: '' }
        case '.default_branch': return { code: 0, stdout: 'main', stderr: '' }
        case '.object.sha': return { code: 0, stdout: 'a'.repeat(40), stderr: '' }
        default: throw new Error('Unexpected repository write')
      }
    })
    await press('\r')
    expect(submission()).toMatchObject({ skipWorkflow: true, credential: null })
    await screen('Your workflow file was kept unchanged')
    expect(gh.mock.calls.map(([, args]) => args.at(-1))).toEqual(['.id', '.default_branch', '.object.sha'])
    expect(save).toHaveBeenCalledTimes(1)
  } finally {
    first.resolve(listed)
  }
})

test('exiting the existing workflow prompt cancels before setup', async () => {
  const { press, done, install, login } = await wizard({ key: 'fixture-key', workflow: true })
  await press('\x1b[B')
  await press('\x1b[B')
  await press('\r')
  expect(done).toHaveBeenCalledWith('Installation cancelled by user')
  expect(install).not.toHaveBeenCalled()
  expect(login).not.toHaveBeenCalled()
})

test.each(['exit', 'unmount'])('a pending check cannot install after %s', async action => {
  const { press, gh, install, done, login } = await wizard({ key: 'fixture-key', workflow: true })
  const pending = Promise.withResolvers<void>()
  gh.mockImplementationOnce(async () => {
    await pending.promise
    return { code: 0, stdout: '', stderr: '' }
  })
  try {
    await press('\r')
    expect(gh.mock.calls.at(-1)?.[1].slice(0, 2)).toEqual(['secret', 'list'])
    if (action === 'exit') {
      await press('3')
      expect(done).toHaveBeenCalledWith('Installation cancelled by user')
    } else {
      unmount?.()
    }
    pending.resolve()
    await setImmediate()
    expect(install).not.toHaveBeenCalled()
    expect(login).not.toHaveBeenCalled()
  } finally {
    pending.resolve()
  }
})

test('an unreadable existing configuration never reaches workflow setup', async () => {
  const { press, gh, install, screen } = await wizard({ key: 'fixture-key', workflow: true })
  gh.mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'read failed' })
  await press('\r')
  expect(gh.mock.calls.at(-1)?.[1].slice(0, 2)).toEqual(['secret', 'list'])
  expect(install).not.toHaveBeenCalled()
  await screen('Could not check existing repository secrets')
})

test('a case-insensitive existing secret name without metadata still requires a choice', async () => {
  const { press, gh, install, screen } = await wizard({ key: 'fixture-key' })
  gh.mockResolvedValueOnce({ code: 0, stdout: 'anthropic_api_key\n', stderr: '' })
  await press('\r')
  expect(install).not.toHaveBeenCalled()
  await screen('Setup API key secret')
})

test('two confirmations in one terminal read start only one installation', async () => {
  const { press, screen, submission } = await wizard({ key: 'fixture-key', secret: true })
  await press('\r')
  await screen('Setup API key secret')
  await press('\x1b[13u\x1b[13u')
  await screen('Success')
  expect(submission().credential).toBeNull()
})

test.each<[string, string, Workflow[]]>([
  ['Escape', '\x1b[27u', ['claude', 'claude-review']],
  ['cancel binding', 'n', ['claude', 'claude-review']],
  ['Space', ' ', ['claude-review']],
  ['full-width Space', '\u3000', ['claude-review']],
])('%s invalidates an in-flight workflow selection before a new confirmation', async (_, key, workflows) => {
  const { press, screen, gh, install, submission } = await wizard({ key: 'fixture-key' })
  const pending = Promise.withResolvers<void>()
  gh.mockImplementationOnce(async () => {
    await pending.promise
    return { code: 0, stdout: '', stderr: '' }
  })
  try {
    await press('\r')
    expect(gh.mock.calls.at(-1)?.[1].slice(0, 2)).toEqual(['secret', 'list'])
    await press(key)
    pending.resolve()
    await setImmediate()
    expect(install).not.toHaveBeenCalled()
    await press('\r')
    await screen('Success')
    expect(submission().workflows).toEqual(workflows)
  } finally {
    pending.resolve()
  }
})

test('editing the submitted draft invalidates its pending lookup until the next confirmation', async () => {
  const { press, screen, gh, install, submission } = await wizard({ oauth: false })
  await press('\r')
  await screen('Enter a new API key')
  const pending = Promise.withResolvers<void>()
  gh.mockImplementationOnce(async () => {
    await pending.promise
    return { code: 0, stdout: '', stderr: '' }
  })
  try {
    await press('fixture')
    await press('\r')
    await press('-edited')
    pending.resolve()
    await setImmediate()
    expect(install).not.toHaveBeenCalled()
    await press('\r')
    await screen('Success')
    expect(submission().credential).toBe('fixture-edited')
  } finally {
    pending.resolve()
  }
})

test('updating with the repository secret keeps the local key out of setup', async () => {
  const { press, screen, submission } = await wizard({ key: 'fixture-key', workflow: true, secret: true })
  await press('\r')
  await screen('Setup API key secret')
  await press('\r')
  await screen('Using existing ANTHROPIC_API_KEY secret')
  expect(submission()).toMatchObject({
    credential: null, skipWorkflow: false, secretName: 'ANTHROPIC_API_KEY',
    context: { secretExists: true, workflowExists: true },
  })
})

test('choosing a different secret name keeps the selected local key', async () => {
  const { press, screen, install, submission } = await wizard({ key: 'fixture-key', secret: true })
  await press('\r')
  await screen('Setup API key secret')
  await press('\x1b[B')
  await screen('Enter new secret name')
  await press('\r')
  expect(install).not.toHaveBeenCalled()
  await screen('Enter a different, unused secret name.')
  await press('MY_KEY')
  await press('\r')
  await screen('Success')
  expect(submission()).toMatchObject({ credential: 'fixture-key', secretName: 'MY_KEY' })
})

test.each(['anthropic_api_key', 'other_key'])('a custom secret cannot overwrite %s', async name => {
  const { press, screen, gh, install } = await wizard({ key: 'fixture-key', secret: true })
  gh.mockResolvedValueOnce({ code: 0, stdout: 'ANTHROPIC_API_KEY\t2026-01-01\nOTHER_KEY', stderr: '' })
  await press('\r')
  await screen('Setup API key secret')
  await press('\x1b[B')
  await screen('Enter new secret name')
  await press(name)
  await press('\r')
  expect(install).not.toHaveBeenCalled()
  await screen('Enter new secret name')
  await screen('Enter a different, unused secret name.')
})

test('without OAuth or a local key, submitting a blank API key stops setup', async () => {
  const { press, screen, install, login } = await wizard({ oauth: false })
  await press('\r')
  await screen('Enter a new API key')
  await press('\r')
  await screen('API key is required')
  expect(install).not.toHaveBeenCalled()
  expect(login).not.toHaveBeenCalled()
})

test('a manually entered key reaches creation once and a setup failure is shown', async () => {
  const { press, screen, install, submission } = await wizard({ oauth: false })
  const creation = Promise.withResolvers<void>()
  install.mockImplementationOnce(async (_repo, _key, _name, progress) => {
    progress()
    await creation.promise
  })
  try {
    await press('\r')
    await screen('Enter a new API key')
    await press('new-key')
    await press('\r')
    await screen('Creating branch…')
    creation.reject(new Error('Fixture setup failed'))
    await screen('Error: Fixture setup failed')
    expect(submission().credential).toBe('new-key')
  } finally {
    creation.resolve()
  }
})

test('inference-only OAuth uses its own secret and preserves the existing login', async () => {
  const { press, screen, submission, login, credentials } = await wizard()
  await press('\r')
  await screen('Choose API key')
  await press('\r')
  await screen('Success')
  expect(login).toHaveBeenCalledTimes(1)
  expect(login.mock.calls[0]?.[1]).toMatchObject({ inferenceOnly: true, loginWithClaudeAi: true })
  expect(credentials).not.toHaveBeenCalled()
  expect(submission()).toEqual({
    repo: 'fixture/repo', credential: 'fixture-token', secretName: 'CLAUDE_CODE_OAUTH_TOKEN',
    skipWorkflow: false, workflows: ['claude', 'claude-review'], authType: 'oauth_token',
    context: { useCurrentRepo: true, workflowExists: false, secretExists: false },
  })
})
