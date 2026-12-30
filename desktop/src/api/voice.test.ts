import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as phone from '../lib/phoneWorkspace'
import { ApiError, getDefaultBaseUrl, setAuthToken, setBaseUrl } from './client'
import { endConnection } from './connectionLifetime'
import { voiceApi } from './voice'

const wav = new Blob([new Uint8Array(48)], { type: 'audio/wav' })
const options = { providerId: 'sensevoice-local', language: 'zh' } as const
const desktopModelOperations = [
  ['preferences', () => voiceApi.updatePreferences({ language: 'yue' })],
  ['prepare', () => voiceApi.prepare(options.providerId)],
  ['cancel', () => voiceApi.cancelPrepare(options.providerId)],
  ['status', () => voiceApi.providerStatus(options.providerId)],
  ['remove', () => voiceApi.removeAssets(options.providerId)],
  ['correction', () => voiceApi.correct('fixture transcript')],
] as const

async function caught(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError)
    return error as ApiError
  }
  throw new Error('expected transcribe to reject')
}

describe('voiceApi.transcribe', () => {
  afterEach(() => {
    setAuthToken(null)
    setBaseUrl(getDefaultBaseUrl())
    vi.restoreAllMocks()
  })

  it('posts the WAV as the raw body with the provider and language in the query', async () => {
    setBaseUrl('http://127.0.0.1:49237')
    setAuthToken('token-1')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ text: 'hello', audioSeconds: 1, inferenceSeconds: 0.1 }),
    )

    await expect(voiceApi.transcribe(wav, options)).resolves.toEqual({
      text: 'hello',
      audioSeconds: 1,
      inferenceSeconds: 0.1,
    })

    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toBe('http://127.0.0.1:49237/api/voice/transcribe?provider=sensevoice-local&language=zh')
    expect(init).toMatchObject({ method: 'POST', body: wav })
    expect(init!.headers).toMatchObject({ 'Content-Type': 'audio/wav', Authorization: 'Bearer token-1' })
  })

  it('keeps the error code from a JSON error body', async () => {
    setBaseUrl('http://127.0.0.1:49237')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ error: 'voice/not-ready', message: 'not ready' }, { status: 409 }),
    )

    const error = await caught(voiceApi.transcribe(wav, options))

    expect(error.status).toBe(409)
    expect(error.body).toEqual({ error: 'voice/not-ready', message: 'not ready' })
  })

  it('keeps the status and raw text when the error body is not JSON', async () => {
    setBaseUrl('http://127.0.0.1:49237')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html>Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }),
    )

    const error = await caught(voiceApi.transcribe(wav, options))

    expect(error.status).toBe(502)
    expect(error.body).toBe('<html>Bad Gateway</html>')
  })
})

describe('desktop model receipts', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('returns the current desktop preference receipt unchanged', async () => {
    const body = { preferences: { language: 'yue', enabled: true } }
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(body))
    await expect(voiceApi.updatePreferences({ language: 'yue' })).resolves.toEqual(body)
    expect(request).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/api\/voice\/preferences$/),
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ language: 'yue' }) }))
  })

  it.each(desktopModelOperations)('discards a stale %s receipt without replaying the action', async (_, perform) => {
    const reply = Promise.withResolvers<Response>()
    const request = vi.spyOn(globalThis, 'fetch').mockReturnValue(reply.promise)
    const pending = perform()
    endConnection()
    reply.resolve(Response.json({ previous: true }))
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(request).toHaveBeenCalledOnce()
  })
})

describe('phone voice transport', () => {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  const request = vi.fn<typeof workspace.request>()

  beforeEach(() => {
    workspace.connected = true
    workspace.voice = true
    workspace.projectRoot = undefined
    vi.stubEnv('MODE', 'phone-workspace')
    vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
    vi.spyOn(workspace, 'request').mockImplementation(request)
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected browser request'))
    request.mockReset().mockImplementation(async () => Response.json({ text: 'ready' }))
  })

  afterEach(() => {
    try {
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
    }
  })

  it.each(desktopModelOperations)('keeps desktop model %s off the paired port', async (_, perform) => {
    await expect(perform()).rejects.toMatchObject({ status: 403 })
    expect(request).not.toHaveBeenCalled()
  })

  it.each(['legacy', 'standalone'])('checks the paired voice capability before accessing audio on a %s host', async host => {
    if (host === 'legacy') workspace.voice = false
    else workspace.projectRoot = '/app/project'
    const read = vi.spyOn(FileReader.prototype, 'readAsDataURL')
    await expect(voiceApi.catalog()).rejects.toMatchObject({ status: 403, body: { error: 'voice/not-ready' } })
    await expect(voiceApi.transcribe(wav, options)).rejects.toMatchObject({ status: 403, body: { error: 'voice/not-ready' } })
    expect(read).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  })

  it('validates WAV type and length before using the shared phone encoder', async () => {
    const read = vi.spyOn(FileReader.prototype, 'readAsDataURL')
    for (const invalid of [new Blob([], { type: 'audio/wav' }), new Blob(['wav'], { type: 'audio/webm' })]) {
      await expect(voiceApi.transcribe(invalid, options)).rejects.toMatchObject({ status: 400, body: { error: 'voice/invalid-audio' } })
    }
    expect(read).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  })

  it('cancels conversion immediately when the computer changes', async () => {
    const abort = vi.spyOn(FileReader.prototype, 'abort')
    const pending = voiceApi.transcribe(wav, options)
    endConnection()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(abort).toHaveBeenCalledOnce()
    expect(request).not.toHaveBeenCalled()
  })

  it('checks the original connection after encoding and before posting to a replacement host', async () => {
    const read = FileReader.prototype.readAsDataURL
    vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (this: FileReader, blob) {
      this.addEventListener('loadend', endConnection, { once: true })
      read.call(this, blob)
    })
    await expect(voiceApi.transcribe(wav, options)).rejects.toMatchObject({ name: 'AbortError' })
    expect(request).not.toHaveBeenCalled()
  })

  it('does not send the previous recording to a different native port during conversion', async () => {
    const other = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    other.connected = true
    other.voice = true
    const upload = vi.spyOn(other, 'request').mockResolvedValue(Response.json({ text: 'wrong host' }))
    const pending = voiceApi.transcribe(wav, options)
    vi.mocked(phone.getPhoneTransport).mockReturnValue(other)
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(upload).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  })

  it.each(['catalog', 'transcribe'])('ignores a late %s receipt without replaying it', async operation => {
    request.mockImplementationOnce(async () => {
      endConnection()
      return Response.json({ text: 'previous computer' })
    })
    const reply = operation === 'catalog' ? voiceApi.catalog() : voiceApi.transcribe(wav, options)
    await expect(reply).rejects.toMatchObject({ name: 'AbortError' })
    expect(request).toHaveBeenCalledOnce()
  })
})
