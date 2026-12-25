import { expect, it, vi } from 'vitest'
import { api, getApiUrl, getAuthToken } from '@/api/client'
import { sideChatsApi } from './sideChats'
vi.mock('@/api/client', () => ({ api: { post: vi.fn(), delete: vi.fn(), get: vi.fn() }, getApiUrl: vi.fn(), getAuthToken: vi.fn() }))
it('distinguishes missing children from transient errors and accepts already discarded children', async () => {
  const signal = new AbortController().signal
  vi.mocked(api.get).mockResolvedValueOnce({ sessionId: 'side-child' }).mockRejectedValueOnce({ status: 404 }).mockRejectedValueOnce({ status: 503 })
  expect(await sideChatsApi.exists('parent/one', 'side-child', signal)).toBe(true)
  expect(api.get).toHaveBeenCalledWith('/api/sessions/parent%2Fone/side-chats/side-child', { signal })
  expect(await sideChatsApi.exists('parent/one', 'side-child', signal)).toBe(false)
  await expect(sideChatsApi.exists('parent/one', 'side-child', signal)).rejects.toMatchObject({ status: 503 })
  vi.mocked(api.delete).mockRejectedValueOnce({ status: 404 })
  await expect(sideChatsApi.discard('parent/one', 'side-child')).resolves.toBeUndefined()
})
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
