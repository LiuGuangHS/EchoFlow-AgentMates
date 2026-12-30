import '../../../preload.ts'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import * as execa from 'execa'
import React from 'react'
import reconciler from '../../ink/reconciler.js'
import { renderSync } from '../../ink/root.js'
import { DEFAULT_BINDINGS } from '../../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../../keybindings/KeybindingContext.js'
import { parseBindings } from '../../keybindings/parser.js'
import * as analytics from '../../services/analytics/index.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import * as browser from '../../utils/browser.js'
import * as config from '../../utils/config.js'
import * as github from '../../utils/github/ghAuthStatus.js'
import * as settings from '../../utils/settings/settings.js'
import { withTimeout } from '../../utils/sleep.js'
import * as api from './api.js'
import { call } from './remote-setup.js'

const originalExeca = { ...execa }
const codeUrl = 'https://fixture.invalid/code'
const token = 'fixture-github-credential'
type UploadResult = Awaited<ReturnType<typeof api.importGithubToken>>

afterEach(() => {
  mock.restore()
  mock.module('execa', () => originalExeca)
})

async function runSetup({
  signedIn = true,
  ghStatus = 'authenticated',
  stdout = `  ${token}\n`,
  action,
  environmentCreated = true,
  browserOpened = true,
}: {
  signedIn?: boolean
  ghStatus?: github.GhAuthStatus
  stdout?: string
  action?: 'cancel' | 'escape' | UploadResult
  environmentCreated?: boolean
  browserOpened?: boolean
}) {
  spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  spyOn(settings, 'getInitialSettings').mockReturnValue({ prefersReducedMotion: true })
  const log = spyOn(analytics, 'logEvent').mockImplementation(() => {})
  spyOn(api, 'getCodeWebUrl').mockReturnValue(codeUrl)
  const login = Promise.withResolvers<boolean>()
  spyOn(api, 'isSignedIn').mockReturnValue(login.promise)
  const auth = spyOn(github, 'getGhAuthStatus').mockResolvedValue(ghStatus)
  const cli = mock(async () => ({ stdout }))
  mock.module('execa', () => ({ ...originalExeca, execa: cli }))
  const response = Promise.withResolvers<UploadResult>()
  const upload = spyOn(api, 'importGithubToken').mockReturnValue(response.promise)
  const create = spyOn(api, 'createDefaultEnvironment').mockResolvedValue(environmentCreated)
  const open = spyOn(browser, 'openBrowser').mockResolvedValue(browserOpened)
  const finished = Promise.withResolvers<void>()
  const done = mock<LocalJSXCommandOnDone>(() => finished.resolve())
  const panel = await call(done)

  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} })
  const output = Object.assign(new PassThrough(), { columns: 120, rows: 32, isTTY: false })
  const checking = Promise.withResolvers<void>()
  const confirmation = Promise.withResolvers<string>()
  const uploading = Promise.withResolvers<void>()
  output.setEncoding('utf8')
  output.on('data', (chunk: string) => {
    const frame = Bun.stripANSI(chunk)
    if (frame.includes('Checking login status…')) checking.resolve()
    if (frame.includes('Connect Claude on the web to GitHub?')) confirmation.resolve(frame)
    if (frame.includes('Connecting GitHub to Claude…')) uploading.resolve()
  })

  let app: ReturnType<typeof renderSync> | undefined
  try {
    app = renderSync(
      <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
        <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
          pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={mock()}
          activeContexts={new Set()} registerActiveContext={mock()} unregisterActiveContext={mock()}
          handlerRegistryRef={{ current: new Map() }}>
          {panel}
        </KeybindingProvider>
      </AppStoreContext.Provider>,
      { stdin, stdout: output, stderr: output, exitOnCtrlC: false, patchConsole: false },
    )
    await withTimeout(checking.promise, 2000, 'missing login check')
    expect(auth).not.toHaveBeenCalled()
    login.resolve(signedIn)

    if (action) {
      const frame = await withTimeout(confirmation.promise, 2000, 'missing GitHub consent prompt')
      expect(frame).toContain('Continue')
      expect(frame).toContain('Cancel')
      expect(frame).not.toContain(token)
      expect(upload).not.toHaveBeenCalled()
      reconciler.flushPassiveEffects()
      if (typeof action === 'string') {
        stdin.write(action === 'cancel' ? '2' : '\x1b')
      } else {
        stdin.write('\r')
        await withTimeout(uploading.promise, 2000, 'missing upload progress')
        expect(upload).toHaveBeenCalledTimes(1)
        expect(create).not.toHaveBeenCalled()
        expect(open).not.toHaveBeenCalled()
        expect(done).not.toHaveBeenCalled()
        response.resolve(action)
      }
    }
    await withTimeout(finished.promise, 2000, '/web-setup did not finish')
  } finally {
    try {
      app?.unmount()
      await app?.waitUntilExit()
    } finally {
      stdin.destroy()
      output.destroy()
    }
  }

  expect(done).toHaveBeenCalledTimes(1)
  expect(log).toHaveBeenCalledWith('tengu_remote_setup_started', {})
  expect(log.mock.calls.filter(([name]) => name === 'tengu_remote_setup_result')).toHaveLength(1)
  return { auth, cli, upload, create, open, done, log }
}

