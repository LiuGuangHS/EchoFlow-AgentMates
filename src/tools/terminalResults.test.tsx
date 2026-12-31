import { feature } from 'bun:bundle'
import { expect, spyOn, test } from 'bun:test'
import axios from 'axios'
import figures from 'figures'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'
import {
  getProjectRoot,
  getScheduledTasksEnabled,
  getSessionCronTasks,
  removeSessionCronTasks,
  setProjectRoot,
  setScheduledTasksEnabled,
} from '../bootstrap/state.js'
import { UserToolSuccessMessage } from '../components/messages/UserToolResultMessage/UserToolSuccessMessage.js'
import { TerminalSizeContext } from '../ink/components/TerminalSizeContext.js'
import { renderToScreen } from '../ink/render-to-screen.js'
import { cellAtIndex } from '../ink/screen.js'
import { type AppState, AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import type { Tool } from '../Tool.js'
import { deleteClassifierApproval, setClassifierApproval, setYoloClassifierApproval } from '../utils/classifierApprovals.js'
import { getCronFilePath, readCronTasks } from '../utils/cronTasks.js'
import { buildMessageLookups, createUserMessage, normalizeMessages } from '../utils/messages.js'
import * as settings from '../utils/settings/settings.js'
import { AskUserQuestionTool } from './AskUserQuestionTool/AskUserQuestionTool.js'
import { BashTool } from './BashTool/BashTool.js'
import { ExitPlanModeV2Tool } from './ExitPlanModeTool/ExitPlanModeV2Tool.js'
import { renderToolUseRejectedMessage } from './ExitPlanModeTool/UI.js'
import { PowerShellTool } from './PowerShellTool/PowerShellTool.js'
import { CronCreateTool } from './ScheduleCronTool/CronCreateTool.js'
import * as schedule from './ScheduleCronTool/prompt.js'
import { getURLMarkdownContent } from './WebFetchTool/utils.js'

function terminalText(node: React.ReactNode) {
  const state = getDefaultAppState()
  const store = createStore<AppState>({
    ...state,
    settings: { ...state.settings, syntaxHighlightingDisabled: true },
  })
  const { screen } = renderToScreen(
    <TerminalSizeContext.Provider value={{ columns: 120, rows: 32 }}>
      <AppStoreContext.Provider value={store}>{node}</AppStoreContext.Provider>
    </TerminalSizeContext.Provider>,
    120,
  )
  return Array.from({ length: screen.height * screen.width }, (_, index) =>
    cellAtIndex(screen, index).char,
  ).join('').replace(/\s+/g, ' ').trim()
}

function resultText(tool: Tool, data: unknown, toolUseID = 'cli-result') {
  const message = createUserMessage({
    content: [{ type: 'tool_result', tool_use_id: toolUseID, content: 'fixture' }],
    toolUseResult: data,
  })
  const normalized = normalizeMessages([message])
  return terminalText(
    <UserToolSuccessMessage
      message={normalized[0]!}
      lookups={buildMessageLookups(normalized, [message])}
      toolUseID={toolUseID}
      progressMessagesForMessage={[]}
      tool={tool}
      tools={[tool]}
      verbose={false}
      width={120}
    />
  )
}

test.each([
  ['manual', 'User answered the questions:'],
  ['automatic', 'Answers selected automatically after the timeout:'],
] as const)('question results show the source and selected answer (%s)', (selectionSource, heading) => {
  const question = 'Which version?'
  const text = resultText(AskUserQuestionTool, {
    questions: [{
      question,
      header: 'Version',
      options: [{ label: 'Stable', description: 'Released' }, { label: 'Preview', description: 'Upcoming' }],
      multiSelect: false,
    }],
    answers: { [question]: 'Stable' },
    selectionSource: selectionSource === 'automatic' ? selectionSource : undefined,
  })
  expect(text).toContain(heading)
  expect(text).toContain('· Which version? → Stable')
  expect(text).not.toContain(selectionSource === 'automatic' ? 'User answered' : 'automatically')
})

test.each([BashTool, PowerShellTool])('$name shows the image receipt instead of raw output', tool => {
  const output = { stdout: 'image-fixture-bytes', stderr: '', interrupted: false }
  const image = resultText(tool, { ...output, isImage: true })
  expect(image).toContain('[Image data detected and sent to the assistant]')
  expect(image).not.toContain(output.stdout)
  const plain = resultText(tool, output)
  expect(plain).toContain(output.stdout)
  expect(plain).not.toContain('Image data detected')
})

test('approved, rejected, empty and pending plans have distinct transcript outcomes', () => {
  const output = { plan: 'Ship the offline preview', isAgent: false }
  const approved = resultText(ExitPlanModeV2Tool, output)
  expect(approved).toContain('User approved the plan')
  expect(approved).toContain(output.plan)
  const rejected = terminalText(renderToolUseRejectedMessage(output, { theme: 'dark' }))
  expect(rejected).toContain('User rejected the plan:')
  expect(rejected).toContain(output.plan)
  const pending = resultText(ExitPlanModeV2Tool, { ...output, isAgent: true, awaitingLeaderApproval: true })
  expect(pending).toContain('Plan submitted for team lead approval')
  expect(pending).not.toContain('User approved')
  const empty = resultText(ExitPlanModeV2Tool, { ...output, plan: null })
  expect(empty).toContain('Exited plan mode')
  expect(empty).not.toContain('User approved')
})

test('the matched rule is shown only on its own classified shell command', () => {
  const id = 'cli-classifier-result'
  const output = { stdout: 'notes.txt', stderr: '', interrupted: false }
  setClassifierApproval(id, 'List local files')
  try {
    const other = resultText(BashTool, output, 'unrelated-command')
    expect(other).toContain('notes.txt')
    expect(other).not.toContain('Auto-approved')
    const text = resultText(BashTool, output, id)
    expect(text).toContain('notes.txt')
    if (feature('BASH_CLASSIFIER')) {
      expect(text).toContain(figures.tick + ' Auto-approved · matched "List local files"')
    } else {
      expect(text).not.toContain('Auto-approved')
    }
    const replay = resultText(BashTool, output, id)
    expect(replay).toContain('notes.txt')
    expect(replay).not.toContain('Auto-approved')
    setYoloClassifierApproval(id, 'private classifier explanation')
    const auto = resultText(BashTool, output, id)
    expect(auto).toContain('notes.txt')
    expect(auto).not.toContain('private classifier explanation')
    if (feature('TRANSCRIPT_CLASSIFIER')) {
      expect(auto).toContain('Allowed by auto mode classifier')
    } else {
      expect(auto).not.toContain('Allowed by auto mode classifier')
    }
  } finally {
    deleteClassifierApproval(id)
  }
})

test.each(['session', 'durable'])('a %s reminder reports its actual storage and lifetime', async mode => {
  const durable = mode === 'durable'
  const input = CronCreateTool.inputSchema.parse({
    cron: '30 8 * * *', prompt: 'Review notes', recurring: false,
    ...(durable ? { durable: true } : {}),
  })
  const enabled = getScheduledTasksEnabled()
  const previous = getProjectRoot()
  const project = mkdtempSync(join(tmpdir(), 'cli-reminder-'))
  const gate = spyOn(schedule, 'isDurableCronEnabled').mockReturnValue(true)
  const created: string[] = []
  try {
    setProjectRoot(project)
    expect(getCronFilePath()).toBe(join(project, '.claude', 'scheduled_tasks.json'))
    const { data } = await CronCreateTool.call(input)
    created.push(data.id)
    expect(getScheduledTasksEnabled()).toBe(true)
    expect(data.durable).toBe(durable)
    const inSession = getSessionCronTasks().filter(task => task.id === data.id)
    const onDisk = await readCronTasks(project)
    expect(existsSync(getCronFilePath())).toBe(durable)
    expect(durable ? inSession : onDisk).toEqual([])
    expect(durable ? onDisk : inSession).toMatchObject([{
      id: data.id, prompt: 'Review notes', cron: '30 8 * * *',
    }])
    expect(resultText(CronCreateTool, data)).toContain('Scheduled ' + data.id + ' (' + data.humanSchedule + ')')
    const lifetime = durable
      ? 'Persisted to .claude/scheduled_tasks.json'
      : 'Session-only (not written to disk, dies when the session ends)'
    expect(CronCreateTool.mapToolResultToToolResultBlockParam(data, 'reminder')).toEqual({
      type: 'tool_result',
      tool_use_id: 'reminder',
      content: 'Scheduled one-shot task ' + data.id + ' (' + data.humanSchedule + '). ' +
        lifetime + '. It will fire once then auto-delete.',
    })
    expect(CronCreateTool.inputSchema.shape.durable.description).toContain(
      'false (default) = in-memory only, dies when this session ends.',
    )
  } finally {
    gate.mockRestore()
    setProjectRoot(previous)
    removeSessionCronTasks(created)
    setScheduledTasksEnabled(enabled)
    rmSync(project, { recursive: true, force: true })
  }
})

test.each([
  [200, 'DomainBlockedError', 'EchoFlow AgentMates is unable to fetch from refused.invalid'],
  [
    503, 'DomainCheckFailedError',
    'Unable to verify if domain refused.invalid is safe to fetch. ' +
      'This may be due to network restrictions or enterprise security policies blocking claude.ai.',
  ],
] as const)('WebFetch reports the preflight outcome (HTTP %i) without requesting the target', async (status, name, message) => {
  const config = spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue({ skipWebFetchPreflight: false })
  const get = spyOn(axios, 'get').mockResolvedValue({ status, data: { can_fetch: false } })
  try {
    await expect(getURLMarkdownContent('https://refused.invalid/private', new AbortController()))
      .rejects.toMatchObject({ name, message })
    expect(get.mock.calls.map(([url]) => url)).toEqual([
      'https://api.anthropic.com/api/web/domain_info?domain=refused.invalid',
    ])
  } finally {
    get.mockRestore()
    config.mockRestore()
  }
})
