import { expect, it, vi } from 'vitest'
import { api, getApiUrl, getAuthToken } from '@/api/client'
import { sideChatsApi } from './sideChats'
vi.mock('@/api/client', () => ({ api: { post: vi.fn(), delete: vi.fn() }, getApiUrl: vi.fn(), getAuthToken: vi.fn() }))
it('keeps studio cleanup bound to its original host when closing a window', async () => {
  vi.mocked(getApiUrl).mockImplementation(path => 'https://a.test' + path)
  vi.mocked(getAuthToken).mockReturnValue('fixture-a')
  const release = sideChatsApi.bindStudioCleanup()
  vi.mocked(getApiUrl).mockImplementation(path => 'https://b.test' + path)
  vi.mocked(getAuthToken).mockReturnValue('fixture-b')
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
  try {
    await release('side-child')
    expect(request).toHaveBeenCalledExactlyOnceWith('https://a.test/api/sessions/theme-studio/side-chats/side-child', {
      method: 'DELETE', keepalive: true, redirect: 'error', headers: { Authorization: 'Bearer fixture-a' },
    })
  } finally { request.mockRestore() }
})
it('uses an independent idempotency id and encodes both parent and child path components', () => {
  sideChatsApi.create('parent/one')
  expect(api.post).toHaveBeenCalledWith('/api/sessions/parent%2Fone/side-chats', { sideChatId: expect.stringMatching(/^[a-f0-9-]{36}$/) })
  sideChatsApi.discard('parent/one', 'side-child/two')
  expect(api.delete).toHaveBeenCalledWith('/api/sessions/parent%2Fone/side-chats/side-child%2Ftwo')
})
