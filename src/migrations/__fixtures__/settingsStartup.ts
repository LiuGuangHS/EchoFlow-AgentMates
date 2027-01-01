import '../../../preload.ts'
import { mock, spyOn } from 'bun:test'
import memoize from 'lodash-es/memoize.js'
import { writeSync } from 'node:fs'
import { join } from 'node:path'
import { enableConfigs } from '../../utils/config.js'

// Exercise the real Commander preAction hook and both disk writers. Keep host
// policy, network initialization and command-specific work out of the child.
spyOn(await import('../../utils/secureStorage/keychainPrefetch.js'), 'startKeychainPrefetch').mockImplementation(() => {})
spyOn(await import('../../utils/settings/mdm/rawRead.js'), 'startMdmRawRead').mockImplementation(() => {})
spyOn(await import('../../utils/settings/mdm/settings.js'), 'ensureMdmSettingsLoaded').mockResolvedValue(undefined)
spyOn(await import('../../utils/settings/managedPath.js'), 'getManagedFilePath').mockReturnValue(join(process.cwd(), 'managed'))
spyOn(await import('../../utils/settings/managedPath.js'), 'getManagedSettingsDropInDir').mockReturnValue(join(process.cwd(), 'managed.d'))
spyOn(await import('../../entrypoints/init.js'), 'init').mockImplementation(memoize(async () => enableConfigs()))
spyOn(await import('../../services/remoteManagedSettings/index.js'), 'loadRemoteManagedSettings').mockResolvedValue(undefined)
spyOn(await import('../../services/policyLimits/index.js'), 'loadPolicyLimits').mockResolvedValue(undefined)
const changelog = spyOn(await import('../../utils/releaseNotes.js'), 'migrateChangelogFromConfig')
mock.module('../../cli/handlers/agents.js', () => ({
  async agentsHandler() {
    await changelog.mock.results[0]?.value
    writeSync(1, JSON.stringify({ disabled: process.env.DISABLE_AUTOUPDATER }))
  },
}))

process.argv = [process.execPath, 'agentmates', 'agents']
const { main } = await import('../../main.js')
await main()
