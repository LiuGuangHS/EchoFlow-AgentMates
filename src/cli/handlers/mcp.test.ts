import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import * as client from '../../services/mcp/client.js'
import * as config from '../../services/mcp/config.js'
import type { ScopedMcpServerConfig } from '../../services/mcp/types.js'
import * as shutdown from '../../utils/gracefulShutdown.js'
import { mcpGetHandler, mcpListHandler } from './mcp.js'

afterEach(() => mock.restore())

test('list and get recognize legacy stdio commands without printing private environment values', async () => {
  const legacy: ScopedMcpServerConfig = {
    scope: 'user', command: 'fixture', args: ['--stdio'], env: { PRIVATE: 'fixture-only' },
  }
  const explicit: ScopedMcpServerConfig = {
    scope: 'user', type: 'stdio', command: 'second', args: [],
  }
  spyOn(config, 'getAllMcpConfigs').mockResolvedValue({ servers: { legacy, explicit }, errors: [] })
  spyOn(config, 'getMcpConfigByName').mockReturnValue(legacy)
  spyOn(client, 'connectToServer').mockResolvedValue({ type: 'needs-auth', config: legacy, name: 'legacy' })
  const exit = spyOn(shutdown, 'gracefulShutdown').mockResolvedValue(undefined)
  const output = spyOn(console, 'log').mockImplementation(() => {})

  await mcpListHandler()
  expect(output).toHaveBeenCalledWith(expect.stringContaining('legacy: fixture --stdio'))
  expect(output).toHaveBeenCalledWith(expect.stringContaining('explicit: second'))
  await mcpGetHandler('legacy')
  expect(output).toHaveBeenCalledWith('  Type: stdio')
  expect(output).toHaveBeenCalledWith('  Command: fixture')
  expect(output).toHaveBeenCalledWith('  Args: --stdio')
  expect(output.mock.calls.flat().join('\n')).not.toContain('fixture-only')
  expect(exit).toHaveBeenCalledTimes(2)
})
