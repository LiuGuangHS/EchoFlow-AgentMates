import { mock, spyOn } from 'bun:test'
import assert from 'node:assert/strict'
import { writeSync } from 'node:fs'
import type { SSHSessionHandle } from '../../hooks/useSSHSession.js'
import * as preconnect from '../../utils/apiPreconnect.js'
import * as keychain from '../../utils/secureStorage/keychainPrefetch.js'
import * as mdm from '../../utils/settings/mdm/rawRead.js'

const scenario = process.env.SSH_STARTUP_FIXTURE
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
if (scenario !== 'non-tty') Object.defineProperty(process.stdout, 'isTTY', { value: true })

const session: SSHSessionHandle = {
  remoteCwd: '/fixture/work',
  proc: { exitCode: null, signalCode: null },
  proxy: { stop() {} },
  getStderrTail: () => '',
  createManager() { throw new Error('Only the REPL may create the manager') },
}
function createLocalSSHSession(options: unknown) {
  record('local')
  assert.deepEqual(options, { cwd: '/project', permissionMode: 'plan', dangerouslySkipPermissions: false })
  return session
}
async function createSSHSession(options: unknown, progress: unknown) {
  record('remote')
  if (scenario === 'failure') throw new Error('fixture failure')
  assert.deepEqual(options, {
    host: 'fixture', cwd: '/project', localVersion: MACRO.VERSION, permissionMode: 'plan',
    dangerouslySkipPermissions: true, extraCliArgs: ['--continue', '--resume', 'fixture-id', '--model', 'fixture-model'],
  })
  assert.deepEqual(progress, {})
  return session
}
mock.module('../createSSHSession.js', () => ({
  ...((scenario === 'stub' || scenario === 'non-tty') && { __stubMissing: true }),
  ...(scenario !== 'missing-local' && { createLocalSSHSession }),
  ...(scenario !== 'missing-remote' && { createSSHSession }),
}))
mock.module('../SSHSessionManager.js', () => ({
  ...(scenario === 'marked-manager' && { __stubMissing: true }),
  ...(scenario !== 'missing-manager' && { SSHSessionManager: class {} }),
}))

if (['remote', 'local', 'failure'].includes(scenario)) {
  const state = await import('../../bootstrap/state.js')
  state.setSessionTrustAccepted(true)
  const { saveGlobalConfig } = await import('../../utils/config.js')
  saveGlobalConfig(config => ({ ...config, hasCompletedOnboarding: true }))
  const launcher = await import('../../replLauncher.js')
  const helpers = await import('../../interactiveHelpers.js')
  // Capture the CLI's progress writes before Ink can redirect them into its debug log.
  const getRenderContext = helpers.getRenderContext
  spyOn(helpers, 'getRenderContext').mockImplementation(exitOnCtrlC => {
    const context = getRenderContext(exitOnCtrlC)
    context.renderOptions.patchConsole = false
    return context
  })
  spyOn(helpers, 'exitWithError').mockImplementation(async (root, message) => {
    root.unmount()
    record(message)
    process.exit(1)
  })
  spyOn(launcher, 'launchRepl').mockImplementation(async (root, _, props) => {
    root.unmount()
    assert.equal(props.sshSession, session)
    assert.deepEqual(props.initialTools, [])
    assert.deepEqual(props.mcpClients, [])
    assert.equal(state.getSessionBypassPermissionsMode(), false)
    assert.equal(state.getOriginalCwd(), session.remoteCwd)
    assert.equal(state.getCwdState(), session.remoteCwd)
    assert.equal(state.getDirectConnectServerUrl(), scenario === 'local' ? 'local' : 'fixture')
    record('repl')
    process.exit(0)
  })
} else {
  spyOn(keychain, 'ensureKeychainPrefetchCompleted').mockImplementation(() => {
    throw new Error('Unexpected ordinary CLI startup')
  })
}
