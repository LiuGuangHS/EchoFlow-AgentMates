import { expect, mock, spyOn, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import * as state from '../../bootstrap/state.js'
import * as notifications from '../../context/notifications.js'
import { renderToScreen } from '../../ink/render-to-screen.js'
import { cellAtIndex } from '../../ink/screen.js'
import * as profile from '../../services/oauth/getOauthProfile.js'
import * as auth from '../../utils/auth.js'
import * as config from '../../utils/config.js'
import { useCanSwitchToExistingSubscription } from './useCanSwitchToExistingSubscription.js'

function Startup() {
  useCanSwitchToExistingSubscription()
  return null
}

async function start() {
  renderToScreen(<Startup />, 100)
  // Let the startup hook resolve the in-memory profile and enqueue the notice.
  await setImmediate()
}

function setup() {
  let settings: config.GlobalConfig = { ...config.DEFAULT_GLOBAL_CONFIG, subscriptionNoticeCount: 0 }
  const addNotification = mock<(notice: notifications.Notification) => void>()
  const read = spyOn(config, 'getGlobalConfig').mockImplementation(() => settings)
  const write = spyOn(config, 'saveGlobalConfig').mockImplementation(update => {
    settings = update(settings)
  })
  const remote = spyOn(state, 'getIsRemoteMode').mockReturnValue(false)
  const active = spyOn(auth, 'isClaudeAISubscriber').mockReturnValue(false)
  const lookup = spyOn(profile, 'getOauthProfileFromApiKey').mockResolvedValue(undefined)
  const notices = spyOn(notifications, 'useNotifications').mockReturnValue({ addNotification, removeNotification: mock() })
  return {
    addNotification, write, remote, active, lookup,
    count: () => settings.subscriptionNoticeCount,
    restore() {
      for (const spy of [notices, lookup, active, remote, write, read]) spy.mockRestore()
    },
  }
}

test.each(['Pro', 'Max'])('an existing %s subscription offers /login at most three times', async plan => {
  const fixture = setup()
  try {
    fixture.lookup.mockResolvedValue({ account: { has_claude_pro: true, has_claude_max: plan === 'Max' } })
    for (let i = 0; i < 4; i++) await start()
    expect(fixture.lookup).toHaveBeenCalledTimes(3)
    expect(fixture.write).toHaveBeenCalledTimes(3)
    expect(fixture.count()).toBe(3)
    expect(fixture.addNotification).toHaveBeenCalledTimes(3)
    for (const [notice] of fixture.addNotification.mock.calls) {
      expect(notice).toMatchObject({ key: 'switch-to-subscription', priority: 'low' })
      if (!('jsx' in notice)) throw new Error('Missing subscription prompt')
      const { screen } = renderToScreen(<>{notice.jsx}</>, 100)
      const line = Array.from({ length: screen.width }, (_, index) => cellAtIndex(screen, index).char).join('')
      expect(line.trim()).toBe(`Use your existing Claude ${plan} plan with EchoFlow AgentMates · /login to activate`)
    }
  } finally {
    fixture.restore()
  }
})

test('remote, already subscribed, missing profile and ineligible users consume no notice allowance', async () => {
  const fixture = setup()
  try {
    fixture.remote.mockReturnValue(true)
    await start()
    fixture.remote.mockReturnValue(false)
    fixture.active.mockReturnValue(true)
    await start()
    expect(fixture.lookup).not.toHaveBeenCalled()
    fixture.active.mockReturnValue(false)
    await start()
    fixture.lookup.mockResolvedValue({ account: { has_claude_pro: false, has_claude_max: false } })
    await start()
    expect(fixture.lookup).toHaveBeenCalledTimes(2)
    expect(fixture.addNotification).not.toHaveBeenCalled()
    expect(fixture.write).not.toHaveBeenCalled()
    expect(fixture.count()).toBe(0)
  } finally {
    fixture.restore()
  }
})
