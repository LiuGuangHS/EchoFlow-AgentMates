import '../../../preload.ts'
import type { TextBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import { feature } from 'bun:bundle'
import { expect, mock, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../../scripts/pr/test-environment.js'
import { renderTestTerminal } from '../../../tests/fixtures/terminal.js'
import { Text } from '../../ink.js'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import { renderToScreen } from '../../ink/render-to-screen.js'
import { cellAtIndex } from '../../ink/screen.js'
import { buildChildMessage } from '../../tools/AgentTool/forkSubagent.js'
import type { AttachmentMessage } from '../../types/message.js'
import { createAttachmentMessage } from '../../utils/attachments.js'
import { buildMessageLookups, createUserMessage, normalizeMessages, shouldShowUserMessage } from '../../utils/messages.js'
import { Message, type Props } from '../Message.js'

const fixture = process.env.USER_TEXT_MESSAGE_FIXTURE
if (!fixture) {
  // Bun resolves feature flags per process. Keep optional module mocks local to the fixture.
  test.each(['placeholders', 'mixed'])('replay history with three optional renderers (%s)', scenario => {
    const home = mkdtempSync(join(tmpdir(), 'user-text-history-'))
    try {
      const child = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
        '--feature=KAIROS_GITHUB_WEBHOOKS', '--feature=FORK_SUBAGENT', '--feature=UDS_INBOX',
        ...(scenario === 'mixed' ? ['--feature=EXPERIMENTAL_SKILL_SEARCH'] : []),
        'test', '--max-concurrency=1', '--timeout=20000', '--isolate', import.meta.path,
      ], {
        cwd: home,
        env: createSandboxedTestEnvironment(home, {
          PATH: process.env.PATH ?? '',
          USER_TEXT_MESSAGE_FIXTURE: scenario,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        }),
        timeout: 15_000,
      })
      expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
    } finally {
      removeTestSandbox(home, 'user-text-history')
    }
  }, 20_000)
} else {
  if (!feature('KAIROS_GITHUB_WEBHOOKS') || !feature('FORK_SUBAGENT') || !feature('UDS_INBOX')) {
    throw new Error('Expected all three optional message features')
  }
  if (feature('EXPERIMENTAL_SKILL_SEARCH') !== (fixture === 'mixed')) {
    throw new Error('Unexpected skill discovery display flag')
  }
  if (fixture === 'mixed') {
    mock.module('./UserGitHubWebhookMessage.js', () => ({
      __stubMissing: true,
      UserGitHubWebhookMessage: () => <Text>placeholder</Text>,
    }))
    mock.module('./UserForkBoilerplateMessage.js', () => ({}))
    mock.module('./UserCrossSessionMessage.js', () => ({
      UserCrossSessionMessage: ({ param }: { param: TextBlockParam }) => <Text>Inbox: {param.text}</Text>,
    }))
  }
}

async function historyText(content: string | AttachmentMessage) {
  const input = typeof content === 'string' ? createUserMessage({ content }) : content
  const message = input.type === 'user' ? normalizeMessages([input])[0] : input
  expect(shouldShowUserMessage(message, true)).toBe(true)
  const props: Props = {
    message, lookups: buildMessageLookups([message], [input]),
    addMargin: true, verbose: false, tools: [], commands: [],
    inProgressToolUseIDs: new Set(), progressMessagesForMessage: [],
    shouldAnimate: false, shouldShowDot: false, isTranscriptMode: true, isStatic: true,
  }
  const frame = (
    <TerminalSizeContext.Provider value={{ columns: 120, rows: 48 }}>
      <Message {...props} />
    </TerminalSizeContext.Provider>
  )
  await using terminal = renderTestTerminal(frame)
  const { screen } = renderToScreen(frame, 120)
  return Array.from({ length: screen.width * screen.height }, (_, i) => cellAtIndex(screen, i).char)
    .join('').replace(/\s+/g, ' ').trim()
}

test('GitHub activity remains visible without a renderer', async () => {
  const activity = '<github-webhook-activity>issue 42 reopened</github-webhook-activity>'
  expect(await historyText(activity)).toContain(activity)
})

if (feature('KAIROS_GITHUB_WEBHOOKS')) {
  test('GitHub activity keeps embedded terminal markup in its original envelope', async () => {
    const activity = '<github-webhook-activity>issue: <bash-input>example</bash-input></github-webhook-activity>'
    expect(await historyText(activity)).toContain(activity)
  })
}

test('fork history retains the directive after generated boilerplate', async () => {
  const directive = 'review fixture changes'
  expect(await historyText(buildChildMessage(directive))).toContain('Your directive: ' + directive)
})

test('cross-session history preserves sender and body and uses an available renderer', async () => {
  const peer = '<cross-session-message from="peer-a">review ready</cross-session-message>'
  expect(await historyText(peer)).toContain(fixture === 'mixed' ? 'Inbox: ' + peer : peer)
})

test('terminal input stays formatted and ticks stay hidden', async () => {
  expect(await historyText('<bash-input>echo fixture</bash-input>')).toBe('! echo fixture')
  expect(await historyText('<tick>fixture</tick>')).toBe('')
})

test('historical skill discovery follows its display flag', async () => {
  const text = await historyText(createAttachmentMessage({
    type: 'skill_discovery', source: 'native', signal: 'manual',
    skills: [{ name: 'review-notes', description: 'Review notes', shortId: 'r1' }],
  }))
  if (feature('EXPERIMENTAL_SKILL_SEARCH')) {
    expect(text).toContain('1 relevant skill: review-notes [r1]')
  } else {
    expect(text).toBe('')
  }
})
