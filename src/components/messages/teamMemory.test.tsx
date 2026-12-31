import '../../../preload.ts'
import { feature } from 'bun:bundle'
import { expect, test } from 'bun:test'
import React from 'react'
import { Text } from '../../ink.js'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import { renderToScreen } from '../../ink/render-to-screen.js'
import { cellAtIndex } from '../../ink/screen.js'
import type { CollapsedReadSearchGroup, SystemMemorySavedMessage } from '../../types/message.js'
import { createMemorySavedMessage, EMPTY_LOOKUPS } from '../../utils/messages.js'
import { CollapsedReadSearchContent } from './CollapsedReadSearchContent.js'
import { SystemTextMessage } from './SystemTextMessage.js'
import { TeamMemCountParts } from './teamMemCollapsed.js'

function frame(node: React.ReactElement) {
  const { screen } = renderToScreen(
    <TerminalSizeContext.Provider value={{ columns: 120, rows: 48 }}>{node}</TerminalSizeContext.Provider>,
    120,
  )
  return Array.from({ length: screen.width * screen.height }, (_, i) => cellAtIndex(screen, i).char)
    .join('').replace(/\s+/g, ' ').trim()
}

function saved(message: SystemMemorySavedMessage) {
  return frame(<SystemTextMessage message={message} addMargin={false} verbose={false} isTranscriptMode />)
}

const history: CollapsedReadSearchGroup = {
  type: 'collapsed_read_search',
  uuid: '11111111-1111-4111-8111-111111111111',
  timestamp: '2026-01-01T00:00:00Z',
  messages: [],
  displayMessage: {
    type: 'assistant',
    uuid: '22222222-2222-4222-8222-222222222222',
    timestamp: '2026-01-01T00:00:00Z',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'read', name: 'Read', input: {} }] },
  },
  readCount: 0, searchCount: 0, listCount: 0, replCount: 0,
  memoryReadCount: 0, memorySearchCount: 0, memoryWriteCount: 0,
  readFilePaths: [], searchArgs: [],
}

function collapsed(message: CollapsedReadSearchGroup) {
  return frame(
    <CollapsedReadSearchContent message={message} inProgressToolUseIDs={new Set()}
      shouldAnimate={false} verbose={false} tools={[]} lookups={EMPTY_LOOKUPS} isActiveGroup={false} />,
  )
}

test('history without team counts keeps saved files and omits empty groups', () => {
  const text = saved(createMemorySavedMessage(['/fixture/notes.md']))
  expect(text).toContain('Saved 1 memory')
  expect(text).toContain('notes.md')
  expect(collapsed(history)).toBe('')
  expect(frame(<Text>Before<TeamMemCountParts message={history} hasPrecedingParts /></Text>)).toBe('Before')
})

test('mixed saved history shows the team breakdown only when enabled', () => {
  const text = saved({
    ...createMemorySavedMessage(['/fixture/one.md', '/fixture/two.md']),
    teamCount: 1, verb: 'Improved',
  })
  expect(text).toContain(feature('TEAMMEM') ? 'Improved 1 memory · 1 team memory' : 'Improved 2 memories')
  expect(text).toContain('one.md')
  expect(text).toContain('two.md')
  expect(text).not.toContain('/fixture/')
})

test('team-only and mixed groups respect the feature flag during replay', () => {
  const team = { ...history, teamMemoryReadCount: 1 }
  const mixed = collapsed({ ...team, memoryReadCount: 2 })
  if (feature('TEAMMEM')) {
    expect(collapsed(team)).toContain('Recalled 1 team memory')
    expect(mixed).toContain('Recalled 2 memories, recalled 1 team memory')
  } else {
    expect(collapsed(team)).toBe('')
    expect(mixed).toContain('Recalled 2 memories')
    expect(mixed).not.toContain('team')
  }
})

test('team nodes preserve order, separators and tense for history and active groups', () => {
  const message = { ...history, teamMemoryReadCount: 1, teamMemorySearchCount: 1, teamMemoryWriteCount: 2 }
  expect(frame(
    <Text><TeamMemCountParts message={message} hasPrecedingParts={false} isActiveGroup={false} /></Text>,
  )).toBe('Recalled 1 team memory, searched team memories, wrote 2 team memories')
  expect(frame(
    <Text>Reading 1 file<TeamMemCountParts message={message} hasPrecedingParts isActiveGroup /></Text>,
  )).toBe('Reading 1 file, recalling 1 team memory, searching team memories, writing 2 team memories')
})
