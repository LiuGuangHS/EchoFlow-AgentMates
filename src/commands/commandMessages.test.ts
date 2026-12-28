import { Command } from '@commander-js/extra-typings'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mcpResetChoicesHandler } from '../cli/handlers/mcp.js'
import * as tracker from '../cost-tracker.js'
import * as analytics from '../services/analytics/index.js'
import { currentLimits } from '../services/claudeAiLimits.js'
import * as mcpConfig from '../services/mcp/config.js'
import * as xaa from '../services/mcp/xaaIdpLogin.js'
import * as auth from '../utils/auth.js'
import * as config from '../utils/config.js'
import * as settings from '../utils/settings/settings.js'
import { call as cost } from './cost/cost.js'
import { registerMcpAddCommand } from './mcp/addCommand.js'
import { registerMcpXaaIdpCommand } from './mcp/xaaIdpCommand.js'

afterEach(() => mock.restore())

function mcp() {
  spyOn(xaa, 'isXaaEnabled').mockReturnValue(true)
  const cli = new Command('mcp').exitOverride()
  let output = ''
  const write = (text: string) => { output += text }
  cli.configureOutput({ writeOut: write, writeErr: write, getOutHelpWidth: () => 160 })
  registerMcpAddCommand(cli)
  registerMcpXaaIdpCommand(cli)
  return { cli, output: () => output }
}

test('mcp help distinguishes server arguments from the IdP client ID required for setup', async () => {
  const add = mcp()
  await expect(add.cli.parseAsync(['add', '--help'], { from: 'user' })).rejects.toMatchObject({ exitCode: 0 })
  expect(add.output()).toContain('Add an MCP server to EchoFlow AgentMates.')
  expect(add.output()).toContain('agentmates mcp add my-server -- my-command --some-flag arg1')
  expect(add.output()).not.toContain('claude mcp add')
  const setup = mcp()
  await expect(setup.cli.parseAsync(['xaa', 'setup', '-h'], { from: 'user' })).rejects.toMatchObject({ exitCode: 0 })
  expect(setup.output()).toMatch(/--client-id <id>\s+The client_id for EchoFlow AgentMates at the IdP/)
  const invalid = mcp()
  const save = spyOn(settings, 'updateSettingsForSource').mockReturnValue({ error: null })
  await expect(invalid.cli.parseAsync(
    ['xaa', 'setup', '--issuer', 'https://issuer.invalid'], { from: 'user' },
  )).rejects.toMatchObject({ code: 'commander.missingMandatoryOptionValue', exitCode: 1 })
  expect(invalid.output()).toContain("required option '--client-id <id>' not specified")
  expect(save).not.toHaveBeenCalled()
})

test.each([
  [['', 'fixture'], 'Server name is required', 'agentmates mcp add'],
  [['fixture', ''], 'Command is required', 'agentmates mcp add'],
  [['--xaa', '--transport', 'http', 'fixture', 'https://example.invalid/mcp'], 'settings.xaaIdp not configured', 'agentmates mcp xaa setup'],
] as const)('mcp add rejects %j before saving and suggests the correct command', async (args, reason, command) => {
  const { cli } = mcp()
  spyOn(xaa, 'getXaaIdpSettings').mockReturnValue(undefined)
  const save = spyOn(mcpConfig, 'addMcpConfig').mockResolvedValue(undefined)
  const error = spyOn(console, 'error').mockImplementation(() => {})
  spyOn(process, 'exit').mockImplementation(code => { throw new Error(`exit ${code}`) })
  await expect(cli.parseAsync(['add', ...args], { from: 'user' })).rejects.toThrow('exit 1')
  expect(error.mock.calls[0]?.[0]).toContain(reason)
  expect(error.mock.calls[0]?.[0]).toContain(command)
  expect(save).not.toHaveBeenCalled()
})

