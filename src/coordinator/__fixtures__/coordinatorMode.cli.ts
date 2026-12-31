import { spyOn } from 'bun:test'
import { writeSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import * as preconnect from '../../utils/apiPreconnect.js'
import * as keychain from '../../utils/secureStorage/keychainPrefetch.js'
import * as mdm from '../../utils/settings/mdm/rawRead.js'

// This preload runs only in the CLI child. Leave agent loading and resume intact.
spyOn(preconnect, 'preconnectAnthropicApi').mockImplementation(() => {})
spyOn(keychain, 'startKeychainPrefetch').mockImplementation(() => {})
spyOn(mdm, 'startMdmRawRead').mockImplementation(() => {})
const network = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network disabled'))
process.on('exit', () => {
  if (network.mock.calls.length) writeSync(2, 'Unexpected network request\n')
})

if (process.env.COORDINATOR_INTERACTIVE_FIXTURE) {
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false, ref() {}, unref() {},
    setRawMode(enabled: boolean) { this.isRaw = enabled },
  })
  Object.defineProperty(process, 'stdin', { value: stdin })
  Object.defineProperty(process.stdout, 'isTTY', { value: true })
  process.once('exit', () => stdin.destroy())

  const permissions = await import('../../hooks/useSwarmPermissionPoller.js')
  const helpers = await import('../../interactiveHelpers.js')
  spyOn(helpers, 'showSetupScreens').mockImplementation(async () => {
    permissions.registerPermissionCallback({
      requestId: 'pending', toolUseId: 'tool', onAllow() {}, onReject() {},
    })
    return false
  })
  const exitWithError = helpers.exitWithError
  spyOn(helpers, 'exitWithError').mockImplementation((root, message, beforeExit) => {
    if (!permissions.hasPermissionCallback('pending')) writeSync(2, 'Lost pending permission\n')
    return exitWithError(root, message, beforeExit)
  })
  spyOn(await import('../../replLauncher.js'), 'launchRepl').mockImplementation(async (root, _app, props) => {
    root.unmount()
    if (permissions.hasPermissionCallback('pending')) writeSync(2, 'Inherited pending permission\n')
    writeSync(2, `Launched with ${props.initialMessages?.length} messages\n`)
    process.exit(0)
  })
}
