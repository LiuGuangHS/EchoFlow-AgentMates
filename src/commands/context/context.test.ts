import { expect, mock, spyOn, test } from 'bun:test'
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
import { context } from './index.js'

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
  const data: analysis.ContextData = {
    model: input.options.mainLoopModel,
    totalTokens: 20, maxTokens: 100, rawMaxTokens: 100, percentage: 20,
    categories: [], gridRows: [], memoryFiles: [], mcpTools: [], agents: [],
    isAutoCompactEnabled: false, apiUsage: null,
  }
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
