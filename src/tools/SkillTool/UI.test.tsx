import { expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import React from 'react'
import { Message } from '../../components/Message.js'
import { renderSync } from '../../ink/root.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import { asAgentId } from '../../types/ids.js'
import type { AssistantMessage, ProgressMessage, UserMessage } from '../../types/message.js'
import type { SkillToolProgress } from '../../types/tools.js'
import {
  buildMessageLookups,
  createAssistantMessage,
  createProgressMessage,
  createUserMessage,
  getProgressMessagesFromLookup,
  getToolUseID,
  normalizeMessages,
} from '../../utils/messages.js'
import { BashTool } from '../BashTool/BashTool.js'
import { FileReadTool } from '../FileReadTool/FileReadTool.js'
import { SkillTool } from './SkillTool.js'

function call(id: string, name: string, input: Record<string, string>) {
  return createAssistantMessage({
    content: [{ type: 'tool_use', id, name, input, caller: { type: 'direct' } }],
  })
}

function progress(message: AssistantMessage | UserMessage) {
  return createProgressMessage<SkillToolProgress>({
    toolUseID: 'skill_step',
    parentToolUseID: 'skill',
    data: {
      type: 'skill_progress',
      agentId: asAgentId('worker'),
      prompt: 'Review',
      message: normalizeMessages([message])[0]!,
    },
  })
}

function read(id: string) {
  return progress(call(id, 'Read', { file_path: `/fixture/${id}` }))
}

function receipt(issuer: ProgressMessage<SkillToolProgress>, error = false) {
  const message = issuer.data.message
  return progress(createUserMessage({
    sourceToolAssistantUUID: message.uuid,
    content: [{
      type: 'tool_result', tool_use_id: getToolUseID(message)!,
      content: 'private result body', is_error: error,
    }],
  }))
}

function mountSkill() {
  const parent = normalizeMessages([call('skill', 'Skill', { skill: 'review' })])[0]!
  const store = createStore(getDefaultAppState())
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let frame = ''
  stdout.setEncoding('utf8')
  stdout.on('data', chunk => { frame = Bun.stripANSI(chunk) })
  const app = renderSync(null, { stdin, stdout, stderr: stdout, patchConsole: false })
  return {
    render(updates: ProgressMessage[], verbose = false) {
      // Use the terminal's issuer-aware projection and keep the same Ink tree mounted.
      const lookups = buildMessageLookups([parent, ...updates], [parent])
      app.rerender(
        <AppStoreContext.Provider value={store}>
          <Message
            message={parent}
            lookups={lookups}
            progressMessagesForMessage={getProgressMessagesFromLookup(parent, lookups)}
            tools={[SkillTool, FileReadTool, BashTool]}
            commands={[]}
            inProgressToolUseIDs={new Set(['skill'])}
            verbose={verbose}
            addMargin={false}
            shouldAnimate={false}
            shouldShowDot={false}
            isTranscriptMode={false}
            isStatic={false}
          />
        </AppStoreContext.Provider>,
      )
      return frame.split('\n').slice(1).map(line => line.trim().replace(/^⎿\s*/, ''))
    },
    async [Symbol.asyncDispose]() {
      try {
        app.unmount()
        await app.waitUntilExit()
      } finally {
        stdin.destroy()
        stdout.destroy()
      }
    },
  }
}

test('Skill counts only calls before truncating and keeps receipts out of verbose output', async () => {
  await using view = mountSkill()
  const a = read('a')
  const b = read('b')
  const c = read('c')
  const updates = [a, receipt(a), b, receipt(b), c, receipt(c), read('d')]
  expect(view.render(updates)).toEqual([
    'Read(/fixture/b)', 'Read(/fixture/c)', 'Read(/fixture/d)', '+1 more tool use',
  ])
  expect(view.render(updates, true)).toEqual([
    'Read(/fixture/a)', 'Read(/fixture/b)', 'Read(/fixture/c)', 'Read(/fixture/d)',
  ])
})

test('Skill keeps parallel calls visible without blank lines after the final receipts', async () => {
  await using view = mountSkill()
  const a = read('a')
  const b = read('b')
  const c = read('c')
  expect(view.render([a, b, c, receipt(b), receipt(c), receipt(a)])).toEqual([
    'Read(/fixture/a)', 'Read(/fixture/b)', 'Read(/fixture/c)',
  ])
})

test('Skill shows initialization until the first tool call', async () => {
  await using view = mountSkill()
  expect(view.render([])).toEqual(['Initializing…'])
  const text = progress(createAssistantMessage({ content: 'text' }))
  expect(view.render([receipt(read('missing')), text])).toEqual(['Initializing…'])
})

test('forwarded shell progress cannot displace a Skill call', async () => {
  await using view = mountSkill()
  const shell = createProgressMessage({
    toolUseID: 'shell',
    parentToolUseID: 'skill',
    data: {
      type: 'bash_progress', output: 'output', fullOutput: 'output',
      elapsedTimeSeconds: 1, totalLines: 1,
    },
  })
  expect(view.render([read('a'), shell])).toEqual(['Read(/fixture/a)'])
})

test('Skill shows a completed Bash call without a queued state or result body', async () => {
  await using view = mountSkill()
  const bash = progress(call('done', 'Bash', { command: 'echo done' }))
  expect(view.render([bash, receipt(bash)])).toEqual(['Bash(echo done)'])
})

test('Skill repaints only the issuing Bash call on late failure and completion', async () => {
  await using view = mountSkill()
  const old = progress(call('shared', 'Bash', { command: 'echo old' }))
  const current = progress(call('shared', 'Bash', { command: 'echo current' }))
  const updates = [old, current]
  expect(view.render(updates)).toEqual(['Bash(echo old)', 'Running…', 'Bash(echo current)', 'Running…'])
  updates.push(receipt(old, true))
  expect(view.render(updates)).toEqual(['Bash(echo old)', 'Bash(echo current)', 'Running…'])
  updates.push(receipt(current))
  expect(view.render(updates)).toEqual(['Bash(echo old)', 'Bash(echo current)'])
})
