import '../../preload.ts'
import { expect, test } from 'bun:test'
import { PRODUCT_NAME } from '../utils/productIdentity.generated.js'
import { checkRecordingAvailability } from './voice.js'

test('remote sessions direct the user to the local application for microphone access', async () => {
  const previous = process.env.CLAUDE_CODE_REMOTE
  process.env.CLAUDE_CODE_REMOTE = '1'
  try {
    const result = await checkRecordingAvailability()
    expect(result.available).toBe(false)
    expect(result.reason).toContain('microphone')
    expect(result.reason).toContain(`run ${PRODUCT_NAME} locally`)
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_REMOTE
    else process.env.CLAUDE_CODE_REMOTE = previous
  }
})
