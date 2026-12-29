import { expect, mock, spyOn, test } from 'bun:test'
import * as config from '../utils/config.js'
import { env } from '../utils/env.js'
import * as commands from '../utils/execFileNoThrow.js'
import * as hooks from '../utils/hooks.js'
import * as analytics from './analytics/index.js'
import { sendNotification } from './notifier.js'

const settings = (bell: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Window Settings</key>
    <dict>
      <key>Default</key><dict><key>Bell</key><false/></dict>
      <key>Quiet &amp; Light.2</key>
      <dict>
        <key>BackgroundColor</key><data>QUJD</data>
        <key>Bell</key><!-- per-profile preference -->${bell}
      </dict>
    </dict>
  </dict>
</plist>`

test.each([
  ['the active profile disables the audible bell', settings('<false/>'), 1, undefined],
  ['only a different profile disables it', settings('<true/>'), 0, undefined],
  ['a string looks like a boolean', settings('<string>false</string>'), 0, undefined],
  ['the bell key has no value', settings(''), 0, undefined],
  ['the preference export is truncated', settings('<false/>').slice(0, -12), 0, undefined],
  ['the command failed', '', 0, 'defaults'],
  ['profile lookup failed with stale output', settings('<false/>'), 0, 'osascript'],
  ['export failed with stale output', settings('<false/>'), 0, 'defaults'],
] as const)('automatic Apple Terminal notification when %s', async (_, xml, bells, failed) => {
  const original = env.terminal
  const terminal = {
    notifyBell: mock(), notifyITerm2: mock(), notifyKitty: mock(), notifyGhostty: mock(), progress: mock(),
  }
  using channel = spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  using notification = spyOn(hooks, 'executeNotificationHooks').mockResolvedValue(undefined)
  using events = spyOn(analytics, 'logEvent').mockImplementation(() => {})
  using run = spyOn(commands, 'execFileNoThrow').mockImplementation(async file => {
    if (file === 'osascript') return { stdout: 'Quiet & Light.2\n', code: failed === file ? 1 : 0, stderr: '' }
    if (file === 'defaults') return { stdout: xml, code: failed === file ? 1 : 0, stderr: '' }
    throw new Error('Unexpected command ' + file)
  })
  try {
    env.terminal = 'Apple_Terminal'
    const notice = { message: 'Complete', notificationType: 'idle_prompt' }
    await sendNotification(notice, terminal)
    expect(notification).toHaveBeenCalledWith(notice)
    if (failed === 'osascript') expect(run).toHaveBeenCalledTimes(1)
    else expect(run).toHaveBeenCalledWith('defaults', ['export', 'com.apple.Terminal', '-'])
    expect(terminal.notifyBell).toHaveBeenCalledTimes(bells)
    expect(events).toHaveBeenCalledWith('tengu_notification_method_used', expect.objectContaining({
      method_used: bells ? 'terminal_bell' : 'no_method_available',
    }))
  } finally {
    env.terminal = original
  }
})
