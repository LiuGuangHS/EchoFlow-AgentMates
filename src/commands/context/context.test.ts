import { expect, mock, spyOn, test } from 'bun:test'
import { createElement } from 'react'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import { ContextVisualization } from '../../components/ContextVisualization.js'
import * as microCompact from '../../services/compact/microCompact.js'
import * as optional from '../../services/compact/optional.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { LocalJSXCommandContext } from '../../types/command.js'
import * as analysis from '../../utils/analyzeContext.js'
import { createCompactBoundaryMessage, createUserMessage } from '../../utils/messages.js'
import * as settings from '../../utils/settings/settings.js'
import * as render from '../../utils/staticRender.js'
import { call as showMarkdown } from './context-noninteractive.js'
import { context } from './index.js'

function contextData(model: string): analysis.ContextData {
  return {
    model,
    totalTokens: 20, maxTokens: 100, rawMaxTokens: 100, percentage: 20,
    categories: [], gridRows: [], memoryFiles: [], mcpTools: [], agents: [],
    isAutoCompactEnabled: false, apiUsage: null,
  }
}

test('/context projects only the current compact window and retains it for API usage', async () => {
  if (context.type !== 'local-jsx') throw new Error('Expected interactive /context')
  const { call } = await context.load()
  using initial = spyOn(settings, 'getInitialSettings').mockReturnValue({})
  using preferences = spyOn(settings, 'getSettingsWithErrors')
    .mockReturnValue({ settings: {}, errors: [] })
  const appState = getDefaultAppState()
  const toolsContext = createToolUseContext(appState, { isNonInteractiveSession: false })
  const old = createUserMessage({ content: 'earlier conversation' })
  const boundary = createCompactBoundaryMessage('manual', 200, old.uuid)
  const recent = createUserMessage({ content: 'recent tool output' })
  const messages = [old, boundary, recent]
  const apiView = [boundary, createUserMessage({ content: 'collapsed summary' })]
  const compacted = [boundary, createUserMessage({ content: 'cleared tool output' })]
  const input: LocalJSXCommandContext = {
    ...toolsContext,
    messages,
    options: { ...toolsContext.options, theme: 'dark', ideInstallationStatus: null },
    setMessages: mock(),
    onChangeAPIKey: mock(),
  }
  const data = contextData(input.options.mainLoopModel)
  using project = spyOn(optional, 'projectCollapsedView').mockReturnValue(apiView)
  using compact = spyOn(microCompact, 'microcompactMessages')
    .mockResolvedValue({ messages: compacted })
  using analyze = spyOn(analysis, 'analyzeContextUsage').mockResolvedValue(data)
  using output = spyOn(render, 'renderToAnsiString').mockResolvedValue('rendered context')
  const done = mock()

  expect(await call(done, input, '')).toBeNull()

  expect(project).toHaveBeenCalledTimes(1)
  expect(project).toHaveBeenCalledWith([boundary, recent])
  expect(compact).toHaveBeenCalledTimes(1)
  expect(compact.mock.calls[0]?.[0]).toBe(apiView)
  expect(analyze).toHaveBeenCalledTimes(1)
  const [analyzed, model, permissions, tools, agents, , source, , original] = analyze.mock.calls[0]!
  expect(analyzed).toBe(compacted)
  expect(original).toBe(apiView)
  expect(model).toBe(input.options.mainLoopModel)
  expect(await permissions()).toBe(appState.toolPermissionContext)
  expect(tools).toBe(input.options.tools)
  expect(agents).toBe(appState.agentDefinitions)
  expect(source).toBe(input)
  expect(output.mock.calls[0]?.[0]).toMatchObject({ type: ContextVisualization, props: { data } })
  expect(done.mock.calls).toEqual([['rendered context']])
  expect(input.setMessages).not.toHaveBeenCalled()
  expect(input.messages).toEqual([old, boundary, recent])
})

test('/context Markdown and terminal render the same collapse states and ordered counts', async () => {
  using initial = spyOn(settings, 'getInitialSettings').mockReturnValue({})
  const input = createToolUseContext(getDefaultAppState())
  const data = contextData(input.options.mainLoopModel)
  using compact = spyOn(microCompact, 'microcompactMessages').mockResolvedValue({ messages: [] })
  using analyze = spyOn(analysis, 'analyzeContextUsage').mockResolvedValue(data)
  using collapse = spyOn(optional, 'getContextCollapse').mockReturnValue(null)

  async function reports() {
    const markdown = await showMarkdown('', input)
    const terminal = await render.renderToString(createElement(ContextVisualization, { data }), 140)
    return [markdown.value, terminal] as const
  }

  for (const report of await reports()) {
    expect(report).toContain('Context Usage')
    expect(report).not.toContain('Context strategy')
  }

  const stats: ReturnType<optional.ContextCollapse['getStats']> = {
    collapsedSpans: 0, collapsedMessages: 0, stagedSpans: 0,
    health: { totalSpawns: 0, totalErrors: 0, totalEmptySpawns: 0, emptySpawnWarningEmitted: false },
  }
  const unexpected = () => { throw new Error('Context display must only read collapse statistics') }
  collapse.mockReturnValue({
    isContextCollapseEnabled: () => true,
    getStats: () => stats,
    initContextCollapse: unexpected,
    resetContextCollapse: unexpected,
    subscribe: unexpected,
    applyCollapsesIfNeeded: unexpected,
    isWithheldPromptTooLong: unexpected,
    recoverFromOverflow: unexpected,
  })
  for (const report of await reports()) {
    expect(report).toContain('collapse (waiting for first trigger)')
  }
  stats.health = { totalSpawns: 3, totalErrors: 0, totalEmptySpawns: 3, emptySpawnWarningEmitted: true }
  for (const report of await reports()) {
    expect(report).toContain('collapse (3 spawns, nothing staged yet)')
    expect(report).toContain('3 consecutive empty runs')
  }

  stats.collapsedSpans = 1
  stats.collapsedMessages = 4
  stats.stagedSpans = 2
  stats.health.totalErrors = 1
  stats.health.lastError = 'fixture error'
  const [markdown, terminal] = await reports()
  expect(markdown).toContain('collapse (1 span summarized (4 messages), 2 staged)')
  expect(terminal).toContain('collapse (1 span summarized (4 msgs), 2 staged)')
  for (const report of [markdown, terminal]) {
    expect(report).toContain('1/3 spawns failed (last: fixture error)')
    expect(report).not.toContain('Collapse idle')
  }
})
