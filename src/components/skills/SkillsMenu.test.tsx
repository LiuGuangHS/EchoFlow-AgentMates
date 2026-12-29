import { expect, mock, test } from 'bun:test'
import React from 'react'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import { renderToScreen, scanPositions } from '../../ink/render-to-screen.js'
import type { CommandBase, PromptCommand } from '../../types/command.js'
import { SkillsMenu } from './SkillsMenu.js'

test('new commands refresh skill groups sorted by displayed name without sorting the input', () => {
  const project: CommandBase & PromptCommand = {
    type: 'prompt', name: 'a', description: 'fixture', source: 'projectSettings',
    loadedFrom: 'skills', progressMessage: 'Reading', contentLength: 0,
    getPromptForCommand: async () => [], userFacingName: () => 'Zulu',
  }
  const commands: (CommandBase & PromptCommand)[] = [
    project,
    { ...project, name: 'z', loadedFrom: 'commands_DEPRECATED', userFacingName: () => 'Alpha' },
    { ...project, name: 'docs:find', loadedFrom: 'mcp', source: 'mcp', userFacingName: undefined },
    { ...project, name: 'built-in', loadedFrom: 'bundled', source: 'bundled', userFacingName: undefined },
  ]
  const onExit = mock()
  function Menu() {
    const [available, setAvailable] = React.useState([project])
    React.useLayoutEffect(() => setAvailable(commands), [])
    return <SkillsMenu onExit={onExit} commands={available} />
  }
  const { screen } = renderToScreen(
    <TerminalSizeContext.Provider value={{ columns: 100, rows: 30 }}>
      <Menu />
    </TerminalSizeContext.Provider>,
    100,
  )
  expect(scanPositions(screen, '3 skills')).toHaveLength(1)
  expect(scanPositions(screen, 'Project skills')).toHaveLength(1)
  expect(scanPositions(screen, 'MCP skills (docs)')).toHaveLength(1)
  expect(scanPositions(screen, 'built-in')).toHaveLength(0)
  const [alpha] = scanPositions(screen, 'Alpha')
  const [zulu] = scanPositions(screen, 'Zulu')
  const [docs] = scanPositions(screen, 'docs:find')
  expect(alpha.row).toBeLessThan(zulu.row)
  expect(zulu.row).toBeLessThan(docs.row)
  expect(commands.map(command => command.name)).toEqual(['a', 'z', 'docs:find', 'built-in'])
})
