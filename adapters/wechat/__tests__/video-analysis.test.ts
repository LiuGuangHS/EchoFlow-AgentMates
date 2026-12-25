import { afterEach, expect, it, spyOn } from 'bun:test'
import { handleVoiceApi } from '../../../src/server/api/voice.js'
import { FakeProvider, memoryPreferencesStore } from '../../../src/server/services/voice/__tests__/fakeProvider.js'
import { VoiceProviderRegistry } from '../../../src/server/services/voice/registry.js'
import { VoiceService } from '../../../src/server/services/voice/voiceService.js'
import * as tools from '../media-tools.js'
import { analyzeVideos } from '../video-analysis.js'

const video = { type: 'file', mimeType: 'video/mp4', path: '/fixture/movie.mp4' } as const
const base = 'http://fixture.invalid'
const originalFetch = globalThis.fetch
const originalToken = process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN
const signal = new AbortController().signal

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalToken === undefined) delete process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN
  else process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = originalToken
})

function fakeTools(duration: number, audio = true) {
  const streams = [{ codec_type: 'video' }]
  if (audio) streams.push({ codec_type: 'audio' })
  return spyOn(tools, 'runMediaTool').mockImplementation(async (tool, args) => {
    if (tool === 'ffprobe') return Buffer.from(JSON.stringify({ format: { duration }, streams }))
    return args.includes('s16le') ? Buffer.alloc(30 * 32_000) : Buffer.from('jpeg')
  })
}

it('samples across a long video and sends canonical segments through the voice API', async () => {
  const runner = fakeTools(600)
  const registry = new VoiceProviderRegistry()
  const provider = new FakeProvider({ id: 'fixture', text: '离线转写', needsAssets: false })
  registry.register(provider)
  const service = new VoiceService({ registry, preferences: memoryPreferencesStore({ providerId: 'fixture' }) })
  process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = 'fixture-token'
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init)
    expect(request.url).toBe(base + '/api/voice/transcribe')
    expect(request.headers.get('Authorization')).toBe('Bearer fixture-token')
    expect(request.redirect).toBe('error')
    return handleVoiceApi(request, new URL(request.url), ['api', 'voice', 'transcribe'], service)
  }) as typeof fetch
  try {
    const result = await analyzeVideos([video], base, signal)
    expect(result.frames).toHaveLength(6)
    expect(result.frames[0]?.name).toBe('video-1-50.00s.jpg')
    expect(result.frames[5]?.name).toBe('video-1-550.00s.jpg')
    expect(result.notes.filter(line => line.includes('离线转写'))).toHaveLength(4)
    expect(result.notes.at(-1)).toContain('[510.00–540.00 秒]')
    expect(provider.transcribeCalls.map(call => call.bytes)).toEqual(Array(4).fill(960044))
    expect(result.warnings.join()).toContain('预算')
    const segments = runner.mock.calls.filter(([, args]) => args.includes('s16le'))
    expect(segments.map(([, args]) => args[args.indexOf('-ss') + 1])).toEqual(['60.000', '210.000', '360.000', '510.000'])
  } finally {
    runner.mockRestore()
  }
})

it('bounds work across attachments and preserves images when voice is unavailable', async () => {
  const runner = fakeTools(80)
  let calls = 0
  globalThis.fetch = (async input => {
    expect(String(input)).toBe(base + '/api/voice/transcribe')
    calls++
    return new Response(null, { status: 409 })
  }) as typeof fetch
  try {
    const result = await analyzeVideos(Array(8).fill(video), base, signal)
    expect(result.frames).toHaveLength(6)
    expect(calls).toBe(4)
    expect(result.warnings.join()).toContain('语音模型')
  } finally {
    runner.mockRestore()
  }
})

it('skips transcription on silent clips', async () => {
  const runner = fakeTools(3, false)
  try {
    const result = await analyzeVideos([video], base, signal)
    expect(result.frames).toHaveLength(1)
    expect(result.notes.join()).toContain('无音轨')
    expect(runner).toHaveBeenCalledTimes(2)
  } finally {
    runner.mockRestore()
  }
})

it('keeps frames on timeout and propagates explicit cancellation during transcription', async () => {
  const runner = fakeTools(3)
  try {
    for (const reason of ['TimeoutError', 'AbortError']) {
      const controller = new AbortController()
      globalThis.fetch = (async input => {
        expect(String(input)).toBe(base + '/api/voice/transcribe')
        controller.abort(new DOMException('fixture', reason))
        return new Promise<Response>(() => {})
      }) as typeof fetch
      const pending = analyzeVideos([video], base, controller.signal)
      if (reason === 'AbortError') await expect(pending).rejects.toThrow('fixture')
      else {
        const result = await pending
        expect(result.frames).toHaveLength(1)
        expect(result.warnings.join()).toContain('超时')
      }
    }
  } finally {
    runner.mockRestore()
  }
})
