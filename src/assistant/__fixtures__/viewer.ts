import { mock, spyOn } from 'bun:test'
import assert from 'node:assert/strict'
import { writeSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { useEffect } from 'react'
import type { OAuthTokens } from '../../services/oauth/types.js'
import * as preconnect from '../../utils/apiPreconnect.js'
import * as keychain from '../../utils/secureStorage/keychainPrefetch.js'
import * as mdm from '../../utils/settings/mdm/rawRead.js'

const scenario = process.env.ASSISTANT_VIEWER_FIXTURE
assert.ok(scenario)
const record = (step: string) => writeSync(2, step + '\n')
spyOn(preconnect, 'preconnectAnthropicApi').mockImplementation(() => {})
spyOn(keychain, 'startKeychainPrefetch').mockImplementation(() => {})
spyOn(mdm, 'startMdmRawRead').mockImplementation(() => {})
const network = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network disabled'))
process.on('exit', () => {
  if (network.mock.calls.length) record('unexpected network request')
})
process.prependListener('unhandledRejection', error => {
  record('unhandled ' + String(error))
  process.exit(1)
})

const first = { id: 'session_first', title: 'First' }
const second = { id: 'session_second', title: 'Second' }
mock.module('../sessionDiscovery.js', () => {
  if (scenario === 'missing') return {}
  if (scenario === 'id') throw new Error('Explicit ID loaded discovery')
  return {
    ...(scenario === 'marked' && { __stubMissing: true }),
    async discoverAssistantSessions() {
      record('discover')
      if (scenario === 'rejected') throw new Error('fixture failure')
      if (scenario === 'non-array') return null
      if (scenario === 'invalid') return [first, { id: '' }]
      if (scenario.startsWith('empty')) return []
      if (scenario === 'one') return [first]
      return [first, second]
    },
  }
})

if (['missing', 'marked', 'headless'].includes(scenario)) {
  spyOn(keychain, 'ensureKeychainPrefetchCompleted').mockImplementation(() => {
    throw new Error('Unexpected ordinary CLI startup')
  })
} else {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(enabled: boolean) { this.isRaw = enabled },
  })
  Object.defineProperty(process, 'stdin', { value: input })
  process.once('exit', () => input.destroy())
  Object.defineProperty(process.stdout, 'isTTY', { value: true })
  const state = await import('../../bootstrap/state.js')
  state.setSessionTrustAccepted(true)
  const { saveGlobalConfig } = await import('../../utils/config.js')
  saveGlobalConfig(config => ({ ...config, hasCompletedOnboarding: true }))
  const auth = await import('../../utils/auth.js')
  const oauth = await import('../../services/oauth/client.js')
  const launcher = await import('../../replLauncher.js')
  const helpers = await import('../../interactiveHelpers.js')

  mock.module('../AssistantSessionChooser.js', () => ({
    ...(scenario === 'missing-chooser' && { __stubMissing: true }),
    AssistantSessionChooser(props: {
      sessions: { id: string }[]
      onSelect(id: string): void
      onCancel(): void
    }) {
      assert.deepEqual(props.sessions, [first, second])
      useEffect(() => {
        record('chooser')
        if (scenario === 'cancel') props.onCancel()
        else props.onSelect(second.id)
      }, [])
      return null
    },
  }))
  mock.module('../../commands/assistant/assistant.js', () => ({
    ...(scenario === 'empty-missing' && { __stubMissing: true }),
    computeDefaultInstallDir: async () => 'fixture-default',
    NewInstallWizard(props: {
      defaultDir: string
      onInstalled(dir: string): void
      onCancel(): void
      onError(message: string): void
    }) {
      assert.equal(props.defaultDir, 'fixture-default')
      useEffect(() => {
        record('wizard')
        if (scenario === 'empty-success') props.onInstalled('fixture-selected')
        else if (scenario === 'empty-error') props.onError('fixture error')
        else props.onCancel()
      }, [])
      return null
    },
  }))
  spyOn(helpers, 'exitWithError').mockImplementation(async (root, message) => {
    root.unmount()
    record(message)
    process.exit(1)
  })
  spyOn(oauth, 'populateOAuthAccountInfoIfNeeded').mockResolvedValue(false)
  const tokens: OAuthTokens = {
    accessToken: 'offline', refreshToken: null, expiresAt: null,
    scopes: [], subscriptionType: null, rateLimitTier: null,
  }
  const readTokens = spyOn(auth, 'getClaudeAIOAuthTokens').mockReturnValue(null)
  spyOn(auth, 'checkAndRefreshOAuthTokenIfNeeded').mockImplementation(async () => {
    record('refresh')
    if (scenario === 'refresh-error') throw new Error('fixture refresh failure')
    if (scenario !== 'no-auth') readTokens.mockReturnValue(tokens)
    return false
  })
  spyOn(oauth, 'getOrganizationUUID').mockImplementation(async () => {
    record('org')
    return 'org-fixture'
  })
  spyOn(launcher, 'launchRepl').mockImplementation(async (root, { initialState }, props) => {
    root.unmount()
    const remote = props.remoteSessionConfig
    assert.ok(remote)
    assert.equal(remote.viewerOnly, true)
    assert.equal(remote.hasInitialPrompt, false)
    assert.equal(remote.orgUuid, 'org-fixture')
    readTokens.mockReturnValue({ ...tokens, accessToken: 'rotated' })
    assert.equal(remote.getAccessToken(), 'rotated')
    assert.equal(initialState.isBriefOnly, true)
    assert.equal(initialState.kairosEnabled, false)
    assert.equal(initialState.replBridgeEnabled, false)
    assert.deepEqual(props.initialTools, [])
    assert.deepEqual(props.mcpClients, [])
    assert.equal(state.getIsRemoteMode(), true)
    record('viewer ' + remote.sessionId)
    process.exit(0)
  })
}
