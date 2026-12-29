import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { Command, LocalCommandCall, PromptCommand } from '../../types/command.js'
import { getAgentProfile, setAgentProfile, type AgentProfile } from '../agentProfile.js'
import { processPromptSlashCommand, processSlashCommand } from './processSlashCommand.js'
import type { ProcessUserInputContext } from './processUserInput.js'

const keys = ['HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_DISABLE_ATTACHMENTS', 'ANTHROPIC_API_KEY'] as const
let savedEnv: (string | undefined)[]
let savedProfile: AgentProfile
let root: string

beforeEach(async () => {
  savedEnv = keys.map(key => process.env[key])
  savedProfile = getAgentProfile()
  root = await mkdtemp(join(tmpdir(), 'lean-slash-'))
  process.env.HOME = root
  process.env.CLAUDE_CONFIG_DIR = join(root, '.claude')
  process.env.CLAUDE_CODE_DISABLE_ATTACHMENTS = '1'
  process.env.ANTHROPIC_API_KEY = 'fixture-lean-slash-key'
  setAgentProfile('lean')
})

afterEach(async () => {
  setAgentProfile(savedProfile)
  keys.forEach((key, index) => {
    if (savedEnv[index] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[index]
  })
  await rm(root, { recursive: true, force: true })
})

function context(commands: Command[]): ProcessUserInputContext {
  const toolContext = createToolUseContext(getDefaultAppState(), { commands })
  const ctx: ProcessUserInputContext = {
    ...toolContext,
    options: { ...toolContext.options, theme: 'dark', ideInstallationStatus: null },
    setMessages: update => { ctx.messages = update(ctx.messages) },
    onChangeAPIKey: mock(),
  }
  return ctx
}

for (const kind of ['fork', 'mcp'] as const) {
  test(`lean rejects ${kind} prompt commands before loading content, hooks, or permissions`, async () => {
    const load = mock<PromptCommand['getPromptForCommand']>(async () => [
      { type: 'text', text: 'must not be injected' },
    ])
    const command: Command = {
      type: 'prompt', name: kind === 'mcp' ? 'mcp__fixture__prompt' : 'fixture',
      description: 'fixture', isEnabled: () => true, isHidden: false,
      progressMessage: 'loading', contentLength: 0,
      ...(kind === 'fork' ? { context: 'fork' } : {}),
      source: kind === 'mcp' ? 'mcp' : 'projectSettings',
      getPromptForCommand: load,
      get hooks(): never { throw new Error('hooks must not be accessed') },
      get allowedTools(): never { throw new Error('permissions must not be accessed') },
    }
    const ctx = context([command])
    const result = await processSlashCommand(`/${command.name} arguments`, [], [], [], ctx, () => {})
    expect(result.shouldQuery).toBe(false)
    expect(result.resultText).toContain('unavailable with --agent-profile lean')
    expect(result.resultText).toContain('--agent-profile standard')
    expect(result.allowedTools).toBeUndefined()
    expect(load).not.toHaveBeenCalled()
    const direct = await processPromptSlashCommand(command.name, 'arguments', [command], ctx)
    expect(direct.shouldQuery).toBe(false)
    expect(load).not.toHaveBeenCalled()
  })
}

test('lean retains local command dispatch', async () => {
  const call = mock<LocalCommandCall>(async () => ({ type: 'text', value: 'local result' }))
  const command: Command = {
    type: 'local', name: 'cost', description: 'fixture', supportsNonInteractive: true,
    isEnabled: () => true, isHidden: false, load: async () => ({ call }),
  }
  const result = await processSlashCommand('/cost arg', [], [], [], context([command]), () => {})
  expect(call).toHaveBeenCalledTimes(1)
  expect(call.mock.calls[0]?.[0]).toBe('arg')
  expect(result.shouldQuery).toBe(false)
  expect(result.resultText).toBe('local result')
})

test('standard continues to expand prompt commands', async () => {
  setAgentProfile('standard')
  const load = mock<PromptCommand['getPromptForCommand']>(async () => [
    { type: 'text', text: 'standard skill content' },
  ])
  const command: Command = {
    type: 'prompt', name: 'fixture', description: 'fixture', source: 'projectSettings',
    isEnabled: () => true, isHidden: false, progressMessage: 'loading', contentLength: 0,
    getPromptForCommand: load,
  }
  const result = await processPromptSlashCommand('fixture', 'arg', [command], context([command]))
  expect(result.shouldQuery).toBe(true)
  expect(JSON.stringify(result.messages)).toContain('standard skill content')
  expect(load).toHaveBeenCalledTimes(1)
})

test('lean explicit inline skill loads only selected content without hooks or permission/model overrides', async () => {
  const command: Command = {
    type: 'prompt', name: 'fixture', description: 'fixture', source: 'projectSettings',
    isEnabled: () => true, isHidden: false, progressMessage: 'loading', contentLength: 0,
    getPromptForCommand: async () => [{ type: 'text', text: 'selected skill content' }],
    get hooks(): never { throw new Error('must not register skill hooks') },
    get allowedTools(): never { throw new Error('must not widen permissions') },
    get model(): never { throw new Error('must not override model') },
    get effort(): never { throw new Error('must not override effort') },
  }
  const result = await processPromptSlashCommand('fixture', '', [command], context([command]))
  expect(result.shouldQuery).toBe(true)
  expect(JSON.stringify(result.messages)).toContain('selected skill content')
  expect(result.allowedTools).toBeUndefined()
  expect(result.model).toBeUndefined()
  expect(result.effort).toBeUndefined()
  expect(JSON.stringify(result.messages)).not.toContain('command_permissions')
})


test('lean rejects the real /plan command from a refreshed command list before changing permission state', async () => {
  const { getCommands, clearCommandsCache } = await import('../../commands.js')
  clearCommandsCache()
  try {
    const commands = await getCommands(root)
    expect(commands.some(command => command.name === 'plan')).toBe(true)
    const ctx = context(commands)
    const result = await processSlashCommand('/plan implement a change', [], [], [], ctx, () => {})
    expect(result.shouldQuery).toBe(false)
    expect(result.resultText).toContain('unavailable with --agent-profile lean')
    expect(ctx.getAppState().toolPermissionContext.mode).toBe('default')
  } finally {
    clearCommandsCache()
  }
})

test('lean explains commands the headless list hid for the profile instead of reporting an unknown skill', async () => {
  const { getCommands, clearCommandsCache } = await import('../../commands.js')
  const { filterCommandsForHeadlessMode } = await import('../../commands/headless.js')
  const { getProjectRoot, setProjectRoot } = await import('../../bootstrap/state.js')
  const forkDir = join(root, '.claude', 'skills', 'fork-fixture')
  await mkdir(forkDir, { recursive: true })
  await writeFile(join(forkDir, 'SKILL.md'), '---\nname: fork-fixture\ndescription: fixture\ncontext: fork\n---\nFORK_BODY')
  const savedRoot = getProjectRoot()
  setProjectRoot(root)
  clearCommandsCache()
  try {
    // The real print-mode path dispatches against the advertised (filtered) list.
    const advertised = filterCommandsForHeadlessMode(await getCommands(root))
    expect(advertised.map(command => command.name)).not.toContain('init')
    expect(advertised.map(command => command.name)).not.toContain('fork-fixture')
    for (const name of ['init', 'fork-fixture']) {
      const result = await processSlashCommand(`/${name} arguments`, [], [], [], context(advertised), () => {})
      expect(result.shouldQuery).toBe(false)
      expect(result.resultText).toBe(`This command is unavailable with --agent-profile lean. Start a new --agent-profile standard session to use /${name}.`)
      expect(JSON.stringify(result.messages)).not.toContain('FORK_BODY')
    }
    // UI-only commands are absent from every headless session, and unknown names stay unknown.
    for (const name of ['plan', 'no-such-skill']) {
      const result = await processSlashCommand(`/${name}`, [], [], [], context(advertised), () => {})
      expect(result.resultText).toBe(`Unknown skill: ${name}`)
    }
  } finally {
    setProjectRoot(savedRoot)
    clearCommandsCache()
  }
})

test('lean rejects local capability commands before loading their implementation', async () => {
  const load = mock(async () => { throw new Error('must not load advisor') })
  const command: Command = { type: 'local', name: 'advisor', description: 'fixture', supportsNonInteractive: true, load }
  const result = await processSlashCommand('/advisor', [], [], [], context([command]), () => {})
  expect(result.shouldQuery).toBe(false)
  expect(result.resultText).toContain('unavailable with --agent-profile lean')
  expect(load).not.toHaveBeenCalled()
})