test.each(['http', 'sse'])('the suggested %s command retries a failed MCP save without changing the endpoint', async transport => {
  const url = 'https://example.invalid/mcp'
  const save = spyOn(mcpConfig, 'addMcpConfig')
    .mockResolvedValue(undefined)
    .mockRejectedValueOnce(new Error('Could not save'))
  const exit = spyOn(process, 'exit').mockImplementation(() => undefined as never)
  spyOn(analytics, 'logEvent').mockImplementation(() => {})
  spyOn(process.stdout, 'write').mockReturnValue(true)
  const warning = spyOn(process.stderr, 'write').mockReturnValue(true)
  const error = spyOn(console, 'error').mockImplementation(() => {})
  await mcp().cli.parseAsync(['add', 'fixture', url], { from: 'user' })
  expect(exit.mock.calls).toEqual([[1]])
  expect(error).toHaveBeenCalledWith('Could not save')
  expect(save).toHaveBeenCalledTimes(1)
  const suggestion = warning.mock.calls
    .map(([line]) => String(line))
    .find(line => line.includes(`--transport ${transport} `))
  const [executable, group, ...args] = suggestion?.match(/\bagentmates mcp add .+/)?.[0].split(' ') ?? []
  expect([executable, group]).toEqual(['agentmates', 'mcp'])
  warning.mockClear()
  await mcp().cli.parseAsync(args, { from: 'user' })
  expect(exit.mock.calls).toEqual([[1], [0]])
  expect(save).toHaveBeenCalledTimes(2)
  expect(save).toHaveBeenLastCalledWith('fixture', expect.objectContaining({ type: transport, url }), 'local')
  expect(warning).not.toHaveBeenCalled()
})

test('mcp reset clears project approvals and rejections while retaining explicit server toggles and trust', async () => {
  const original = {
    enabledMcpjsonServers: ['approved'], disabledMcpjsonServers: ['rejected'], enableAllProjectMcpServers: true,
    allowedTools: ['Read'], disabledMcpServers: ['local'], enabledMcpServers: ['builtin'],
    hasTrustDialogAccepted: true, projectOnboardingSeenCount: 3, mcpContextUris: ['test://resource'],
  }
  let project: config.ProjectConfig = structuredClone(original)
  spyOn(config, 'saveCurrentProjectConfig').mockImplementation(update => { project = update(project) })
  spyOn(analytics, 'logEvent').mockImplementation(() => {})
  const exit = spyOn(process, 'exit').mockImplementation(() => undefined as never)
  const stdout = spyOn(process.stdout, 'write').mockReturnValue(true)
  await mcpResetChoicesHandler()
  expect(project).toEqual({
    ...original, enabledMcpjsonServers: [], disabledMcpjsonServers: [], enableAllProjectMcpServers: false,
  })
  expect(stdout.mock.calls).toEqual([[
    'All project-scoped (.mcp.json) server approvals and rejections have been reset.\n' +
    'You will be prompted for approval next time you start EchoFlow AgentMates.\n',
  ]])
  expect(exit.mock.calls).toEqual([[0]])
})

test('/cost explains overage fallback, normal subscription usage and metered cost separately', async () => {
  const subscriber = spyOn(auth, 'isClaudeAISubscriber').mockReturnValue(true)
  const total = spyOn(tracker, 'formatTotalCost').mockReturnValue('Total cost: $1.25')
  const overage = currentLimits.isUsingOverage
  const userType = process.env.USER_TYPE
  try {
    delete process.env.USER_TYPE
    currentLimits.isUsingOverage = true
    expect(await cost('', {} as never)).toEqual({
      type: 'text',
      value: 'You are currently using your overages to power your EchoFlow AgentMates usage. ' +
        'We will automatically switch you back to your subscription rate limits when they reset',
    })
    currentLimits.isUsingOverage = false
    expect(await cost('', {} as never)).toEqual({
      type: 'text', value: 'You are currently using your subscription to power your EchoFlow AgentMates usage',
    })
    expect(total).not.toHaveBeenCalled()
    subscriber.mockReturnValue(false)
    expect(await cost('', {} as never)).toEqual({ type: 'text', value: 'Total cost: $1.25' })
  } finally {
    currentLimits.isUsingOverage = overage
    if (userType === undefined) delete process.env.USER_TYPE
    else process.env.USER_TYPE = userType
  }
})
