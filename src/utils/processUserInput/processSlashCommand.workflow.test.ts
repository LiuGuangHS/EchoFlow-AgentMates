import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import {
  getCwdState, getInvokedSkills, getOriginalCwd, getProjectRoot,
  setCwdState, setOriginalCwd, setProjectRoot,
} from '../../bootstrap/state.js'
import { clearCommandsCache, findCommand, getCommands, type Command } from '../../commands.js'
import { filterCommandsForHeadlessMode } from '../../commands/headless.js'
import { addSkillDirectories, clearDynamicSkills } from '../../skills/loadSkillsDir.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { resolveScriptForTesting, WorkflowTool } from '../../tools/WorkflowTool/WorkflowTool.js'
import { runWithAgentContext } from '../agentContext.js'
import { getAgentProfile, setAgentProfile } from '../agentProfile.js'
import * as bundledCli from '../desktopBundledCli.js'
import { resetSettingsCache } from '../settings/settingsCache.js'
import { createAgentId } from '../uuid.js'
import { saveWorkflowScript, type WorkflowSaveScope } from '../workflows/save.js'
import { processPromptSlashCommand, processSlashCommand } from './processSlashCommand.js'
import { processUserInput, type ProcessUserInputContext } from './processUserInput.js'

let root: string
let project: string
let restore: () => void

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'workflow-slash-')))
  project = join(root, 'project', 'active')
  await mkdir(join(project, '.git'), { recursive: true })
  const env = createSandboxedTestEnvironment(root, {
    CLAUDE_APP_ROOT: root,
    CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
    CLAUDE_CODE_DISABLE_WORKFLOWS: '0',
    ANTHROPIC_API_KEY: 'fixture-workflow-key',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
    ECHOFLOW_TEAM_WORKER: '0',
  })
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const)
  const cwd = getCwdState()
  const original = getOriginalCwd()
  const projectRoot = getProjectRoot()
  const profile = getAgentProfile()
  const invoked = new Map(getInvokedSkills())
  const offline = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  restore = () => {
    offline.mockRestore()
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    setCwdState(cwd)
    setOriginalCwd(original)
    setProjectRoot(projectRoot)
    setAgentProfile(profile)
    getInvokedSkills().clear()
    for (const [key, value] of invoked) getInvokedSkills().set(key, value)
  }
  Object.assign(process.env, env)
  setCwdState(project)
  setProjectRoot(project)
  setOriginalCwd(project)
  setAgentProfile('standard')
  resetSettingsCache()
  clearCommandsCache()
})

afterEach(async () => {
  restore()
  clearCommandsCache()
  resetSettingsCache()
  await rm(root, { recursive: true, force: true })
})

function context(commands: Command[]): ProcessUserInputContext {
  const ctx = createToolUseContext(getDefaultAppState(), { commands, tools: [WorkflowTool] })
  return {
    ...ctx,
    options: { ...ctx.options, theme: 'dark', ideInstallationStatus: null },
    setMessages: mock(),
    onChangeAPIKey: mock(),
  }
}

async function save(name: string, scope: WorkflowSaveScope = 'project', cwd = project) {
  const script = `export const meta = { name: '${name}', description: 'Review' }\nthrow new Error('script body')`
  expect(await saveWorkflowScript({ script, scope, cwd })).toMatchObject({ name })
  return script
}

function slash(ctx: ProcessUserInputContext, name: string) {
  return processSlashCommand('/' + name, [], [], [], ctx, () => {})
}

test.each(['project', 'user'] as const)('an active phone session resolves a new %s workflow through prompt input', async scope => {
  using mobile = spyOn(bundledCli, 'isMobileSidecar').mockReturnValue(true)
  const commands = filterCommandsForHeadlessMode(await getCommands(project))
  const ctx = context(commands)
  const name = 'fresh-check'
  expect((await slash(ctx, name)).resultText).toBe('Unknown skill: fresh-check')
  const script = await save(name, scope)
  expect(await resolveScriptForTesting({ name })).toEqual({ script })
  const args = 'items "one", "two"'
  const result = await processUserInput({
    input: [{ type: 'text', text: `/${name} ${args}` }],
    mode: 'prompt', context: ctx, setToolJSX: () => {}, querySource: 'sdk',
  })
  expect(result.resultText).toBeUndefined()
  expect(result.shouldQuery).toBe(true)
  expect(result.allowedTools).toEqual([])
  const meta = result.messages.filter(message => message.type === 'user' && message.isMeta)
  expect(meta).toHaveLength(1)
  const content = meta[0]?.type === 'user' && meta[0].message.content
  if (!Array.isArray(content) || content[0]?.type !== 'text') throw new Error('Expected a workflow prompt')
  expect(content).toHaveLength(1)
  expect(content[0].text).toContain('Run the saved workflow "fresh-check" by calling Workflow exactly once')
  expect(content[0].text).toContain(JSON.stringify(args))
  expect(content[0].text).not.toContain('script body')
  expect(findCommand(name, commands)).toBeUndefined()
})

test('desktop resolves project before personal workflows and retains the original permission check', async () => {
  const ctx = context(await getCommands(project))
  ctx.options.isNonInteractiveSession = false
  const other = join(root, 'project', 'other')
  await mkdir(join(other, '.git'), { recursive: true })
  await save('other-check', 'project', other)
  await save('local-check', 'user')
  await save('local-check')
  setCwdState(other)
  expect((await slash(ctx, 'other-check')).resultText).toBe('Unknown skill: other-check')
  expect((await slash(ctx, 'local-check')).shouldQuery).toBe(true)
  expect(getInvokedSkills().get(':local-check')?.skillPath).toBe('projectSettings:local-check')
  expect((await WorkflowTool.checkPermissions({ name: 'local-check' }, ctx)).behavior).toBe('ask')
})

