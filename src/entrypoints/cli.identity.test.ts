import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { PRODUCT_CLI_COMMAND } from '../utils/productIdentity.generated.js'

const root = resolve(import.meta.dir, '../..')

async function runCli(args: readonly string[], overrides: Record<string, string> = {}) {
  const home = await mkdtemp(join(tmpdir(), 'cli-identity-'))
  try {
    // Commander exits immediately after printing help. Capture it in a regular file.
    const output = Bun.file(join(home, 'output.txt'))
    const errors = Bun.file(join(home, 'errors.txt'))
    const child = Bun.spawn([
      process.execPath, '--no-env-file', '--no-install', '--preload', join(root, 'preload.ts'),
      join(root, 'src/entrypoints/cli.tsx'), ...args,
    ], {
      cwd: home,
      env: createSandboxedTestEnvironment(home, {
        ECHOFLOW_SKIP_DOTENV: '1',
        CLAUDE_CODE_SIMPLE: '1',
        OPENAI_CODEX_OAUTH_FILE: join(home, '.claude', 'openai-fixture.json'),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
        DISABLE_TELEMETRY: '1',
        ...overrides,
      }),
      stdout: output,
      stderr: errors,
      timeout: 15_000,
    })
    const code = await child.exited
    const [stdout, stderr] = await Promise.all([output.text(), errors.text()])
    return { code, stdout, stderr }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

test.each([
  [['--version'], '(EchoFlow AgentMates)'],
  [['--help'], `Usage: ${PRODUCT_CLI_COMMAND}`],
  [['mcp', 'add', '--help'], 'Add an MCP server to EchoFlow AgentMates'],
] as const)('CLI %j identifies the product once', async (args, expected) => {
  const { code, stdout, stderr } = await runCli(args)
  expect(code, stderr).toBe(0)
  expect(stdout).toContain(expected)
  expect(stdout.match(/EchoFlow AgentMates/g)).toHaveLength(1)
  expect(stdout.replace('EchoFlow AgentMates', '')).not.toMatch(/\b(?:EchoFlow|AgentMates|Claude Code)\b/)
}, 20_000)

test('MCP add help uses the current CLI for HTTP, stdio and XAA setup', async () => {
  const { code, stdout, stderr } = await runCli(['mcp', 'add', '--help'], { CLAUDE_CODE_ENABLE_XAA: '1' })
  expect(code, stderr).toBe(0)
  const help = stdout.replace(/\s+/g, ' ')
  expect(help).toContain(`${PRODUCT_CLI_COMMAND} mcp add --transport http sentry https://mcp.sentry.dev/mcp`)
  expect(help).toContain(`${PRODUCT_CLI_COMMAND} mcp add --transport http corridor https://app.corridor.dev/api/mcp --header "Authorization: Bearer ..."`)
  expect(help).toContain(`${PRODUCT_CLI_COMMAND} mcp add my-server -- my-command --some-flag arg1`)
  expect(help).toContain(`'${PRODUCT_CLI_COMMAND} mcp xaa setup'`)
  const example = ['mcp', 'add', 'my-server', '-e', 'API_KEY=xxx', '--', 'npx', 'my-mcp-server']
  expect(help).toContain([PRODUCT_CLI_COMMAND, ...example].join(' '))
  const added = await runCli(example)
  expect(added.code, added.stderr).toBe(0)
  expect(added.stdout).toContain('Added stdio MCP server my-server with command: npx my-mcp-server')
}, 40_000)

test.each([
  [['mcp', 'add', '', 'fixture'], `Usage: ${PRODUCT_CLI_COMMAND} mcp add <name> <command> [args...]`],
  [['mcp', 'add', 'fixture', ''], `Usage: ${PRODUCT_CLI_COMMAND} mcp add <name> <command> [args...]`],
  [['mcp', 'add', '--xaa', '--transport', 'http', 'fixture', 'https://example.invalid/mcp'], `'${PRODUCT_CLI_COMMAND} mcp xaa setup'`],
] as const)('MCP %j suggests the current command on invalid input', async (args, expected) => {
  const { code, stderr } = await runCli(args, { CLAUDE_CODE_ENABLE_XAA: '1' })
  expect(code).toBe(1)
  expect(stderr).toContain(expected)
}, 20_000)

test('MCP URL warnings preserve the server name and URL in both transport commands', async () => {
  const url = 'https://example.invalid/mcp'
  const { code, stderr } = await runCli(['mcp', 'add', 'fixture', url])
  expect(code, stderr).toBe(0)
  for (const transport of ['http', 'sse']) {
    expect(stderr).toContain(`${PRODUCT_CLI_COMMAND} mcp add --transport ${transport} fixture ${url}`)
  }
}, 20_000)

test.each([
  [[], `Not logged in. Run ${PRODUCT_CLI_COMMAND} auth login to authenticate.`],
  [['--openai'], `Not logged in to OpenAI. Run ${PRODUCT_CLI_COMMAND} auth login --openai to authenticate.`],
] as const)('signed-out auth status %j suggests the matching login command', async (flags, expected) => {
  const { code, stdout, stderr } = await runCli(['auth', 'status', '--text', ...flags])
  expect(code, stderr).toBe(1)
  expect(stdout).toContain(expected)
}, 20_000)
