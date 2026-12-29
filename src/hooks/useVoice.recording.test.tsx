import { expect, mock, spyOn, test } from 'bun:test'
import { renderTestTerminal } from '../../tests/fixtures/terminal.js'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import { useGetVoiceState, useSetVoiceState, useVoiceState, VoiceProvider } from '../context/voice.js'
import * as audio from '../services/voice.js'
import * as terms from '../services/voiceKeyterms.js'
import * as stream from '../services/voiceStreamSTT.js'
import * as settings from '../utils/settings/settings.js'
import { withTimeout } from '../utils/sleep.js'
import { useVoice } from './useVoice.js'

test('voice selectors redraw on transcript changes and ignore unrelated audio levels', async () => {
  const transcripts: string[] = []
  let update: ReturnType<typeof useSetVoiceState> | undefined
  function Probe() {
    update = useSetVoiceState()
    const transcript = useVoiceState(state => state.voiceInterimTranscript)
    transcripts.push(transcript)
    return null
  }
  await using app = renderTestTerminal(<VoiceProvider><Probe /></VoiceProvider>)
  await setImmediate()
  if (!update) throw new Error('Expected a mounted voice provider')
  update(state => ({ ...state, voiceAudioLevels: [0.25] }))
  await setImmediate()
  expect(transcripts).toEqual([''])
  update(state => ({ ...state, voiceInterimTranscript: 'review' }))
  await setImmediate()
  expect(transcripts).toEqual(['', 'review'])
})

const microphoneError = 'No audio detected from microphone. Check that the correct input device is selected ' +
  'and that EchoFlow AgentMates has microphone access.'

test.each([
  { scenario: 'disabled voice input', duration: 0 },
  { scenario: 'silent microphone', duration: 2_001, error: microphoneError },
  { scenario: 'short tap', duration: 2_000 },
  { scenario: 'audio without words', duration: 3_000, error: 'No speech detected.' },
  { scenario: 'pending connection', duration: 3_000, error: 'Voice connection failed. Check your network and try again.' },
  { scenario: 'dictated message', duration: 3_000 },
])('hold-to-talk release handles $scenario and returns to idle', async ({ scenario, duration, error }) => {
  const onTranscript = mock()
  const onError = mock()
  const send = mock()
  const close = mock()
  const finishing = Promise.withResolvers<void>()
  const finalize = mock(async () => {
    finishing.resolve()
    return 'ws_close' as const
  })
  const connection = { send, close, finalize, isConnected: () => true }
  const enabled = scenario !== 'disabled voice input'
  const pending = scenario === 'pending connection'
  const speech = scenario === 'dictated message'
  let press!: ReturnType<typeof useVoice>['handleKeyEvent']
  let read!: ReturnType<typeof useGetVoiceState>
  function Probe() {
    read = useGetVoiceState()
    press = useVoice({ onTranscript, onError, enabled, focusMode: false }).handleKeyEvent
    return null
  }

  const now = Date.now()
  const clock = spyOn(Date, 'now').mockReturnValue(now)
  const recorder = spyOn(audio, 'startRecording').mockResolvedValue(true)
  const stop = spyOn(audio, 'stopRecording').mockImplementation(() => {})
  const connect = spyOn(stream, 'connectVoiceStream').mockImplementation(async callbacks => {
    if (!pending) callbacks.onReady(connection)
    return connection
  })
  const spies = [
    clock, recorder, stop, connect,
    spyOn(audio, 'checkRecordingAvailability').mockResolvedValue({ available: true, reason: null }),
    spyOn(stream, 'isVoiceStreamAvailable').mockReturnValue(true),
    spyOn(terms, 'getVoiceKeyterms').mockResolvedValue([]),
    spyOn(settings, 'getInitialSettings').mockReturnValue({ language: 'en-US' }),
  ]
  try {
    await using app = renderTestTerminal(<VoiceProvider><Probe /></VoiceProvider>)
    await setImmediate()
    press()
    await setImmediate()
    if (!enabled) {
      expect(read().voiceState).toBe('idle')
      expect(recorder).not.toHaveBeenCalled()
      expect(connect).not.toHaveBeenCalled()
      expect(onTranscript).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
      return
    }
    expect(read().voiceState).toBe('recording')
    expect(recorder).toHaveBeenCalledTimes(1)
    expect(connect).toHaveBeenCalledTimes(1)
    const [capture, endCapture] = recorder.mock.calls[0]!
    const [callbacks] = connect.mock.calls[0]!
    const pcm = Buffer.alloc(320)
    if (speech || scenario === 'audio without words') pcm.fill(0x20)
    capture(pcm)
    expect(send.mock.calls).toEqual(pending ? [] : [[pcm]])
    if (speech) {
      callbacks.onTranscript(' hello ', true)
      callbacks.onTranscript(' world ', true)
      expect(read().voiceInterimTranscript).toBe('hello world')
    }
    clock.mockReturnValue(now + duration)
    if (scenario === 'silent microphone') {
      // An auto-repeat followed by a gap uses the actual key-release timer.
      press()
      await withTimeout(finishing.promise, 1_500, 'Release did not finish the recording')
    } else {
      endCapture()
      expect(read().voiceState).toBe('processing')
    }
    await setImmediate()
    expect(read().voiceState).toBe('idle')
    expect(read().voiceInterimTranscript).toBe('')
    expect(onError.mock.calls).toEqual(error ? [[error]] : [])
    expect(onTranscript.mock.calls).toEqual(speech ? [['hello world']] : [])
    expect(stop).toHaveBeenCalledTimes(1)
    expect(finalize).toHaveBeenCalledTimes(pending ? 0 : 1)
    if (pending) callbacks.onReady(connection)
    expect(close).toHaveBeenCalledTimes(1)
    expect(connect).toHaveBeenCalledTimes(1)
  } finally {
    await setImmediate()
    for (const spy of spies.reverse()) spy.mockRestore()
  }
})
