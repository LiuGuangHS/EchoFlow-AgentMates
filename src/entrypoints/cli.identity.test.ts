import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'

const root = resolve(import.meta.dir, '../..')

test.each([
  [['--version'], '(EchoFlow AgentMates)'],
  [['--help'], 'Usage: agentmates'],
  [['mcp', 'add', '--help'], 'Add an MCP server to EchoFlow AgentMates'],
] as const)('CLI %j identifies the product once', async (args, expected) => {
  const home = await mkdtemp(join(tmpdir(), 'cli-identity-'))
  try {
    // Commander exits immediately after printing help. Capture it in a regular file.
    const output = Bun.file(join(home, 'output.txt'))
    const child = Bun.spawn([
      process.execPath, '--no-env-file', '--preload', join(root, 'preload.ts'),
      join(root, 'src/entrypoints/cli.tsx'), ...args,
    ], {
      cwd: home,
      env: createSandboxedTestEnvironment(home, {
        ECHOFLOW_SKIP_DOTENV: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
        DISABLE_TELEMETRY: '1',
      }),
      stdout: output,
      stderr: 'pipe',
      timeout: 15_000,
    })
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(code, stderr).toBe(0)
    const stdout = await output.text()
    expect(stdout).toContain(expected)
    expect(stdout.match(/EchoFlow AgentMates/g)).toHaveLength(1)
    expect(stdout.replace('EchoFlow AgentMates', '')).not.toMatch(/\b(?:EchoFlow|AgentMates|Claude Code)\b/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}, 20_000)
