import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { expect, test } from 'bun:test'
import chalk from 'chalk'
import React from 'react'
import { permissionTool } from '../../../tests/fixtures/toolUseContext.js'
import { Box, Text } from '../../ink.js'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import { renderToScreen, scanPositions } from '../../ink/render-to-screen.js'
import { cellAt } from '../../ink/screen.js'
import { TerminalWriteProvider } from '../../ink/useTerminalNotification.js'
import { type AppState, AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import type { Tool } from '../../Tool.js'
import { ListItem } from '../design-system/ListItem.js'
import { MCPToolListView } from '../mcp/MCPToolListView.js'
import type { SDKServerInfo } from '../mcp/types.js'
import { type OptionWithDescription, Select, SelectMulti } from './index.js'

const noop = () => {}

// Compare the painted cells with theme samples in the same Ink style pool.
function renderMenu(menu: React.ReactNode, tools: Tool[] = []) {
  const initial = getDefaultAppState()
  const store = createStore<AppState>({ ...initial, mcp: { ...initial.mcp, tools } })
  const previousLevel = chalk.level
  try {
    chalk.level = 3
    const { screen } = renderToScreen(
      <TerminalSizeContext.Provider value={{ columns: 120, rows: 40 }}>
        <TerminalWriteProvider value={noop}>
          <AppStoreContext.Provider value={store}>
            <Box flexDirection="column">
              {menu}
              <Text color="success">sample-ok</Text>
              <Text color="error">sample-error</Text>
              <Text color="suggestion">sample-focus</Text>
              <Text color="inactive">sample-dim</Text>
            </Box>
          </AppStoreContext.Provider>
        </TerminalWriteProvider>
      </TerminalSizeContext.Provider>,
      120,
    )
    function style(text: string) {
      const matches = scanPositions(screen, text)
      expect(matches).toHaveLength(1)
      const [{ col, row }] = matches
      return cellAt(screen, col, row)?.styleId
    }
    expect(new Set(['sample-ok', 'sample-error', 'sample-focus', 'sample-dim'].map(style)).size).toBe(4)
    return { style, screen }
  } finally {
    chalk.level = previousLevel
  }
}

test('MCP tool annotations keep their semantic colors independently of the focused label', () => {
  const config = { name: 'notes', type: 'sdk' } as const
  const server = {
    name: config.name, config, scope: 'project', transport: config.type,
    client: {
      name: config.name, type: 'connected', config: { ...config, scope: 'project' },
      client: new Client({ name: 'menu-style-fixture', version: '1' }), capabilities: {}, cleanup: async () => {},
    },
  } satisfies SDKServerInfo
  const lookup = {
    ...permissionTool({
      name: 'mcp__notes__lookup',
      permissionDecision: { behavior: 'passthrough', message: 'Display only' },
    }),
    userFacingName: () => 'notes - Lookup (MCP)',
    isReadOnly: () => true,
  }
  const remove = {
    ...lookup, name: 'mcp__notes__remove', userFacingName: () => 'notes - Remove (MCP)',
    isReadOnly: () => false, isDestructive: () => true, isOpenWorld: () => true,
  }
  const { style } = renderMenu(
    <MCPToolListView server={server} onSelectTool={noop} onBack={noop} />,
    [lookup, remove],
  )
  expect(style('Lookup')).toBe(style('sample-focus'))
  expect(['read-only', 'destructive', 'open-world'].map(style)).toEqual([
    style('sample-ok'), style('sample-error'), style('sample-error'),
  ])
})

const options: OptionWithDescription<string>[] = [
  { value: 'focus', label: 'Active', description: 'Read hint', descriptionColor: 'success' },
  { value: 'selected', label: 'Chosen', description: 'Delete hint', descriptionColor: 'error' },
  { value: 'disabled', label: 'Unavailable', description: 'Blocked hint', disabled: true, descriptionColor: 'error', dimDescription: false },
  { value: 'plain', label: 'Normal', description: 'Ordinary hint', descriptionColor: undefined },
  { value: '', label: 'Empty', description: '', descriptionColor: 'success' },
]

test.each<['compact' | 'compact-vertical' | 'expanded', boolean]>([
  ['compact', false], ['compact', true], ['compact-vertical', false], ['expanded', false],
])('%s description colors respect disabled options and empty descriptions (inline %p)', (layout, inline) => {
  const { style, screen } = renderMenu(
    <Select options={options} layout={layout} inlineDescriptions={inline} defaultFocusValue="focus" defaultValue="selected" />,
  )
  expect(style('Active')).toBe(style('sample-focus'))
  expect(style('Chosen')).toBe(style('sample-ok'))
  expect(style('Blocked hint')).toBe(style('sample-dim'))
  expect(style('Ordinary hint')).toBe(style('sample-dim'))
  expect(style('Empty')).toBe(screen.emptyStyleId)
  expect(scanPositions(screen, 'undefined')).toHaveLength(0)
  expect(style('Read hint')).toBe(style('sample-ok'))
  expect(style('Delete hint')).toBe(style('sample-error'))
})

test('explicit dim and undim keep their existing precedence and fallback colors', () => {
  const { style } = renderMenu(<Select options={[
    { label: 'First', value: 0, description: 'Focused hint', dimDescription: false, descriptionColor: null },
    { label: 'Second', value: 1, description: 'Muted hint', descriptionColor: 'error', dimDescription: true },
    { label: 'Third', value: 2, description: 'Default hint', descriptionColor: null },
  ]} />)
  expect(style('Focused hint')).toBe(style('sample-focus'))
  expect(style('Muted hint')).toBe(style('sample-dim'))
  expect(style('Default hint')).toBe(style('sample-dim'))
})

test('compact text and input rows use the same description colors in a mixed menu', () => {
  const { style } = renderMenu(<Select options={[
    options[0],
    { type: 'input', label: 'Comment', value: 'input', onChange: noop, description: 'Input hint', descriptionColor: 'error' },
  ]} />)
  expect(style('Read hint')).toBe(style('sample-ok'))
  expect(style('Input hint')).toBe(style('sample-error'))
})

test('multi-select preserves muted disabled descriptions and the color of an enabled choice', () => {
  const { style } = renderMenu(<SelectMulti options={options} onCancel={noop} />)
  expect(style('Read hint')).toBe(style('sample-ok'))
  expect(style('Blocked hint')).toBe(style('sample-dim'))
  expect(style('Ordinary hint')).toBe(style('sample-dim'))
})

test('a color-only update refreshes existing input and multi-select rows', () => {
  function Rows() {
    const [color, setColor] = React.useState<'success' | 'error'>('success')
    React.useLayoutEffect(() => setColor('error'), [])
    return <>
      <Select options={[
        { label: 'First', value: 1 },
        { type: 'input', label: 'Notes', value: 2, onChange: noop, description: 'Input detail', descriptionColor: color },
      ]} />
      <SelectMulti options={[{ label: 'Second', value: 0, description: 'Multi detail', descriptionColor: color }]} onCancel={noop} />
      <ListItem isFocused={false} description="Disabled detail" descriptionColor={color} disabled>Third</ListItem>
    </>
  }
  const { style } = renderMenu(<Rows />)
  expect(style('Input detail')).toBe(style('sample-error'))
  expect(style('Multi detail')).toBe(style('sample-error'))
  expect(style('Disabled detail')).toBe(style('sample-dim'))
})
