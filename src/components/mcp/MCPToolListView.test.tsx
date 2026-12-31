import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { expect, mock, spyOn, test } from 'bun:test'
import React from 'react'
import { permissionTool } from '../../../tests/fixtures/toolUseContext.js'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import { renderToScreen, scanPositions } from '../../ink/render-to-screen.js'
import { TerminalWriteProvider } from '../../ink/useTerminalNotification.js'
import { type AppState, AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import type { Tool } from '../../Tool.js'
import * as select from '../CustomSelect/index.js'
import { MCPToolListView } from './MCPToolListView.js'
import type { SDKServerInfo } from './types.js'

const config = { name: 'notes', type: 'sdk' } as const
const server = {
  name: config.name,
  scope: 'project',
  transport: 'sdk',
  config,
  client: {
    name: config.name,
    type: 'connected',
    client: new Client({ name: 'tool-list-fixture', version: '1' }),
    config: { ...config, scope: 'project' },
    capabilities: {},
    cleanup: async () => {},
  },
} satisfies SDKServerInfo

const lookup = {
  ...permissionTool({
    name: 'mcp__notes__lookup',
    permissionDecision: { behavior: 'passthrough', message: 'Selection only' },
  }),
  userFacingName: () => 'notes - Lookup (MCP)',
  isReadOnly: () => true,
}

function renderList(tools: Tool[], current: SDKServerInfo = server) {
  const initial = getDefaultAppState()
  const store = createStore<AppState>({ ...initial, mcp: { ...initial.mcp, tools } })
  const onSelectTool = mock<(tool: Tool, index: number) => void>()
  const onBack = mock<() => void>()
  using menu = spyOn(select, 'Select')
  const { screen } = renderToScreen(
    <TerminalSizeContext.Provider value={{ columns: 120, rows: 40 }}>
      <TerminalWriteProvider value={() => {}}>
        <AppStoreContext.Provider value={store}>
          <MCPToolListView server={current} onSelectTool={onSelectTool} onBack={onBack} />
        </AppStoreContext.Provider>
      </TerminalWriteProvider>
    </TerminalSizeContext.Provider>,
    120,
  )
  return { screen, menu: menu.mock.calls.at(-1)?.[0], onSelectTool, onBack }
}

test('selection returns the original tool and its index within the connected server', () => {
  const foreign = { ...lookup, mcpInfo: { serverName: 'other', toolName: 'lookup' } }
  const remove = {
    ...lookup,
    name: 'remove',
    mcpInfo: { serverName: 'notes', toolName: 'remove' },
    userFacingName: () => 'notes - Remove note (MCP)',
    isReadOnly: () => false,
    isDestructive: () => true,
    isOpenWorld: () => true,
  }
  const { screen, menu, onSelectTool, onBack } = renderList([foreign, lookup, remove])
  expect(scanPositions(screen, 'Tools for notes')).toHaveLength(1)
  expect(scanPositions(screen, '2 tools')).toHaveLength(1)
  const expectedOptions = [
    { label: 'Lookup', value: '0', description: 'read-only', descriptionColor: 'success' },
    { label: 'Remove note', value: '1', description: 'destructive, open-world', descriptionColor: 'error' },
  ] satisfies Array<select.OptionWithDescription<string> & { descriptionColor: 'success' | 'error' }>
  expect(menu?.options).toEqual(expectedOptions)
  menu?.onChange?.(menu.options[1].value)
  expect(onSelectTool.mock.calls).toEqual([[remove, 1]])
  expect(onSelectTool.mock.calls[0][0]).toBe(remove)
  expect(onBack).not.toHaveBeenCalled()
  menu?.onCancel?.()
  expect(onBack).toHaveBeenCalledTimes(1)
})

test('the list parses multi-digit option values and ignores invalid or stale indices', () => {
  const tools = Array.from({ length: 11 }, (_, index) => ({
    ...lookup,
    name: 'mcp__notes__lookup_' + index,
    userFacingName: () => 'Lookup ' + index,
  }))
  const { menu, onSelectTool } = renderList(tools)
  menu?.onChange?.('missing')
  menu?.onChange?.('11')
  expect(onSelectTool).not.toHaveBeenCalled()
  expect(menu?.options[10].value).toBe('10')
  menu?.onChange?.(menu.options[10].value)
  expect(onSelectTool.mock.calls).toEqual([[tools[10], 10]])
})

test('a pending server hides cached tools and offers no selection', () => {
  const { screen, menu } = renderList([lookup], {
    ...server,
    client: { name: server.name, type: 'pending', config: server.client.config },
  })
  expect(scanPositions(screen, '0 tools')).toHaveLength(1)
  expect(scanPositions(screen, 'No tools available')).toHaveLength(1)
  expect(menu).toBeUndefined()
})

test('only a complete current option value selects a tool, including tools with mixed annotations', () => {
  const combined = { ...lookup, isDestructive: () => true, isOpenWorld: () => true }
  const { screen, menu, onSelectTool } = renderList([combined])
  expect(menu?.options[0]).toEqual({
    label: 'Lookup', value: '0', description: 'read-only, destructive, open-world', descriptionColor: 'error',
  })
  expect(scanPositions(screen, 'read-only, destructive, open-world')).toHaveLength(1)
  for (const value of ['', '0extra', '0.5', '-0', '00', ' 0']) menu?.onChange?.(value)
  expect(onSelectTool).not.toHaveBeenCalled()
  menu?.onChange?.('0')
  expect(onSelectTool.mock.calls).toEqual([[combined, 0]])
})
