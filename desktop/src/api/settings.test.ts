import { afterEach, expect, it, vi } from 'vitest'
import { api } from './client'
import { settingsApi } from './settings'

afterEach(() => { vi.restoreAllMocks() })

it('passes cancellation only to the requested settings read and keeps the original call usable', async () => {
  const read = vi.spyOn(api, 'get').mockResolvedValue({ agentTeamsEnabled: false })
  const { signal } = new AbortController()
  await settingsApi.getUser({ signal })
  expect(read).toHaveBeenCalledWith('/api/settings/user', { signal })
  await expect(settingsApi.getUser()).resolves.toEqual({ agentTeamsEnabled: false })
  expect(read.mock.calls[1]?.[0]).toBe('/api/settings/user')
  expect(read.mock.calls[1]?.[1]?.signal).toBeUndefined()
})
