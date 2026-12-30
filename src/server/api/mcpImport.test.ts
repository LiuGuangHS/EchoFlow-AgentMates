import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import * as config from '../../utils/config.js'
import { importMcpServers } from './mcpImport.js'

const entry = { command: 'fixture', args: [] }
const body = { scope: 'user', config: { mcpServers: { shared: entry } } }

describe('user MCP import', () => {
  let state: config.GlobalConfig

  beforeEach(() => {
    state = { ...config.DEFAULT_GLOBAL_CONFIG, mcpServers: {} }
    spyOn(config, 'getGlobalConfig').mockImplementation(() => state)
    spyOn(config, 'saveGlobalConfig').mockImplementation(update => { state = update(state) })
  })

  afterEach(() => { mock.restore() })

  test.each(['preview', 'apply'] as const)('rejects %s if the grant expires during host validation', async action => {
    const grant = new AbortController()
    const response = await importMcpServers(action, body, async () => {
      grant.abort()
      return true
    }, () => !grant.signal.aborted)

    expect(await response.json()).toEqual({ items: [{ name: 'shared', status: 'failed' }] })
    expect(config.saveGlobalConfig).not.toHaveBeenCalled()
    expect(state.mcpServers).toEqual({})
  })

  test('rechecks the same grant inside the user config update after preview', async () => {
    const grant = new AbortController()
    const allowed = () => !grant.signal.aborted
    const preview = await importMcpServers('preview', body, async () => true, allowed)
    expect(await preview.json()).toEqual({ items: [{ name: 'shared', transport: 'stdio', status: 'add' }] })
    spyOn(config, 'saveGlobalConfig').mockImplementationOnce(update => {
      grant.abort()
      state = update(state)
    })

    const applied = await importMcpServers('apply', body, async () => true, allowed)
    expect(await applied.json()).toEqual({ items: [{ name: 'shared', transport: 'stdio', status: 'failed' }] })
    expect(state.mcpServers).toEqual({})
  })

  test('keeps local imports and duplicate detection when no remote grant is required', async () => {
    const apply = () => importMcpServers('apply', body, async () => true)
    expect(await (await apply()).json()).toEqual({ items: [{ name: 'shared', transport: 'stdio', status: 'added' }] })
    expect(await (await apply()).json()).toEqual({ items: [{ name: 'shared', transport: 'stdio', status: 'conflict' }] })
    expect(state.mcpServers).toEqual({ shared: entry })
    expect(config.saveGlobalConfig).toHaveBeenCalledTimes(1)
  })
})
