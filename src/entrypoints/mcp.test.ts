import { expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'

test('mcp serve reports rejected Read arguments and can still read a local file', () => {
  const home = mkdtempSync(join(tmpdir(), 'mcp-read-'))
  try {
    const root = join(import.meta.dir, '../..')
    const file = join(home, 'fixture.txt')
    writeFileSync(file, 'read fixture')
    const messages = [
      {
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } },
      },
      { method: 'notifications/initialized' },
      {
        id: 2,
        method: 'tools/call',
        params: { name: 'Read', arguments: { file_path: join(home, 'missing.pdf'), pages: 'invalid' } },
      },
      { id: 3, method: 'tools/call', params: { name: 'Read', arguments: { file_path: file } } },
    ]
    const input = messages.map(message => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n')
    const result = Bun.spawnSync([
      process.execPath, '--no-env-file', '--no-install', '--preload', join(root, 'preload.ts'),
      join(root, 'src/entrypoints/cli.tsx'), 'mcp', 'serve',
    ], {
      cwd: home,
      env: createSandboxedTestEnvironment(home, {
        CLAUDE_CODE_SIMPLE: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
      }),
      stdin: Buffer.from(input + '\n'),
      timeout: 15_000,
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    const responses = result.stdout.toString().trim().split('\n').map(line => JSON.parse(line))
    expect(responses).toHaveLength(3)
    expect(responses.find(reply => reply.id === 2)?.result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: expect.stringContaining('Invalid pages parameter') }],
    })
    const read = responses.find(reply => reply.id === 3)?.result
    expect(JSON.parse(read.content[0].text).file.content).toBe('read fixture')
  } finally {
    removeTestSandbox(home, 'mcp-read')
  }
}, 20_000)
