import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as costTracker from '../cost-tracker.js'
import { createUserMessage } from '../utils/messages.js'
import * as modelCost from '../utils/modelCost.js'
import { StreamEndedEarlyError } from './api/streamFallback.js'
import { type StreamQueryMessage, withStreamRetry } from './api/streamRetry.js'
import { RetriableStreamError } from './api/withRetry.js'
import { withStreamingVCR } from './vcr.js'

test('a recorded retry replays the fallback and terminal stream error without another request', async () => {
  using calculateCost = spyOn(modelCost, 'calculateUSDCost').mockReturnValue(0)
  using addCost = spyOn(costTracker, 'addToTotalSessionCost').mockReturnValue(0)
  const root = await mkdtemp(join(tmpdir(), 'stream-replay-'))
  const previous = {
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    CLAUDE_CODE_MAX_RETRIES: process.env.CLAUDE_CODE_MAX_RETRIES,
    CLAUDE_STREAM_TRANSIENT_RETRY_MAX: process.env.CLAUDE_STREAM_TRANSIENT_RETRY_MAX,
    CLAUDE_CODE_TEST_FIXTURES_ROOT: process.env.CLAUDE_CODE_TEST_FIXTURES_ROOT,
    VCR_RECORD: process.env.VCR_RECORD,
    NODE_ENV: process.env.NODE_ENV,
  }
  try {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
    process.env.CLAUDE_CODE_MAX_RETRIES = '1'
    process.env.CLAUDE_STREAM_TRANSIENT_RETRY_MAX = '1'
    process.env.NODE_ENV = 'test'
    process.env.CLAUDE_CODE_TEST_FIXTURES_ROOT = root
    process.env.VCR_RECORD = '1'
    const input = [createUserMessage({ content: 'fixture request' })]
    let requests = 0
    async function* attempt(): AsyncGenerator<StreamQueryMessage, void> {
      requests++
      yield {
        type: 'stream_event',
        event: {
          type: 'content_block_delta', index: 0,
          delta: { type: 'text_delta', text: `partial ${requests}` },
        },
      }
      throw new RetriableStreamError(new StreamEndedEarlyError('incomplete'), [], 'transport')
    }
    const stream = () => withStreamRetry(attempt, 'test-model', input, { sleep: async () => {} })
    const recorded = await Array.fromAsync(withStreamingVCR(input, stream))
    expect(requests).toBe(2)
    const replayed = await Array.fromAsync(withStreamingVCR(input, stream))
    expect(requests).toBe(2)
    expect(replayed[1]).toEqual(recorded[1])
    expect(calculateCost).toHaveBeenCalledTimes(1)
    expect(addCost).toHaveBeenCalledTimes(1)
    for (const events of [recorded, replayed]) {
      expect(events).toHaveLength(5)
      expect(events[0]).toMatchObject({ type: 'stream_event', event: { delta: { text: 'partial 1' } } })
      expect(events[1]).toMatchObject({ type: 'system', subtype: 'streaming_fallback', cause: 'stream_retry' })
      expect(events[2]).toMatchObject({ type: 'system', subtype: 'api_error', retryAttempt: 1, maxRetries: 1 })
      expect(events[3]).toMatchObject({ type: 'stream_event', event: { delta: { text: 'partial 2' } } })
      const terminal = events[4]
      expect(terminal).toMatchObject({
        type: 'assistant', isApiErrorMessage: true, error: 'unknown',
        businessErrorCode: 'upstream_stream_interrupted',
      })
      if (terminal?.type !== 'assistant') throw new Error('Missing terminal assistant error')
      expect(JSON.parse(terminal.errorDetails!)).toEqual({ reason: 'incomplete', retries: 1 })
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  }
})
