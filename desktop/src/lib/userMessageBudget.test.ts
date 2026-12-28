import { beforeEach, describe, expect, it, vi } from 'vitest'
import { checkUserMessageBudget, userMessageFrame } from './userMessageBudget'
import { isPublicAccessRuntime } from './publicAccessRuntime'

vi.mock('./publicAccessRuntime', () => ({ isPublicAccessRuntime: vi.fn() }))
const phone = vi.hoisted(() => ({ current: null as null | { remote: boolean } }))
vi.mock('./phoneWorkspace', () => ({ getPhoneWorkspace: () => phone.current }))

beforeEach(() => { phone.current = null })

describe('user message transport limits', () => {
  it.each([true, false])('checks the native transport before consuming a draft (remote=%s)', remote => {
    vi.mocked(isPublicAccessRuntime).mockReturnValue(false)
    phone.current = { remote }
    const frame = userMessageFrame('中文', [{ type: 'image', data: 'AA==' }])
    const bytes = new TextEncoder().encode(JSON.stringify({ cseq: Number.MAX_SAFE_INTEGER, ...frame })).length
    frame.content += 'x'.repeat((remote ? 1 : 8) * 1024 * 1024 - bytes - 1)
    expect(checkUserMessageBudget(frame)).toBe(true)
    frame.content += 'x'
    expect(checkUserMessageBudget(frame)).toBe(false)
  })

  it.each([1, 4, 16])('accepts exactly %i MiB including escaped content and rejects one more byte', limit => {
    vi.mocked(isPublicAccessRuntime).mockReturnValue(limit === 1)
    const frame = userMessageFrame('🌏"', [{ type: 'image', data: 'AA==' }], [{ sessionId: 'reference' }])
    const remaining = limit * 1024 * 1024 - new TextEncoder().encode(JSON.stringify(frame)).length
    frame.content += 'x'.repeat(remaining)
    const maxMiB = limit === 4 ? 4 : undefined
    expect(checkUserMessageBudget(frame, maxMiB)).toBe(true)
    frame.content += 'x'
    expect(checkUserMessageBudget(frame, maxMiB)).toBe(false)
  })
})
