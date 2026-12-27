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
it('releases the original studio ID on abort before POST returns, even if the response is lost', async () => {
  const controller = new AbortController()
  vi.mocked(getApiUrl).mockImplementation(path => 'https://a.test' + path)
  vi.mocked(getAuthToken).mockReturnValue('fixture-a')
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
  let fail!: (reason: unknown) => void
  vi.mocked(api.post).mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
  try {
    const opening = sideChatsApi.create('theme-studio', controller.signal)
    const calls = vi.mocked(api.post).mock.calls
    const { sideChatId } = calls[calls.length - 1]![1] as { sideChatId: string }
    vi.mocked(getApiUrl).mockImplementation(path => 'https://b.test' + path)
    controller.abort()
    const countAtAbort = request.mock.calls.length
    fail(controller.signal.reason)
    await expect(opening).rejects.toBe(controller.signal.reason)
    expect(countAtAbort).toBe(1)
    expect(request).toHaveBeenCalledExactlyOnceWith(
      'https://a.test/api/sessions/theme-studio/side-chats/side-' + sideChatId,
      expect.objectContaining({ method: 'DELETE', keepalive: true }),
    )
  } finally { request.mockRestore() }
})

it('releases an uncertain POST but detaches the early cleanup after a successful handoff', async () => {
  const release = vi.fn(async () => {})
  const binding = vi.spyOn(sideChatsApi, 'bindStudioCleanup').mockReturnValue(release)
  try {
    vi.mocked(api.post).mockRejectedValueOnce(new TypeError('response lost'))
    await expect(sideChatsApi.create('theme-studio')).rejects.toThrow('response lost')
    expect(release).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^side-[a-f0-9-]{36}$/))
    const controller = new AbortController()
    vi.mocked(api.post).mockResolvedValueOnce({ sessionId: 'side-live' })
    await sideChatsApi.create('theme-studio', controller.signal)
    controller.abort()
    expect(release).toHaveBeenCalledOnce()
  } finally { binding.mockRestore() }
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
