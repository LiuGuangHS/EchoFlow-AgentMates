import { expect, test } from 'bun:test'
import { matchPromptCommand, parsePromptCommandContext } from './promptCommand.js'

const agent = { kind: 'agent', name: 'debugger' } as const
const workflow = { kind: 'workflow', name: 'tools:audit' } as const

test('a single menu pick follows the argument, never a changed command or a typed line', () => {
  expect(matchPromptCommand('/agent debugger 检查', { ...agent, extra: true })).toEqual(agent)
  expect(matchPromptCommand('/tools:audit', workflow)).toEqual(workflow)
  expect(matchPromptCommand('/tools:audit 检查', undefined)).toBeUndefined()
  expect(matchPromptCommand('/agent debugger2 检查', agent)).toBeUndefined()
  expect(matchPromptCommand('/agent debugger 检查', workflow)).toBeUndefined()
  expect(matchPromptCommand('/tools:audit 检查', { ...workflow, kind: 'skill' })).toBeUndefined()
  expect(matchPromptCommand('/agent debugger 检查', { kind: 'agent', name: 'debugger 检查' })).toBeUndefined()
})

test('the full composer prefix is measured in UTF-16 and cannot end inside quoted content', () => {
  const prefix = 'Referenced chat context:\nUser message:\n```\n📎\n\n/agent debugger quoted\n```\n\n'
  const selected = { ...agent, contextLength: prefix.length }
  const input = prefix + '/agent debugger actual'
  expect(matchPromptCommand(input, selected)).toEqual(selected)
  expect(parsePromptCommandContext(prefix)).toEqual([{ sourceRole: 'user', quote: '📎\n\n/agent debugger quoted' }])
  for (const contextLength of [prefix.indexOf('/agent'), -1, NaN, 1.5, prefix.length + 1, input.length]) {
    expect(matchPromptCommand(input, { ...agent, contextLength })).toBeUndefined()
  }
  const malformed = 'Referenced workspace context:\nordinary text\n\n'
  expect(matchPromptCommand(malformed + '/agent debugger', { ...agent, contextLength: malformed.length })).toBeUndefined()
})

test('selection-only locations do not consume the following chat quote or trim the selected lines', () => {
  const prefix = [
    'Referenced workspace context:', '@"src/a.ts:new:L1-L2":', '```typescript', '  value  ', '```',
    '@"b.ts":', 'Comment: first', '  next', 'Referenced chat context:', 'Assistant message:',
    '````', '```', '  answer', '````', '', '',
  ].join('\n')
  expect(parsePromptCommandContext(prefix)).toEqual([
    { location: 'src/a.ts:new:L1-L2', quote: '  value  ' },
    { location: 'b.ts', note: 'first\n  next' },
    { sourceRole: 'assistant', quote: '```\n  answer' },
  ])
  expect(parsePromptCommandContext(prefix.replace('  answer', '````'))).toBeUndefined()
})
