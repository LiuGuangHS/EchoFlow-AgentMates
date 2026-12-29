import { expect, mock, spyOn, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import * as state from '../../bootstrap/state.js'
import * as notifications from '../../context/notifications.js'
import { renderToScreen, scanPositions } from '../../ink/render-to-screen.js'
import * as auth from '../../utils/auth.js'
import * as chrome from '../../utils/claudeInChrome/setup.js'
import * as env from '../../utils/envUtils.js'
import * as installer from '../../utils/nativeInstaller/index.js'
import { useChromeExtensionNotification } from '../useChromeExtensionNotification.js'
import { useInstallMessages } from './useInstallMessages.js'

async function collect(useNotification: () => void) {
  const notices: notifications.Notification[] = []
  using remote = spyOn(state, 'getIsRemoteMode').mockReturnValue(false)
  using queue = spyOn(notifications, 'useNotifications').mockReturnValue({
    addNotification: notice => notices.push(notice),
    removeNotification: mock(),
  })
  function Startup() {
    useNotification()
    return null
  }
  renderToScreen(<Startup />, 100)
  await setImmediate()
  return notices
}

test('installation messages keep their order, priority, color and distinct keys', async () => {
  using check = spyOn(installer, 'checkInstall').mockResolvedValue([
    { type: 'info', message: 'done', userActionRequired: false },
    { type: 'path', message: 'path', userActionRequired: false },
    { type: 'alias', message: 'alias', userActionRequired: false },
    { type: 'path', message: 'edit', userActionRequired: true },
    { type: 'error', message: 'failed', userActionRequired: false },
  ])
  expect(await collect(useInstallMessages)).toEqual([
    { key: 'install-message-0-info', text: 'done', priority: 'low', color: 'warning' },
    { key: 'install-message-1-path', text: 'path', priority: 'medium', color: 'warning' },
    { key: 'install-message-2-alias', text: 'alias', priority: 'medium', color: 'warning' },
    { key: 'install-message-3-path', text: 'edit', priority: 'high', color: 'warning' },
    { key: 'install-message-4-error', text: 'failed', priority: 'high', color: 'error' },
  ])
  check.mockResolvedValue([])
  expect(await collect(useInstallMessages)).toEqual([])
})

test('Chrome startup distinguishes subscription and installation prompts from default enablement', async () => {
  using headless = spyOn(state, 'getIsNonInteractiveSession').mockReturnValue(false)
  using subscriber = spyOn(auth, 'isClaudeAISubscriber').mockReturnValue(false)
  using installed = spyOn(chrome, 'isChromeExtensionInstalled').mockResolvedValue(false)
  using homespace = spyOn(env, 'isRunningOnHomespace').mockReturnValue(false)
  const argv = process.argv
  const enabled = process.env.CLAUDE_CODE_ENABLE_CFC
  try {
    process.env.CLAUDE_CODE_ENABLE_CFC = '1'
    process.argv = [...argv.slice(0, 2), '--no-chrome']
    expect(await collect(useChromeExtensionNotification)).toEqual([])
    process.argv = [...argv.slice(0, 2), '--chrome']
    const subscription = await collect(useChromeExtensionNotification)
    expect(subscription).toMatchObject([{
      key: 'chrome-requires-subscription', priority: 'immediate', timeoutMs: 5000,
    }])
    expect(installed).not.toHaveBeenCalled()
    subscriber.mockReturnValue(true)
    const missing = await collect(useChromeExtensionNotification)
    expect(missing).toMatchObject([{
      key: 'chrome-extension-not-detected', priority: 'immediate', timeoutMs: 3000,
    }])
    for (const [notice, text] of [
      [subscription[0], 'requires a claude.ai subscription'],
      [missing[0], 'https://claude.ai/chrome to install'],
    ] satisfies [notifications.Notification, string][]) {
      if (!('jsx' in notice)) throw new Error('Expected a Chrome prompt')
      const { screen } = renderToScreen(<>{notice.jsx}</>, 100)
      expect(scanPositions(screen, text)).toHaveLength(1)
    }
    installed.mockResolvedValue(true)
    expect(await collect(useChromeExtensionNotification)).toEqual([])
    process.argv = argv.slice(0, 2)
    expect(await collect(useChromeExtensionNotification)).toEqual([{
      key: 'claude-in-chrome-default-enabled', text: 'Claude in Chrome enabled · /chrome', priority: 'low',
    }])
  } finally {
    process.argv = argv
    if (enabled === undefined) delete process.env.CLAUDE_CODE_ENABLE_CFC
    else process.env.CLAUDE_CODE_ENABLE_CFC = enabled
  }
})
