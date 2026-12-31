import { mock, spyOn } from 'bun:test'
import assert from 'node:assert/strict'
import { writeSync } from 'node:fs'
import * as preconnect from '../../utils/apiPreconnect.js'
import * as keychain from '../../utils/secureStorage/keychainPrefetch.js'
import * as mdm from '../../utils/settings/mdm/rawRead.js'

const scenario = process.env.ASSISTANT_STARTUP_FIXTURE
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

if (process.argv.includes('--assistant') &&
    ['missing', 'marked', 'no-force', 'no-mode', 'no-forced-check', 'no-team', 'no-prompt'].includes(scenario)) {
  spyOn(keychain, 'ensureKeychainPrefetchCompleted').mockImplementation(() => {
    throw new Error('Unexpected CLI setup for an unavailable capability')
  })
}

const state = await import('../../bootstrap/state.js')
const { getInitialSettings } = await import('../../utils/settings/settings.js')
const team = { teamName: 'fixture', teamFilePath: 'team.json', leadAgentId: 'lead', teammates: {} }
state.setSessionTrustAccepted(scenario !== 'untrusted' && scenario !== 'project-untrusted')
if (!['ordinary', 'local-agent', 'missing', 'configured-missing'].includes(scenario)) {
  let forced = false
  mock.module('../index.js', () => ({
    ...(scenario === 'marked' && { __stubMissing: true }),
    isAssistantMode: scenario === 'no-mode' ? undefined : () => {
      if (scenario === 'mode-error') throw new Error('fixture mode failure')
      if (scenario === 'bad-mode') return 'true'
      return forced || getInitialSettings().assistant === true
    },
    markAssistantForced: scenario === 'no-force' ? undefined : () => {
      forced = true
      record('forced')
      if (scenario === 'force-error') throw new Error('fixture force failure')
    },
    isAssistantForced: scenario === 'no-forced-check' ? undefined : () => {
      if (scenario === 'invalid' || scenario === 'invalid-force') return 'false'
      return scenario === 'stale-force' || forced
    },
    initializeAssistantTeam: scenario === 'no-team' ? undefined : async () => {
      assert.equal(state.getKairosActive(), true)
      record('team')
      if (scenario === 'team-error') throw new Error('fixture team failure')
      if (scenario === 'bad-team') return {}
      return team
    },
    getAssistantSystemPromptAddendum: ['no-prompt', 'configured-incomplete'].includes(scenario) ? undefined : () => {
      assert.equal(state.getUserMsgOptIn(), true)
      record('prompt')
      if (scenario === 'prompt-error') throw new Error('fixture prompt failure')
      if (scenario === 'bad-prompt') return undefined
      return 'Fixture assistant'
    },
    ...(scenario !== 'forced' && {
      getAssistantActivationPath() {
        record('activation')
        if (scenario === 'activation-error') throw new Error('fixture telemetry failure')
        return 'fixture'
      },
    }),
  }))
  if (!['forced', 'no-gate'].includes(scenario)) {
    mock.module('../gate.js', () => ({
      ...(scenario === 'marked-gate' && { __stubMissing: true }),
      isKairosEnabled: scenario === 'invalid-gate' ? true : async () => {
        record('gate')
        if (scenario === 'gate-error') throw new Error('fixture gate failure')
        if (scenario === 'bad-gate-result') return 'true'
        return !['denied', 'denied-stream', 'invalid', 'invalid-force', 'stale-force'].includes(scenario)
      },
    }))
  }
}

const stopBeforeSetup = [
  'denied', 'untrusted', 'project-untrusted', 'denied-stream', 'bad-gate-result', 'invalid', 'invalid-force', 'stale-force',
  'configured-missing', 'configured-incomplete', 'no-gate', 'marked-gate', 'invalid-gate',
  'mode-error', 'bad-mode', 'force-error', 'gate-error', 'team-error', 'bad-team',
]
if (stopBeforeSetup.includes(scenario) && !process.argv.includes('--agent-id')) {
  mock.module('../../setup.js', () => ({
    setup() { throw new Error('Unexpected setup after denial') },
  }))
  mock.module('../../cli/print.js', () => ({
    async runHeadless() { throw new Error('Unexpected ordinary send') },
  }))
} else if (scenario === 'handoff') {
  mock.module('../../cli/print.js', () => ({
    async runHeadless(...args: Parameters<typeof import('../../cli/print.js').runHeadless>) {
      const app = args[1]()
      assert.equal(app.kairosEnabled, true)
      assert.equal(app.teamContext, team)
      assert.equal(app.toolPermissionContext.mode, 'plan')
      assert.equal(args[7].appendSystemPrompt, 'original\n\nFixture assistant')
      record('handoff')
      process.exit(0)
    },
  }))
} else if (scenario === 'project-repl') {
  Object.defineProperty(process.stdout, 'isTTY', { value: true })
  const { saveGlobalConfig } = await import('../../utils/config.js')
  saveGlobalConfig(config => ({ ...config, hasCompletedOnboarding: true }))
  const launcher = await import('../../replLauncher.js')
  spyOn(launcher, 'launchRepl').mockImplementation(async (root, { initialState }, props) => {
    root.unmount()
    assert.equal(initialState.kairosEnabled, true)
    assert.equal(initialState.isBriefOnly, true)
    assert.equal(initialState.teamContext, team)
    assert.equal(initialState.toolPermissionContext.mode, 'plan')
    assert.equal(props.appendSystemPrompt, 'original\n\nFixture assistant')
    record('repl')
    process.exit(0)
  })
}
