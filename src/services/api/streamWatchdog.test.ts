import { describe, expect, test } from 'bun:test'
import {
  type ConnectorTextBlock,
  type ConnectorTextDelta,
  isConnectorTextBlock,
  readConnectorText,
  readConnectorTextDelta,
} from '../../types/connectorText.js'
import {
  StreamWatchdogTimeoutError,
  createStreamWatchdogState,
} from './streamWatchdog.js'

describe('stream watchdog state', () => {
  test('timeout diagnostics keep the phase and retry decision from the captured snapshot', () => {
    const state = createStreamWatchdogState()
    const initial = state.createTimeoutError('idle', 10_000)
    state.recordEvent({ type: 'message_start' })
    const waiting = state.createTimeoutError('idle', 10_000)
    state.recordEvent({ type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use' } })
    state.recordEvent({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{' } })
    const partial = state.createTimeoutError('idle', 10_000)

    for (const [error, phase, safeToRetry] of [
      [initial, 'before_first_event', true],
      [waiting, 'before_content', true],
      [partial, 'mid_stream', false],
    ] as const) {
      expect(error.phase).toBe(phase)
      expect(error.streamSnapshot.phase).toBe(phase)
      expect(error.toDiagnosticData()).toEqual({
        ...error.streamSnapshot, reason: 'idle', code: 'STREAM_IDLE_TIMEOUT', timeoutMs: 10_000, safeToRetry,
      })
    }
  })

  test('connector text uses the wire field for streaming, including an empty initial block', () => {
    const state = createStreamWatchdogState()
    const initial: ConnectorTextBlock = { type: 'connector_text', connector_text: '' }
    const delta: ConnectorTextDelta = { type: 'connector_text_delta', connector_text: 'ready' }
    expect(readConnectorText(initial)).toBe('')
    expect(readConnectorText({ type: 'connector_text', text: 'historical' })).toBe('historical')
    expect(isConnectorTextBlock({ type: 'connector_text', signature: 'opaque' })).toBe(true)
    expect(readConnectorText({ type: 'connector_text', connector_text: [] })).toBeUndefined()
    expect(readConnectorText({ type: 'text', text: 'plain' })).toBeUndefined()
    expect(readConnectorTextDelta(delta)).toBe('ready')
    expect(readConnectorTextDelta({ type: 'text_delta' })).toBeUndefined()
    expect(() => readConnectorTextDelta({ type: 'connector_text_delta' })).toThrow('Invalid connector_text delta')
    expect(state.recordEvent({ type: 'content_block_start', index: 0, content_block: initial })).toBe(false)
    expect(state.recordEvent({ type: 'content_block_delta', index: 0, delta })).toBe(true)
    expect(state.snapshot()).toMatchObject({ textDeltaCount: 1, contentDeltaCount: 1 })
  })

  test('keeps the first-token budget until content deltas arrive', () => {
    const state = createStreamWatchdogState()

    expect(state.recordEvent({ type: 'message_start' })).toBe(false)
    expect(state.recordEvent({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking' },
    })).toBe(false)

    expect(state.hasContentDelta()).toBe(false)
    expect(state.snapshot().phase).toBe('before_content')

    expect(state.recordEvent({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'working' },
    })).toBe(true)

    expect(state.hasContentDelta()).toBe(true)
    expect(state.snapshot()).toMatchObject({
      phase: 'mid_stream',
      eventCount: 3,
      contentDeltaCount: 1,
      thinkingDeltaCount: 1,
      lastEventType: 'content_block_delta',
      lastDeltaType: 'thinking_delta',
      lastBlockType: 'thinking',
    })
  })

  test('describes a stream that started but never produced content', () => {
    const state = createStreamWatchdogState()
    state.recordEvent({ type: 'message_start' })
    state.recordEvent({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking' },
    })

    const error = state.createTimeoutError('idle', 600_000)

    expect(error).toBeInstanceOf(StreamWatchdogTimeoutError)
    expect(error.code).toBe('STREAM_IDLE_TIMEOUT')
    expect(error.phase).toBe('before_content')
    expect(error.safeToRetryStream()).toBe(true)
    expect(error.message).toContain('stream started but no content was received')
    expect(error.message).toContain('last event: content_block_start')
  })

  test('describes a provider stream that stalls after partial output', () => {
    const state = createStreamWatchdogState()
    state.recordEvent({ type: 'message_start' })
    state.recordEvent({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text' },
    })
    state.recordEvent({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'writing HTML report, partial' },
    })

    const error = state.createTimeoutError('idle', 240_000)

    expect(error.code).toBe('STREAM_IDLE_TIMEOUT')
    expect(error.phase).toBe('mid_stream')
    expect(error.safeToRetryStream()).toBe(true)
    expect(error.message).toContain('Provider stream stalled after partial response')
    expect(error.message).toContain('last event: text_delta')
    expect(error.message).not.toContain('no chunks received')
  })

  test('retries a local tool block whether partial or completed, since it is held until the response completes', () => {
    const state = createStreamWatchdogState()
    state.recordEvent({ type: 'message_start' })
    state.recordEvent({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use' },
    })

    expect(state.createTimeoutError('idle', 240_000).safeToRetryStream()).toBe(true)

    state.recordEvent({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"file_path":' },
    })
    expect(state.createTimeoutError('idle', 240_000).safeToRetryStream()).toBe(true)

    state.recordEvent({ type: 'content_block_stop', index: 0 })
    const error = state.createTimeoutError('idle', 240_000)

    expect(error.phase).toBe('mid_stream')
    expect(error.streamSnapshot.localToolUseCompleted).toBe(true)
    expect(error.safeToRetryStream()).toBe(true)
  })

  test('never retries after server-side tool activity begins', () => {
    const state = createStreamWatchdogState()
    state.recordEvent({ type: 'message_start' })
    state.recordEvent({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'server_tool_use' },
    })

    const error = state.createTimeoutError('idle', 240_000)

    expect(error.safeToRetryStream()).toBe(false)
  })

  test('classifies max-duration aborts separately from idle aborts', () => {
    const state = createStreamWatchdogState()
    state.recordEvent({ type: 'message_start' })
    state.recordEvent({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text' },
    })
    state.recordEvent({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'partial' },
    })

    const error = state.createTimeoutError('max_duration', 600_000)

    expect(error.code).toBe('STREAM_MAX_DURATION')
    expect(error.phase).toBe('mid_stream')
    expect(error.safeToRetryStream()).toBe(false)
    expect(error.message).toContain('Stream max duration exceeded')
    expect(error.message).toContain('last event: text_delta')
  })

  test('does not retry a tool input that exceeded its generation budget', () => {
    const state = createStreamWatchdogState()
    state.recordEvent({ type: 'message_start' })
    state.recordEvent({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use' },
    })
    state.recordEvent({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"content":"partial' },
    })

    const error = state.createTimeoutError('tool_input_duration', 120_000)

    expect(error.code).toBe('STREAM_TOOL_INPUT_DURATION')
    expect(error.safeToRetryStream()).toBe(false)
    expect(error.message).toContain('Tool input generation exceeded 120s')
    expect(error.message).toContain('last event: input_json_delta')
  })
})
