import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExpertiseSelection } from '../../../src/shared/expertise'
import { checkUserMessageBudget, userMessageFrame } from './userMessageBudget'
import { isPublicAccessRuntime } from './publicAccessRuntime'

vi.mock('./publicAccessRuntime', () => ({ isPublicAccessRuntime: vi.fn() }))
const phone = vi.hoisted(() => ({ current: null as null | { remote: boolean } }))
vi.mock('./phoneWorkspace', () => ({
  getPhoneWorkspace: () => phone.current,
  isPhoneWorkspaceMode: () => phone.current !== null,
}))

beforeEach(() => { phone.current = null })

describe('user message transport limits', () => {
  it('charges the original expertise snapshot together with attachments, references and delivery identity', () => {
    vi.mocked(isPublicAccessRuntime).mockReturnValue(false)
    const draft: ExpertiseSelection = { version: 1, ids: ['research', 'coding'] }
    const frame = userMessageFrame('复核 "🌏"', [{ type: 'image', data: 'AA==' }], [{ sessionId: 'ref' }], true, draft)
    const clientMessageId = '4294967295-4294967295-4294967295-4294967295'
    const expected = {
      type: 'user_message', content: '复核 "🌏"', attachments: [{ type: 'image', data: 'AA==' }],
      sessionReferences: [{ sessionId: 'ref' }], ultracode: true, clientMessageId,
      expertise: { version: 1, ids: ['research', 'coding'] },
    }
    draft.ids.splice(0, 2, 'writing')
    const bytes = new TextEncoder().encode(JSON.stringify(expected)).byteLength
    const preflightBytes = new TextEncoder().encode(JSON.stringify(frame)).byteLength
    expect(checkUserMessageBudget(frame, preflightBytes / (1024 * 1024))).toBe(true)
    frame.clientMessageId = clientMessageId
    expect(checkUserMessageBudget(frame, preflightBytes / (1024 * 1024))).toBe(false)
    expect(checkUserMessageBudget(frame, (bytes - 1) / (1024 * 1024))).toBe(false)
    expect(checkUserMessageBudget(frame, bytes / (1024 * 1024))).toBe(true)
    expect(frame).toEqual(expected)
  })

  it('keeps general and legacy prompts on the original wire format', () => {
    const legacy = userMessageFrame('again')
    expect(userMessageFrame('again', undefined, [], false, { version: 1, ids: [] })).toEqual(legacy)
    expect(JSON.stringify(legacy)).toBe('{"type":"user_message","content":"again"}')
  })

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