test('a missing phone project does not redirect a personal workflow lookup', async () => {
  using mobile = spyOn(bundledCli, 'isMobileSidecar').mockReturnValue(true)
  const ctx = context(filterCommandsForHeadlessMode(await getCommands(project)))
  await save('personal-check', 'user')
  setOriginalCwd(join(root, 'project', 'missing'))
  expect((await slash(ctx, 'personal-check')).resultText).toBe('Unknown skill: personal-check')
})

test('a saved workflow cannot claim a built-in command or an alias hidden in print mode', async () => {
  await save('cost')
  await save('settings')
  const commands = await getCommands(project)
  expect(findCommand('cost', commands)?.type).toBe('local')
  expect(findCommand('settings', commands)?.name).toBe('config')
  const ctx = context(filterCommandsForHeadlessMode(commands))
  expect((await slash(ctx, 'settings')).resultText).toBe('Unknown skill: settings')
})

test('registered skills and plugin aliases keep priority over later saves', async () => {
  const skill: Command = {
    name: 'chosen-skill', type: 'prompt', description: 'fixture', progressMessage: 'loading',
    contentLength: 0, source: 'projectSettings',
    getPromptForCommand: async () => [{ type: 'text', text: 'skill content' }],
  }
  const plugin: Command = {
    ...skill, name: 'plugin:chosen', source: 'plugin', aliases: ['chosen-alias'],
    getPromptForCommand: async () => [{ type: 'text', text: 'plugin content' }],
  }
  const ctx = context([...await getCommands(project), skill, plugin])
  await save('chosen-skill')
  await save('chosen-alias')
  expect(JSON.stringify((await slash(ctx, 'chosen-skill')).messages)).toContain('skill content')
  expect(JSON.stringify((await slash(ctx, 'chosen-alias')).messages)).toContain('plugin content')
})

test('a dynamically discovered skill wins over a cached workflow on command refresh', async () => {
  const name = 'nested-check'
  await save(name)
  expect(findCommand(name, await getCommands(project))?.kind).toBe('workflow')
  const dir = join(project, 'nested', '.claude', 'skills')
  await mkdir(join(dir, name), { recursive: true })
  await writeFile(join(dir, name, 'SKILL.md'), '---\ndescription: Nested check\n---\nNested skill body')
  try {
    await addSkillDirectories([dir])
    const ctx = context(filterCommandsForHeadlessMode(await getCommands(project)))
    expect(JSON.stringify((await slash(ctx, name)).messages)).toContain('Nested skill body')
  } finally {
    clearDynamicSkills()
  }
})

test('disabled and lean sessions reject saved workflows in both fresh and cached command lists', async () => {
  await save('previous-check')
  const ctx = context(filterCommandsForHeadlessMode(await getCommands(project)))
  await save('late-check')
  process.env.CLAUDE_CODE_DISABLE_WORKFLOWS = '1'
  for (const name of ['previous-check', 'late-check']) {
    expect((await slash(ctx, name)).shouldQuery).toBe(false)
  }
  delete process.env.CLAUDE_CODE_DISABLE_WORKFLOWS
  setAgentProfile('lean')
  for (const name of ['previous-check', 'late-check']) {
    expect((await slash(ctx, name)).shouldQuery).toBe(false)
  }
})

test('skipped input, restricted tools and delegated callers cannot discover a new workflow', async () => {
  const ctx = context(filterCommandsForHeadlessMode(await getCommands(project)))
  const name = 'main-only'
  await save(name)
  const plain = await processUserInput({
    input: '/' + name, mode: 'prompt', context: ctx, setToolJSX: () => {},
    skipSlashCommands: true, skipAttachments: true, querySource: 'sdk',
  })
  expect(plain.messages[0]).toMatchObject({ type: 'user', message: { content: '/main-only' } })
  expect(JSON.stringify(plain.messages)).not.toContain('Run the saved workflow')
  await expect(processPromptSlashCommand(name, '', ctx.options.commands, ctx)).rejects.toThrow('Unknown command')
  const unknown = { resultText: 'Unknown skill: main-only', shouldQuery: false }
  expect(await slash(context([]), name)).toMatchObject(unknown)
  const mcp: Command = {
    type: 'prompt', name: 'mcp__fixture', description: 'fixture', progressMessage: 'loading',
    contentLength: 0, source: 'mcp', isMcp: true, getPromptForCommand: async () => [],
  }
  expect(await slash(context([mcp]), name)).toMatchObject(unknown)
  expect(await slash(context([{ ...mcp, isMcp: undefined }]), name)).toMatchObject(unknown)
  expect(await slash({ ...ctx, options: { ...ctx.options, tools: [] } }, name)).toMatchObject(unknown)
  expect(await slash({ ...ctx, agentId: createAgentId() }, name)).toMatchObject(unknown)
  expect(await runWithAgentContext({ agentType: 'subagent', agentId: 'child' }, () => slash(ctx, name))).toMatchObject(unknown)
  process.env.ECHOFLOW_TEAM_WORKER = '1'
  expect(await slash(ctx, name)).toMatchObject(unknown)
})
