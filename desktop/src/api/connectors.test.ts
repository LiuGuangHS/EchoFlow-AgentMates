import { expect, it, vi } from 'vitest'
import { api } from '@/api/client'
import { connectorsApi } from './connectors'
vi.mock('@/api/client', () => ({ api: { get: vi.fn(), post: vi.fn() } }))
it('passes explicit shared-credential acknowledgment only in the requested action', async () => {
  connectorsApi.action('feishu', 'authenticate', { acknowledgeSharedCredentials: true })
  expect(api.post).toHaveBeenCalledWith('/api/connectors/feishu/authenticate', { acknowledgeSharedCredentials: true })
  vi.mocked(api.get).mockResolvedValueOnce({ items: [] })
  await connectorsApi.list()
  expect(api.get).toHaveBeenCalledWith('/api/connectors', { signal: undefined })
})

it('rejects a legacy error envelope before it can replace the catalog', async () => {
  vi.mocked(api.get).mockResolvedValueOnce({ error: 'desktop_only' })
  await expect(connectorsApi.list()).rejects.toThrow()
})
