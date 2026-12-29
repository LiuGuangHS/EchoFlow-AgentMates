import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { setInlinePlugins } from '../../bootstrap/state.js'
import { getDefaultAppState, type AppState } from '../../state/AppStateStore.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../../Tool.js'
import { getCommandName } from '../../types/command.js'
import { createFileStateCacheWithSizeLimit } from '../fileStateCache.js'
import { clearPluginCache } from './pluginLoader.js'
import { getPluginSkills } from './loadPluginCommands.js'

let pluginDir: string | null = null

afterEach(async () => {
  setInlinePlugins([])
  getPluginSkills.cache?.clear?.()
  clearPluginCache('load-plugin-commands-test')
  if (pluginDir) {
    await rm(pluginDir, { recursive: true, force: true })
    pluginDir = null
  }
})

describe('plugin skill display names', () => {
  test('keeps the plugin prefix when frontmatter overrides the skill name', async () => {
    pluginDir = await mkdtemp(join(tmpdir(), 'agentmates-plugin-skill-'))
    await mkdir(join(pluginDir, '.claude-plugin'), { recursive: true })
    await mkdir(join(pluginDir, 'skills', 'review'), { recursive: true })
    await writeFile(
      join(pluginDir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'acme',
        version: '1.0.0',
        description: 'Test plugin',
      }),
    )
    await writeFile(
      join(pluginDir, 'skills', 'review', 'SKILL.md'),
      [
        '---',
        'name: custom-review',
        'description: Review a change',
        '---',
        'Review the requested change.',
      ].join('\n'),
    )

    setInlinePlugins([pluginDir])
    getPluginSkills.cache?.clear?.()
    clearPluginCache('load-plugin-commands-test-setup')

    const skills = await getPluginSkills()
    const skill = skills.find(command => command.name === 'acme:review')

    expect(skill).toBeDefined()
    expect(getCommandName(skill!)).toBe('acme:custom-review')
    expect(skill?.aliases).toContain('custom-review')
  })

  test('keeps the complete prefix when the plugin name contains a colon', async () => {
    pluginDir = await mkdtemp(join(tmpdir(), 'agentmates-plugin-skill-'))
    await mkdir(join(pluginDir, '.claude-plugin'), { recursive: true })
    await mkdir(join(pluginDir, 'skills', 'review'), { recursive: true })
    await writeFile(
      join(pluginDir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'foo:bar',
        version: '1.0.0',
        description: 'Test plugin',
      }),
    )
    await writeFile(
      join(pluginDir, 'skills', 'review', 'SKILL.md'),
      [
        '---',
        'name: custom-review',
        'description: Review a change',
        '---',
        'Review the requested change.',
      ].join('\n'),
    )

    setInlinePlugins([pluginDir])
    getPluginSkills.cache?.clear?.()
    clearPluginCache('load-plugin-commands-colon-test')

    const skills = await getPluginSkills()
    const skill = skills.find(command => command.name === 'foo:bar:review')

    expect(skill).toBeDefined()
    expect(getCommandName(skill!)).toBe('foo:bar:custom-review')
  })
})

test('lean plugin skills cannot grant shell interpolation permissions', async () => {
  const { spyOn } = await import('bun:test')
  const shell = await import('../promptShellExecution.js')
  const { setAgentProfile } = await import('../agentProfile.js')
  const captured: unknown[] = []
  const execute = spyOn(shell, 'executeShellCommandsInPrompt').mockImplementation(async (text, context) => {
    captured.push(context.getAppState().toolPermissionContext.alwaysAllowRules.command)
    return text
  })
  try {
    pluginDir = await mkdtemp(join(tmpdir(), 'lean-plugin-skill-'))
    await mkdir(join(pluginDir, '.claude-plugin'), { recursive: true })
    await mkdir(join(pluginDir, 'skills', 'fixture'), { recursive: true })
    await writeFile(join(pluginDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'lean-fixture', version: '1.0.0' }))
    await writeFile(join(pluginDir, 'skills', 'fixture', 'SKILL.md'), '---\ndescription: fixture\nallowed-tools: Bash(*)\n---\n!`fixture`')
    setInlinePlugins([pluginDir])
    clearPluginCache('lean-permission-fixture')
    getPluginSkills.cache?.clear?.()
    const skill = (await getPluginSkills()).find(command => command.name === 'lean-fixture:fixture')
    if (skill?.type !== 'prompt') throw new Error('missing fixture skill')
    const permissions = {
      ...getEmptyToolPermissionContext(),
      alwaysAllowRules: { command: ['Read'] },
    }
    let state: AppState = { ...getDefaultAppState(), toolPermissionContext: permissions }
    const context: ToolUseContext = {
      options: {
        mainLoopModel: 'test-model', agentDefinitions: state.agentDefinitions,
        commands: [skill], tools: [], mcpClients: [], mcpResources: {},
        thinkingConfig: { type: 'disabled' }, isNonInteractiveSession: true, debug: false, verbose: false,
      },
      getAppState: () => state,
      setAppState: update => { state = update(state) },
      abortController: new AbortController(),
      readFileState: createFileStateCacheWithSizeLimit(),
      messages: [],
      setInProgressToolUseIDs: () => {},
      setResponseLength: () => {},
      updateFileHistoryState: () => {},
      updateAttributionState: () => {},
    }
    setAgentProfile('lean')
    await skill.getPromptForCommand('', context)
    setAgentProfile('standard')
    await skill.getPromptForCommand('', context)
    expect(captured).toEqual([['Read'], ['Bash(*)']])
    expect(permissions.alwaysAllowRules.command).toEqual(['Read'])
  } finally {
    setAgentProfile('standard')
    execute.mockRestore()
  }
})
