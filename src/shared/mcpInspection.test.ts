import { expect, test } from 'bun:test'
import { type McpInspectionServer, projectMcpServers } from './mcpInspection'

test('the CLI derives public details once and both boundaries preserve only those details', () => {
  const raw = [{
    name: 'Docs', status: 'Connected', scope: 'project',
    config: { type: 'http', url: 'private-url', headers: { Authorization: 'private-key' } },
    tools: [{ name: 'private-tool' }], error: 'private-error', serverInfo: { version: 'private-version' },
    transport: 'stdio', toolCount: 0,
  }]
  const expected: McpInspectionServer[] = [
    { name: 'Docs', status: 'connected', scope: 'project', transport: 'http', toolCount: 1 },
  ]
  const host = projectMcpServers(raw, 'cli')
  expect(host).toEqual(expected)
  const forwarded = projectMcpServers(host, 'bridge')
  expect(forwarded).toEqual(expected)
  expect(projectMcpServers(forwarded, 'renderer')).toEqual(expected)
  expect(projectMcpServers(raw, 'bridge')).toEqual([{ ...expected[0], transport: 'stdio', toolCount: 0 }])
  expect(raw[0]?.config.headers.Authorization).toBe('private-key')
})

test('the bridge upgrades legacy HTTP records while the renderer ignores CLI-only fields', () => {
  const legacy = [{
    name: 'Legacy', status: 'connected', config: { type: 'stdio', command: 'private-command' }, tools: [],
  }]
  expect(projectMcpServers(legacy, 'bridge')).toEqual([
    { name: 'Legacy', status: 'connected', transport: 'stdio', toolCount: 0 },
  ])
  expect(projectMcpServers(legacy, 'renderer')).toEqual([{ name: 'Legacy', status: 'connected' }])
})

test('missing, malformed and confirmed empty server lists retain their boundary-specific meaning', () => {
  for (const source of ['cli', 'bridge', 'renderer'] as const) {
    expect(projectMcpServers(null, source)).toBeUndefined()
    expect(projectMcpServers([], source)).toEqual([])
    expect(projectMcpServers([null, { name: ' ', status: 'failed' }, { name: 'bad' }], source))
      .toEqual(source === 'bridge' ? [] : undefined)
    expect(projectMcpServers([
      null, { name: 'Future', status: 'private-status', scope: 'private-scope', transport: 'private-url' },
      { name: 'Login', status: 'needs-auth', tools: [], toolCount: 3 },
      { name: 'Bad count', status: 'connected', toolCount: -1 },
    ], source)).toEqual([
      { name: 'Future', status: 'unknown' },
      { name: 'Login', status: 'needs-auth' },
      { name: 'Bad count', status: 'connected' },
    ])
  }
})

test('only connected servers can expose a safe integer tool count, including zero', () => {
  const row = { name: 'Docs', status: 'connected' } as const
  for (const source of ['bridge', 'renderer'] as const) {
    for (const toolCount of [0.5, NaN, Number.MAX_SAFE_INTEGER + 1, '3']) {
      expect(projectMcpServers([{ ...row, toolCount }], source)).toEqual([row])
    }
    expect(projectMcpServers([{ ...row, toolCount: 0 }], source)).toEqual([{ ...row, toolCount: 0 }])
  }
  for (const status of ['checking', 'pending', 'disabled', 'failed', 'needs-auth'] as const) {
    expect(projectMcpServers([{ ...row, status, tools: [{}] }], 'cli')).toEqual([{ ...row, status }])
  }
})
