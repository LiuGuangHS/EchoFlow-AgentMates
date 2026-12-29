import { expect, mock, setSystemTime, spyOn, test } from 'bun:test'
import React from 'react'
import * as notifications from '../context/notifications.js'
import { Text } from '../ink.js'
import { renderToScreen, scanPositions } from '../ink/render-to-screen.js'
import * as config from '../utils/config.js'
import { isBuddyLive, isBuddyTeaserWindow, useBuddyNotification } from './useBuddyNotification.js'

function Startup() {
  useBuddyNotification()
  return null
}

test('the local April 1–7 teaser ends while /buddy stays live', () => {
  const addNotification = mock<(notice: notifications.Notification) => void>()
  const removeNotification = mock()
  using queue = spyOn(notifications, 'useNotifications').mockReturnValue({
    addNotification, removeNotification,
  })
  using settings = spyOn(config, 'getGlobalConfig').mockReturnValue({
    ...config.DEFAULT_GLOBAL_CONFIG, companion: undefined,
  })
  try {
    setSystemTime(new Date(2026, 2, 31, 23, 59, 59))
    expect(isBuddyLive()).toBe(false)
    expect(isBuddyTeaserWindow()).toBe(false)
    setSystemTime(new Date(2026, 3, 1))
    expect(isBuddyLive()).toBe(true)
    renderToScreen(<Startup />, 80)
    expect(addNotification).toHaveBeenCalledTimes(1)
    const [[notice]] = addNotification.mock.calls
    expect(notice).toMatchObject({ key: 'buddy-teaser', priority: 'immediate', timeoutMs: 15000 })
    if (!('jsx' in notice)) throw new Error('Missing teaser text')
    const { screen } = renderToScreen(<Text wrap="truncate">{notice.jsx}</Text>, 80)
    expect(scanPositions(screen, '/buddy')).toHaveLength(1)
    expect(removeNotification.mock.calls).toEqual([['buddy-teaser']])

    setSystemTime(new Date(2026, 3, 7, 23, 59, 59))
    expect(isBuddyTeaserWindow()).toBe(true)
    settings.mockReturnValueOnce({
      ...config.DEFAULT_GLOBAL_CONFIG,
      companion: { name: 'Pip', personality: 'calm', hatchedAt: 1 },
    })
    renderToScreen(<Startup />, 80)
    setSystemTime(new Date(2026, 3, 8))
    expect(isBuddyLive()).toBe(true)
    expect(isBuddyTeaserWindow()).toBe(false)
    renderToScreen(<Startup />, 80)
    expect(addNotification).toHaveBeenCalledTimes(1)
  } finally {
    setSystemTime()
  }
})
