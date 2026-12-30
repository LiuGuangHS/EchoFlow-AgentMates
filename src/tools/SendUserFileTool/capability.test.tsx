import { feature } from 'bun:bundle'
import { afterAll, afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../../scripts/pr/test-environment.js'
import { createToolUseContext, permissionTool } from '../../../tests/fixtures/toolUseContext.js'
import type { AppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import { findToolByName, getEmptyToolPermissionContext, type Tools } from '../../Tool.js'
import type { Message } from '../../types/message.js'

const scenario = process.env.SEND_USER_FILE_FIXTURE
if (!scenario) {
  // Bun folds feature() at load time. Keep the registry and mocks local to each build.
  test.each([
    { name: 'default', flags: [] },
    { name: 'brief', flags: ['KAIROS_BRIEF'] },
    { name: 'missing', flags: ['KAIROS'] },
    { name: 'marked', flags: ['KAIROS'] },
    { name: 'incomplete', flags: ['KAIROS'] },
    { name: 'available', flags: ['KAIROS'] },
  ])('file delivery and history ($name)', ({ name, flags }) => {
    const home = mkdtempSync(join(tmpdir(), 'file-tool-history-'))
    try {
      const child = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
        ...flags.map(flag => '--feature=' + flag),
        'test', '--isolate', '--max-concurrency=1', '--timeout=20000',
        '--preload', join(import.meta.dir, '../../../preload.ts'), import.meta.path,
      ], {
        cwd: home,
        env: createSandboxedTestEnvironment(home, {
          PATH: process.env.PATH ?? '',
          SEND_USER_FILE_FIXTURE: name,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        }),
        timeout: 15_000,
      })
      expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
    } finally {
      removeTestSandbox(home, 'file-tool-history')
    }
  }, 18_000)
} else {
  const network = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
  afterAll(() => {
    expect(network).not.toHaveBeenCalled()
    network.mockRestore()
  })

  let enabled = true
  const file = {
    ...permissionTool({ name: 'SendUserFile', permissionDecision: { behavior: 'passthrough', message: 'ask' } }),
    shouldDefer: true,
    isEnabled: () => enabled,
    renderToolUseMessage: () => 'native file renderer',
  }
  if (scenario === 'marked') {
    mock.module('./SendUserFileTool.js', () => ({ __stubMissing: true, SendUserFileTool: file }))
    mock.module('./prompt.js', () => ({ __stubMissing: true, SEND_USER_FILE_TOOL_NAME: file.name }))
  } else if (scenario === 'incomplete') {
    mock.module('./SendUserFileTool.js', () => ({ SendUserFileTool: { ...file, call: undefined } }))
    mock.module('./prompt.js', () => ({ SEND_USER_FILE_TOOL_NAME: '  ' }))
  } else if (scenario !== 'missing') {
    // Even complete exports must stay gated in the default and Brief-only builds.
    mock.module('./SendUserFileTool.js', () => ({ SendUserFileTool: file }))
    mock.module('./prompt.js', () => ({ SEND_USER_FILE_TOOL_NAME: file.name }))
  }

  const { getAllBaseTools, getTools, getToolsForDefaultPreset } = await import('../../tools.js')
  const { getKairosActive, isReplBridgeActive, setKairosActive, setReplBridgeActive } = await import('../../bootstrap/state.js')
  const { BriefTool } = await import('../BriefTool/BriefTool.js')
  const { isDeferredTool } = await import('../ToolSearchTool/prompt.js')
  const { SEND_USER_FILE_TOOL_NAME } = await import('./capability.js')
  const { deserializeMessagesWithInterruptDetection } = await import('../../utils/conversationRecovery.js')
  const { createAssistantMessage, createUserMessage, normalizeMessagesForAPI } = await import('../../utils/messages.js')

  const active = getKairosActive()
  const bridge = isReplBridgeActive()
  afterEach(() => {
    setReplBridgeActive(bridge)
    setKairosActive(active)
    enabled = true
  })

  if (scenario === 'missing') {
    test('the generated modules have no file tool or prompt name', async () => {
      const fileTool = await import('./SendUserFileTool.js')
      const filePrompt = await import('./prompt.js')
      expect(fileTool.__stubMissing).toBe(true)
      expect(filePrompt.__stubMissing).toBe(true)
      expect('SendUserFileTool' in fileTool).toBe(false)
      expect('SEND_USER_FILE_TOOL_NAME' in filePrompt).toBe(false)
    })
  }

  test('the registry respects the implementation, enablement and deny rules', () => {
    const build = feature('KAIROS') ? 'kairos' : feature('KAIROS_BRIEF') ? 'brief' : 'default'
    expect(build).toBe(scenario === 'brief' || scenario === 'default' ? scenario : 'kairos')
    const permissions = getEmptyToolPermissionContext()
    expect(findToolByName(getTools(permissions), 'Brief')).toBeUndefined()
    setKairosActive(true)
    setReplBridgeActive(true)
    const base = getAllBaseTools()
    const expected = scenario === 'available' ? file : undefined
    expect(findToolByName(base, file.name)).toBe(expected)
    expect(findToolByName(base, 'Brief')).toBe(BriefTool)
    expect(findToolByName(base, 'SendUserMessage')).toBe(BriefTool)
    const tools = getTools(permissions)
    expect(findToolByName(tools, file.name)).toBe(expected)
    expect(findToolByName(tools, 'SendUserMessage')).toBe(scenario === 'default' ? undefined : BriefTool)
    expect(getToolsForDefaultPreset().includes(file.name)).toBe(scenario === 'available')
    if (expected) {
      const denied = getTools({ ...permissions, alwaysDenyRules: { cliArg: [file.name] } })
      expect(findToolByName(denied, file.name)).toBeUndefined()
      expect(findToolByName(denied, 'Brief')).toBe(BriefTool)
      enabled = false
      expect(findToolByName(getTools(permissions), file.name)).toBeUndefined()
      expect(getToolsForDefaultPreset()).not.toContain(file.name)
    }
  })

  test('only a real prompt and an active bridge bypass ToolSearch deferral', () => {
    expect(SEND_USER_FILE_TOOL_NAME).toBe(scenario === 'available' ? file.name : null)
    setReplBridgeActive(false)
    expect(isDeferredTool(file)).toBe(true)
    setReplBridgeActive(true)
    expect(isDeferredTool(file)).toBe(scenario !== 'available')
    expect(isDeferredTool({ ...file, isMcp: true })).toBe(true)
    expect(isDeferredTool({ ...BriefTool, shouldDefer: true })).toBe(scenario === 'default')
  })

  function toolUse(name: string, input: unknown) {
    return createAssistantMessage({ content: [{
      type: 'tool_use', id: 'toolu_history', caller: { type: 'direct' }, name, input,
    }] })
  }

  function fileTurn(name = file.name, files: unknown = ['report.pdf', 'figures/chart.png'], isError = false) {
    return [
      createUserMessage({ content: 'Show the report' }),
      createAssistantMessage({ content: 'Report context' }),
      toolUse(name, { files, description: 'private input' }),
      createUserMessage({ content: [{
        type: 'tool_result', tool_use_id: 'toolu_history', content: 'model-only result', is_error: isError,
      }] }),
    ]
  }

  test('only the exact KAIROS file channel ends a turn and preserves its API history', () => {
    const history = fileTurn()
    const before = structuredClone(history)
    const resumed = deserializeMessagesWithInterruptDetection(history)
    expect(resumed.turnInterruptionState.kind).toBe(feature('KAIROS') ? 'none' : 'interrupted_prompt')
    if (feature('KAIROS')) {
      expect(resumed.messages.filter(m => m.type === 'user' && m.isMeta)).toHaveLength(0)
      const request = normalizeMessagesForAPI(resumed.messages, [BriefTool])
      const assistant = request.filter(m => m.type === 'assistant').flatMap(m => m.message.content)
      expect(assistant).toContainEqual(expect.objectContaining({
        type: 'tool_use', id: 'toolu_history', name: file.name,
        input: { files: ['report.pdf', 'figures/chart.png'], description: 'private input' },
      }))
      expect(request.map(m => m.message.content)).toContainEqual([
        expect.objectContaining({ type: 'tool_result', tool_use_id: 'toolu_history', content: 'model-only result' }),
      ])
    }
    expect(history).toEqual(before)
    const next = createUserMessage({ content: 'What changed?' })
    expect(deserializeMessagesWithInterruptDetection([...history, next]).turnInterruptionState)
      .toMatchObject({ kind: 'interrupted_prompt', message: { uuid: next.uuid } })
    for (const name of ['Read', 'SendUserFiles', 'mcp__example__SendUserFile']) {
      expect(deserializeMessagesWithInterruptDetection(fileTurn(name)).turnInterruptionState.kind)
        .toBe('interrupted_prompt')
    }
  })

  async function renderHistory(
    messages: Message[],
    isBriefOnly: boolean,
    screen: 'prompt' | 'transcript' = 'prompt',
    tools: Tools = [BriefTool],
  ) {
    const { renderTestTerminal } = await import('../../../tests/fixtures/terminal.js')
    const { Messages } = await import('../../components/Messages.js')
    const { TerminalSizeContext } = await import('../../ink/components/TerminalSizeContext.js')
    const { renderToScreen } = await import('../../ink/render-to-screen.js')
    const { cellAtIndex } = await import('../../ink/screen.js')
    const { TerminalWriteProvider } = await import('../../ink/useTerminalNotification.js')
    const { AppStoreContext, getDefaultAppState } = await import('../../state/AppState.js')
    const store = createStore<AppState>({ ...getDefaultAppState(), isBriefOnly })
    const frame = (
      <TerminalSizeContext.Provider value={{ columns: 120, rows: 48 }}>
        <TerminalWriteProvider value={() => {}}>
          <AppStoreContext.Provider value={store}>
            <Messages messages={messages} tools={tools} commands={[]} verbose={false}
              toolJSX={null} toolUseConfirmQueue={[]} inProgressToolUseIDs={new Set()}
              isMessageSelectorVisible={false} conversationId="file-history" screen={screen}
              streamingToolUses={[]} hideLogo isLoading={false} isBriefOnly={isBriefOnly} />
          </AppStoreContext.Provider>
        </TerminalWriteProvider>
      </TerminalSizeContext.Provider>
    )
    await using terminal = renderTestTerminal(frame)
    const { screen: rendered } = renderToScreen(frame, 120)
    return Array.from({ length: rendered.width * rendered.height }, (_, i) => cellAtIndex(rendered, i).char)
      .join('').replace(/\s+/g, ' ').trim()
  }

  if (scenario === 'brief' || scenario === 'missing') {
    test('Brief resolves a local attachment in chat without a bridge', async () => {
      const { getDefaultAppState } = await import('../../state/AppState.js')
      const path = join(tmpdir(), 'fixture-report.txt')
      writeFileSync(path, 'fixture')
      const input = BriefTool.inputSchema.parse({
        message: 'Attached source', status: 'normal', attachments: [path],
      })
      const context = createToolUseContext({ ...getDefaultAppState(), replBridgeEnabled: false })
      const { data } = await BriefTool.call(input, context)
      const result = createUserMessage({
        content: [BriefTool.mapToolResultToToolResultBlockParam(data, 'toolu_history')],
        toolUseResult: data,
      })
      const text = await renderHistory([toolUse(BriefTool.name, input), result], true)
      expect(text).toContain(input.message)
      expect(text).toContain('fixture-report.txt')
    })

    test.each(['SendUserMessage', 'Brief'])('%s ends the turn and renders in both views', async name => {
      const output = { message: 'Visible Brief message' }
      const result = createUserMessage({
        content: [BriefTool.mapToolResultToToolResultBlockParam(output, 'toolu_history')],
        toolUseResult: output,
      })
      const turn = [toolUse(name, { ...output, status: 'normal' }), result]
      expect(deserializeMessagesWithInterruptDetection(turn).turnInterruptionState.kind).toBe('none')
      expect(await renderHistory(turn, false)).toContain(output.message)
      expect(await renderHistory(turn, true)).toContain(output.message)
    })
  }

  if (scenario === 'missing') {
    test('chat shows only recorded file paths and the user prompt', async () => {
      const text = await renderHistory(fileTurn(), true)
      expect(text).toContain('Show the report')
      expect(text).toContain('report.pdf')
      expect(text).toContain('figures/chart.png')
      expect(text).not.toContain('Report context')
      expect(text).not.toContain('private input')
      expect(text).not.toContain('model-only result')
    })

    test('file delivery keeps surrounding text in default and transcript views', async () => {
      for (const text of [await renderHistory(fileTurn(), false), await renderHistory(fileTurn(), true, 'transcript')]) {
        expect(text).toContain('Report context')
        expect(text).toContain('report.pdf')
        expect(text).not.toContain('private input')
        expect(text).not.toContain('model-only result')
      }
    })

    test('a failed file call with malformed paths exposes neither raw input nor result data', async () => {
      const history = fileTurn(file.name, [{ path: 'private field' }], true)
      expect(deserializeMessagesWithInterruptDetection(history).turnInterruptionState.kind).toBe('none')
      const text = await renderHistory(history, true)
      expect(text).toContain(file.name)
      expect(text).toContain('error')
      expect(text).not.toContain('private')
      expect(text).not.toContain('model-only result')
    })

    test('an unresolved file call has no delivery row', async () => {
      expect(await renderHistory(fileTurn().slice(0, -1), true)).not.toContain('report.pdf')
    })
  } else if (scenario === 'brief') {
    test('the Brief-only build does not opt into file delivery history', async () => {
      const text = await renderHistory(fileTurn(), true)
      expect(text).toContain('Show the report')
      expect(text).not.toContain('report.pdf')
    })
  } else if (scenario === 'available') {
    test('an available tool owns file rendering', async () => {
      const text = await renderHistory(fileTurn(), true, 'prompt', [BriefTool, file])
      expect(text).toContain('native file renderer')
      expect(text).not.toContain('report.pdf')
    })
  }
}
