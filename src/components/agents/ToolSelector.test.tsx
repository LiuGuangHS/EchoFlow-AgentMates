import { expect, mock, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import { permissionTool } from '../../../tests/fixtures/toolUseContext.js'
import { createRoot, type Root } from '../../ink/root.js'
import { DEFAULT_BINDINGS } from '../../keybindings/defaultBindings.js'
import { KeybindingProvider, type useKeybindingContext } from '../../keybindings/KeybindingContext.js'
import { parseBindings } from '../../keybindings/parser.js'
import type { KeybindingContextName, ParsedKeystroke } from '../../keybindings/types.js'
import { AgentTool } from '../../tools/AgentTool/AgentTool.js'
import { BashTool } from '../../tools/BashTool/BashTool.js'
import { ExitPlanModeV2Tool } from '../../tools/ExitPlanModeTool/ExitPlanModeV2Tool.js'
import { FileReadTool } from '../../tools/FileReadTool/FileReadTool.js'
import * as log from '../../utils/log.js'
import { ToolSelector } from './ToolSelector.js'

const mcp = permissionTool({
  name: 'mcp__fixture__inspect',
  permissionDecision: { behavior: 'passthrough', message: 'Selection only' },
})

class TestInput extends PassThrough {
  isTTY = true
  isRaw = false
  setRawMode(enabled: boolean) {
    this.isRaw = enabled
  }
}

type Selection = string[] | undefined
type HandlerRegistration = Parameters<ReturnType<typeof useKeybindingContext>['registerHandler']>[0]

async function mountSelector(
  initialTools: Selection,
  onComplete: (tools: Selection) => void,
  onCancel?: () => void,
) {
  const input = new TestInput()
  const output = Object.assign(new PassThrough(), { isTTY: false })
  output.resume()
  const active = new Set<KeybindingContextName>()
  const handlers = new Map<string, Set<HandlerRegistration>>()
  const chord: React.RefObject<ParsedKeystroke[] | null> = { current: null }
  let app: Root | undefined
  async function unmount() {
    try {
      app?.unmount()
      await app?.waitUntilExit()
      expect(handlers.size).toBe(0)
    } finally {
      input.destroy()
      output.destroy()
    }
  }
  try {
    app = await createRoot({
      stdin: input, stdout: output, stderr: output, patchConsole: false, exitOnCtrlC: false,
    })
    app.render(
      <KeybindingProvider
        bindings={parseBindings(DEFAULT_BINDINGS)}
        activeContexts={active}
        registerActiveContext={(name: KeybindingContextName) => active.add(name)}
        unregisterActiveContext={(name: KeybindingContextName) => active.delete(name)}
        pendingChord={null}
        pendingChordRef={chord}
        setPendingChord={(value: ParsedKeystroke[] | null) => { chord.current = value }}
        handlerRegistryRef={{ current: handlers }}
      >
        <ToolSelector
          tools={[FileReadTool, BashTool, mcp, AgentTool, ExitPlanModeV2Tool]}
          initialTools={initialTools}
          onComplete={onComplete}
          onCancel={onCancel}
        />
      </KeybindingProvider>,
    )
    await setImmediate()
  } catch (error) {
    await unmount()
    throw error
  }
  return {
    async press(keys: string) {
      using reads = spyOn(input, 'read')
      input.write(keys)
      await setImmediate()
      const chunks = reads.mock.results.flatMap(result =>
        result.type === 'return' && result.value !== null ? [result.value] : [],
      )
      expect(chunks).toEqual([keys])
    },
    [Symbol.asyncDispose]: unmount,
  }
}

async function select(initialTools: Selection, keys: string) {
  const completed: Selection[] = []
  await using selector = await mountSelector(initialTools, tools => completed.push(tools))
  await selector.press(keys)
  return completed
}

test('confirmation drops stale and disallowed tools while preserving named MCP tools', async () => {
  expect(await select(['stale', AgentTool.name, mcp.name, ExitPlanModeV2Tool.name], '\r'))
    .toEqual([[mcp.name]])
  expect(await select(['*'], '\r')).toEqual([undefined])
  expect(await select([], '\r')).toEqual([[]])
})

const down = '\x1b[B'
const up = '\x1b[A'

test('Continue commits the first selection once before the next frame', async () => {
  const onComplete = mock<(tools: Selection) => void>()
  const onCancel = mock<() => void>()
  await using selector = await mountSelector([FileReadTool.name], onComplete, onCancel)
  await selector.press(down)
  await selector.press(up + '\r' + down + '\r' + up + '\r')
  await selector.press('n')
  expect(onComplete.mock.calls).toEqual([[[FileReadTool.name]]])
  expect(onCancel).not.toHaveBeenCalled()
})

test('cancel consumes the remaining navigation and confirmation in the same read', async () => {
  const onComplete = mock<(tools: Selection) => void>()
  const onCancel = mock<() => void>()
  await using selector = await mountSelector([FileReadTool.name], onComplete, onCancel)
  await selector.press(down + '\r')
  await selector.press('n' + up + '\r')
  expect(onCancel).toHaveBeenCalledTimes(1)
  expect(onComplete).not.toHaveBeenCalled()
})

test('cancel without a callback returns the original tools exactly once', async () => {
  const initial = [FileReadTool.name]
  const onComplete = mock<(tools: Selection) => void>()
  await using selector = await mountSelector(initial, onComplete)
  await selector.press(down + '\r')
  await selector.press('n' + up + '\r')
  expect(onComplete.mock.calls).toEqual([[initial]])
})

test('a throwing confirmation can be retried by the next input without replaying the failed batch', async () => {
  const failure = new Error('confirmation failed')
  using logged = spyOn(log, 'logError').mockImplementation(() => {})
  const onComplete = mock<(tools: Selection) => void>().mockImplementationOnce(() => { throw failure })
  await using selector = await mountSelector([FileReadTool.name], onComplete)
  await selector.press('\r' + down + '\r' + up + '\r')
  expect(onComplete).toHaveBeenCalledTimes(1)
  expect(logged).toHaveBeenCalledWith(failure)
  await selector.press('\r')
  expect(onComplete.mock.calls).toEqual([[[FileReadTool.name]], [[FileReadTool.name]]])
})

test('a rejected save allows a new confirmation with the original selection', async () => {
  const failure = new Error('save failed')
  const pending = Promise.withResolvers<void>()
  using logged = spyOn(log, 'logError').mockImplementation(() => {})
  const onComplete = mock<(tools: Selection) => Promise<void>>(async () => {})
    .mockImplementationOnce(() => pending.promise)
  const onCancel = mock<() => void>()
  await using selector = await mountSelector([FileReadTool.name], onComplete, onCancel)
  await selector.press('\r')
  await selector.press('n' + down + '\r' + up + '\r')
  expect(onCancel).not.toHaveBeenCalled()
  expect(onComplete).toHaveBeenCalledTimes(1)
  pending.reject(failure)
  await setImmediate()
  expect(logged).toHaveBeenCalledWith(failure)
  await selector.press('\r')
  expect(onComplete.mock.calls).toEqual([[[FileReadTool.name]], [[FileReadTool.name]]])
})

test('pending cancellation blocks confirmation and a rejected cancellation permits a manual retry', async () => {
  const failure = new Error('cancellation failed')
  const pending = Promise.withResolvers<void>()
  using logged = spyOn(log, 'logError').mockImplementation(() => {})
  const onCancel = mock(() => pending.promise)
  const onComplete = mock<(tools: Selection) => void>()
  await using selector = await mountSelector([], onComplete, onCancel)
  await selector.press('n')
  await selector.press('\r')
  expect(onCancel).toHaveBeenCalledTimes(1)
  expect(onComplete).not.toHaveBeenCalled()
  pending.reject(failure)
  await setImmediate()
  expect(logged).toHaveBeenCalledWith(failure)
  await selector.press('\r')
  expect(onComplete.mock.calls).toEqual([[[]]])
})

test('toggling the execution group removes Bash and retains read-only and MCP tools', async () => {
  expect(await select(undefined, down.repeat(3) + '\r' + up.repeat(3) + '\r'))
    .toEqual([[FileReadTool.name, mcp.name]])
})

test('repeated group toggles in one read use the latest selection', async () => {
  const toggleTwice = down.repeat(3) + '\r' + up + down + '\r'
  expect(await select([], toggleTwice + up.repeat(3) + '\r')).toEqual([[]])
})

test('expanding advanced options in one read skips headers and toggles the MCP server', async () => {
  expect(await select([], down.repeat(5) + '\r' + down + '\r' + up.repeat(6) + '\r'))
    .toEqual([[mcp.name]])
})

test('selecting one tool after clearing all in the same read returns only that tool', async () => {
  const clearAndExpand = down + '\r' + down.repeat(4) + '\r'
  expect(await select(['*'], clearAndExpand + down.repeat(2) + '\r' + up.repeat(7) + '\r'))
    .toEqual([[FileReadTool.name]])
})

test('pasted key names cannot move the selection or confirm tools', async () => {
  expect(await select([], '\x1b[200~return\x1b[201~\x1b[200~down\x1b[201~\r')).toEqual([[]])
})
