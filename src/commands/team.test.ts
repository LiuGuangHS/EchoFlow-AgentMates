import { afterAll, describe, expect, test } from 'bun:test'
import { createToolUseContext } from '../../tests/fixtures/toolUseContext.js'
import { getDefaultAppState } from '../state/AppStateStore.js'

const savedApiKey = process.env.ANTHROPIC_API_KEY
process.env.ANTHROPIC_API_KEY = 'test-key'
afterAll(() => {
  if (savedApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
  else process.env.ANTHROPIC_API_KEY = savedApiKey
})

const { builtInCommandNames } = await import('../commands.js')
const { default: teamCommand } = await import('./team.js')

describe('/team command', () => {
  test('is registered as a built-in slash command', () => {
    expect(builtInCommandNames().has('team')).toBe(true)
  })

  test('is enabled by the Agent Teams project opt-in', () => {
    const previous = process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS
    process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = '1'
    try {
      expect(teamCommand.isEnabled?.()).toBe(true)
    } finally {
      if (previous === undefined) {
        delete process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS
      } else {
        process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = previous
      }
    }
  })

  test('turns an empty invocation into actionable help instead of a silent turn', async () => {
    const context = createToolUseContext(getDefaultAppState())
    await expect(teamCommand.getPromptForCommand('', context)).resolves.toEqual([
      {
        type: 'text',
        text: expect.stringContaining('/team <goal>'),
      },
    ])
  })

  test('preserves the requested goal and directs the model through TeamCreate', async () => {
    const [prompt] = await teamCommand.getPromptForCommand(
      'audit authentication and fix the highest-risk issue',
      createToolUseContext(getDefaultAppState()),
    )

    expect(prompt?.type).toBe('text')
    expect(prompt && 'text' in prompt ? prompt.text : '').toContain(
      'audit authentication and fix the highest-risk issue',
    )
    expect(prompt && 'text' in prompt ? prompt.text : '').toContain('TeamCreate')
  })
})