for (const environmentCreated of [true, false]) {
  test(`/web-setup uploads only after consent and opens the web app (environment created=${environmentCreated})`, async () => {
    const command = await runSetup({
      action: { ok: true, result: { github_username: 'octo' } }, environmentCreated,
    })
    expect(command.cli).toHaveBeenCalledTimes(1)
    expect(command.cli).toHaveBeenCalledWith('gh', ['auth', 'token'], {
      stdout: 'pipe', stderr: 'ignore', timeout: 5000, reject: false,
    })
    const credential = command.upload.mock.calls[0]![0]
    expect(credential).toBeInstanceOf(api.RedactedGithubToken)
    expect(credential.reveal()).toBe(token)
    expect(JSON.stringify(credential)).not.toContain(token)
    expect(command.create).toHaveBeenCalledTimes(1)
    expect(command.open.mock.calls).toEqual([[codeUrl]])
    expect(command.create.mock.invocationCallOrder[0]).toBeLessThan(command.open.mock.invocationCallOrder[0]!)
    expect(command.log).toHaveBeenCalledWith('tengu_remote_setup_result', { result: 'success' })
    expect(command.done).toHaveBeenCalledWith(`Connected as octo. Opened ${codeUrl}`)
  })
}

test('/web-setup leaves a manual link after a successful import when the browser cannot launch', async () => {
  const command = await runSetup({
    action: { ok: true, result: { github_username: 'octo' } }, browserOpened: false,
  })
  expect(command.open.mock.calls).toEqual([[codeUrl]])
  expect(command.done).toHaveBeenCalledWith(`Connected as octo. Please open ${codeUrl} in your browser.`)
  expect(command.log).toHaveBeenCalledWith('tengu_remote_setup_result', { result: 'success' })
  expect(command.upload).toHaveBeenCalledTimes(1)
})

const failures: [api.ImportTokenError, string][] = [
  [{ kind: 'not_signed_in' }, `Login failed. Please visit ${codeUrl} and login using the GitHub App`],
  [{ kind: 'invalid_token' }, 'GitHub rejected that token. Run `gh auth login` and try again.'],
  [{ kind: 'server', status: 503 }, 'Server error (503). Try again in a moment.'],
  [{ kind: 'network' }, "Couldn't reach the server. Check your connection."],
]
for (const [error, message] of failures) {
  test(`/web-setup reports ${error.kind} and stops after a rejected upload`, async () => {
    const command = await runSetup({ action: { ok: false, error } })
    expect(command.log).toHaveBeenCalledWith('tengu_remote_setup_result', {
      result: 'import_failed', error_kind: error.kind,
    })
    expect(command.done).toHaveBeenCalledWith(message)
    expect(command.create).not.toHaveBeenCalled()
    expect(command.open).not.toHaveBeenCalled()
  })
}

for (const action of ['cancel', 'escape'] as const) {
  test(`/web-setup exits on ${action} without uploading credentials`, async () => {
    const command = await runSetup({ action })
    expect(command.log).toHaveBeenCalledWith('tengu_remote_setup_result', { result: 'cancelled' })
    expect(command.done.mock.calls).toEqual([[]])
    expect(command.upload).not.toHaveBeenCalled()
    expect(command.create).not.toHaveBeenCalled()
    expect(command.open).not.toHaveBeenCalled()
  })
}

test('/web-setup requires a sign-in before touching GitHub credentials', async () => {
  const command = await runSetup({ signedIn: false })
  expect(command.auth).not.toHaveBeenCalled()
  expect(command.cli).not.toHaveBeenCalled()
  expect(command.upload).not.toHaveBeenCalled()
  expect(command.create).not.toHaveBeenCalled()
  expect(command.open).not.toHaveBeenCalled()
  expect(command.log).toHaveBeenCalledWith('tengu_remote_setup_result', { result: 'not_signed_in' })
  expect(command.done).toHaveBeenCalledWith('Not signed in to Claude. Run /login first.')
})

for (const [ghStatus, result, message] of [
  ['not_installed', 'gh_not_installed', 'GitHub CLI not found'],
  ['not_authenticated', 'gh_not_authenticated', 'GitHub CLI not authenticated'],
  ['authenticated', 'gh_not_authenticated', 'GitHub CLI not authenticated'],
] as const) {
  test(`/web-setup offers web onboarding for ${ghStatus} with no usable token`, async () => {
    const command = await runSetup({ ghStatus, stdout: ' \n' })
    const onboarding = `${codeUrl}/onboarding?step=alt-auth`
    expect(command.cli).toHaveBeenCalledTimes(ghStatus === 'authenticated' ? 1 : 0)
    expect(command.upload).not.toHaveBeenCalled()
    expect(command.create).not.toHaveBeenCalled()
    expect(command.open.mock.calls).toEqual([[onboarding]])
    expect(command.log).toHaveBeenCalledWith('tengu_remote_setup_result', { result })
    expect(command.done).toHaveBeenCalledWith(expect.stringContaining(message))
    expect(command.done).toHaveBeenCalledWith(expect.stringContaining(onboarding))
  })
}
