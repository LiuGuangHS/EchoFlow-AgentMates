import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import agentCommand from '../../commands/agent.js'
import teamCommand from '../../commands/team.js'
import type { Command } from '../../commands.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { AgentDefinition } from '../../tools/AgentTool/loadAgentsDir.js'
import { createAssistantMessage } from '../messages.js'
import type { ProcessUserInputContext } from './processUserInput.js'

const savedApiKey = process.env.ANTHROPIC_API_KEY
process.env.ANTHROPIC_API_KEY = 'test-key'
afterAll(() => {
  if (savedApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
  else process.env.ANTHROPIC_API_KEY = savedApiKey
})

const agentRuntime = await import('../../tools/AgentTool/runAgent.js')
const { processSlashCommand } = await import('./processSlashCommand.js')

beforeEach(() => {
  spyOn(agentRuntime, 'runAgent').mockImplementation(async function* () {
    yield createAssistantMessage({ content: 'debugger result' })
  })
})
afterEach(() => mock.restore())

const makeAgent = (agentType: string): AgentDefinition => ({
  agentType,
  whenToUse: `Use ${agentType}`,
  source: 'built-in',
  baseDir: 'built-in',
  getSystemPrompt: () => `${agentType} prompt`,
})

function makeContext(
  activeAgents: AgentDefinition[],
  commands: Command[] = [agentCommand],
): ProcessUserInputContext {
  const toolContext = createToolUseContext({
    ...getDefaultAppState(),
    agentDefinitions: { activeAgents, allAgents: activeAgents },
  }, { commands })
  const context: ProcessUserInputContext = {
    ...toolContext,
    options: { ...toolContext.options, theme: 'dark', ideInstallationStatus: null },
    setMessages: update => { context.messages = update(context.messages) },
    onChangeAPIKey: mock(),
  }
  return context
}

function metaPromptText(result: Awaited<ReturnType<typeof processSlashCommand>>): string {
  const metaPrompt = result.messages.find(
    message => message.type === 'user' && message.isMeta,
  )
  if (metaPrompt?.type !== 'user' || !Array.isArray(metaPrompt.message.content)) {
    throw new Error('Expected a meta user message with content blocks')
  }
  return metaPrompt.message.content
    .map(block => ('text' in block ? block.text : ''))
    .join('\n')
}

describe('/agent slash command processing', () => {
  test('routes the selected agent through the normal chat loop', async () => {
    const result = await processSlashCommand(
      '/agent debugger fix failing tests',
      [],
      [],
      [],
      makeContext([makeAgent('general-purpose'), makeAgent('debugger')]),
      () => {},
    )

    expect(result.shouldQuery).toBe(true)
    expect(agentRuntime.runAgent).not.toHaveBeenCalled()

    expect(
      result.messages.some(
        message =>
          message.type === 'user' &&
          typeof message.message.content === 'string' &&
          message.message.content.includes('<local-command-stdout>'),
      ),
    ).toBe(false)

    const prompt = metaPromptText(result)
    expect(prompt).toContain('subagent_type "debugger"')
    expect(prompt).toContain('fix failing tests')
  })

  test('shows usage when the agent prompt is missing', async () => {
    const result = await processSlashCommand(
      '/agent debugger',
      [],
      [],
      [],
      makeContext([makeAgent('general-purpose'), makeAgent('debugger')]),
      () => {},
    )

    expect(result.shouldQuery).toBe(false)
    expect(agentRuntime.runAgent).not.toHaveBeenCalled()
    expect(
      result.messages.some(
        message => message.type === 'user' && message.message.content === 'Usage: /agent <agent> <prompt>',
      ),
    ).toBe(true)
  })
})

describe('/team slash command processing', () => {
  test('queries the model with actionable help for an exact /team invocation', async () => {
    const result = await processSlashCommand(
      '/team',
      [],
      [],
      [],
      makeContext([], [teamCommand]),
      () => {},
    )

    expect(result.shouldQuery).toBe(true)
    expect(metaPromptText(result)).toContain('/team <goal>')
    expect(
      result.messages.some(
        message =>
          message.type === 'user' &&
          typeof message.message.content === 'string' &&
          message.message.content.includes('<local-command-stdout>'),
      ),
    ).toBe(false)
  })

  test('carries the exact goal and structured team tools into the normal turn', async () => {
    const result = await processSlashCommand(
      '/team audit authentication and fix the highest-risk issue',
      [],
      [],
      [],
      makeContext([], [teamCommand]),
      () => {},
    )

    expect(result.shouldQuery).toBe(true)
    expect(metaPromptText(result)).toContain('audit authentication and fix the highest-risk issue')
    expect(metaPromptText(result)).toContain('TeamCreate')
    expect(result.allowedTools).toEqual(expect.arrayContaining([
      'TeamCreate',
      'TaskCreate',
      'TaskUpdate',
      'Agent',
      'SendMessage',
    ]))
  })
})
