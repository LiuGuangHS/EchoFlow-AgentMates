import { describe, expect, mock, test } from 'bun:test'
import { createToolUseContext } from '../../tests/fixtures/toolUseContext.js'
import type { CanUseToolFn } from '../hooks/useCanUseTool.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import type { ToolUseContext } from '../Tool.js'
import { BashTool } from '../tools/BashTool/BashTool.js'
import { getSimplePrompt } from '../tools/BashTool/prompt.js'
import { PowerShellTool } from '../tools/PowerShellTool/PowerShellTool.js'
import { executeShellCommandsInPrompt } from '../utils/promptShellExecution.js'
import {
  buildCommitPrompt,
  getCommitAllowedTools,
  getPromptContent as getCommitPrompt,
} from './commit.js'
import {
  buildCommitPushPrPrompt,
  getCommitPushPrAllowedTools,
  getPromptContent as getCommitPushPrPrompt,
} from './commit-push-pr.js'
import {
  buildSecurityReviewPrompt,
  getSecurityReviewMarkdown,
} from './security-review.js'

function createTool(tool: typeof BashTool | typeof PowerShellTool, stdout: string) {
  return {
    ...tool,
    call: mock(async (_input: { command: string }, _context: ToolUseContext) => ({
      data: { stdout, stderr: '', interrupted: false },
    })),
  }
}

const allow: CanUseToolFn = async () => ({ behavior: 'allow' })

function createContext() {
  return createToolUseContext(getDefaultAppState())
}

function createPromptExecutor(expectedCommandName: string) {
  return mock<typeof executeShellCommandsInPrompt>(
    async (_text, executionContext, commandName, shell) => {
      expect(commandName).toBe(expectedCommandName)
      expect(shell).toBe('powershell')
      const allowed = executionContext.getAppState().toolPermissionContext
        .alwaysAllowRules.command
      if (!allowed) throw new Error('Missing shell command permission rules')
      expect(allowed.some(rule => rule.startsWith('PowerShell('))).toBe(true)
      expect(allowed.some(rule => rule.startsWith('Bash('))).toBe(false)
      return 'processed'
    },
  )
}

describe('built-in command shell prompts', () => {
  test('uses PowerShell permission rules and here-strings for commit', () => {
    expect(getCommitAllowedTools('powershell')).toEqual([
      'PowerShell(git add:*)',
      'PowerShell(git status:*)',
      'PowerShell(git commit:*)',
    ])

    const prompt = getCommitPrompt('powershell')
    expect(prompt).toContain("$commitMessage = @'")
    expect(prompt).toContain('git commit -m $commitMessage')
    expect(prompt).not.toContain("cat <<'EOF'")
  })

  test('keeps Bash syntax when Bash is selected', () => {
    const prompt = getCommitPrompt('bash')
    expect(prompt).toContain("cat <<'EOF'")
    expect(prompt).not.toContain("$commitMessage = @'")
  })

  test('uses PowerShell-safe probing and multiline arguments for commit-push-pr', () => {
    const tools = getCommitPushPrAllowedTools('powershell')
    expect(tools).toContain('PowerShell(gh pr view:*)')
    expect(tools).not.toContain('Bash(gh pr view:*)')

    const prompt = getCommitPushPrPrompt('main', 'powershell')
    expect(prompt).toContain('2>$null')
    expect(prompt).toContain("$prBody = @'")
    expect(prompt).not.toContain('/dev/null')
    expect(prompt).not.toContain("cat <<'EOF'")
  })

  test('keeps the Bash commit-push-pr prompt unchanged in shape', () => {
    const prompt = getCommitPushPrPrompt('main', 'bash')
    expect(prompt).toContain('2>/dev/null || true')
    expect(prompt).toContain("cat <<'EOF'")
    expect(prompt).not.toContain('2>$null')
  })

  test('uses PowerShell permissions for the security review command', () => {
    const markdown = getSecurityReviewMarkdown('powershell')
    expect(markdown).toContain('allowed-tools: PowerShell(git diff:*)')
    expect(markdown).not.toContain('allowed-tools: Bash(')
  })

  test('builds /commit with PowerShell execution and permissions', async () => {
    const execute = createPromptExecutor('/commit')
    const result = await buildCommitPrompt(createContext(), {
      resolveShell: () => 'powershell',
      execute,
    })

    expect(result).toEqual([{ type: 'text', text: 'processed' }])
    expect(execute).toHaveBeenCalledTimes(1)
  })

  test('builds /commit-push-pr without contacting GitHub', async () => {
    const execute = createPromptExecutor('/commit-push-pr')
    const result = await buildCommitPushPrPrompt(
      'keep the title short',
      createContext(),
      {
        resolveShell: () => 'powershell',
        execute,
        getBranch: async () => 'main',
      },
    )

    expect(result).toEqual([{ type: 'text', text: 'processed' }])
    expect(execute.mock.calls[0]?.[0]).toContain(
      '## Additional instructions from user\n\nkeep the title short',
    )
  })

  test('builds /security-review with PowerShell execution and permissions', async () => {
    const execute = createPromptExecutor('security-review')
    const result = await buildSecurityReviewPrompt(createContext(), {
      resolveShell: () => 'powershell',
      execute,
    })

    expect(result).toEqual([{ type: 'text', text: 'processed' }])
    expect(execute).toHaveBeenCalledTimes(1)
  })

  test('fails clearly when no shell is enabled', async () => {
    const context = createContext()
    await expect(
      buildCommitPrompt(context, { resolveShell: () => null }),
    ).rejects.toThrow('No supported command shell is available')
    await expect(
      buildCommitPushPrPrompt('', context, {
        resolveShell: () => null,
      }),
    ).rejects.toThrow('No supported command shell is available')
    await expect(
      buildSecurityReviewPrompt(context, {
        resolveShell: () => null,
      }),
    ).rejects.toThrow('No supported command shell is available')
  })
})

describe('commit and PR prompts', () => {
  test('never inject Claude attribution into commit or PR instructions', () => {
    const previous = process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS
    process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS = 'false'
    try {
      const bashPrompt = getSimplePrompt()
      // Non-vacuous: both the external and ant variants carry this line.
      expect(bashPrompt).toContain('NEVER skip hooks')

      const prompts = [
        bashPrompt,
        getCommitPrompt('bash'),
        getCommitPushPrPrompt('main', 'bash'),
      ]
      for (const prompt of prompts) {
        expect(prompt).not.toContain('Co-Authored-By')
        expect(prompt).not.toContain('Generated with Claude Code')
      }
    } finally {
      if (previous === undefined) {
        delete process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS
      } else {
        process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS = previous
      }
    }
  })
})

describe('embedded command shell routing', () => {
  test('executes PowerShell content without losing Unicode or tabs', async () => {
    const bash = createTool(BashTool, 'bash-output')
    const powershell = createTool(PowerShellTool, '中文\tpowershell-output')

    const result = await executeShellCommandsInPrompt(
      'result: !`Write-Output 中文`',
      createContext(),
      '/windows-command',
      'powershell',
      {
        availability: { bash: false, powershell: true },
        bashTool: bash,
        powerShellTool: powershell,
        checkPermission: allow,
      },
    )

    expect(result).toBe('result: 中文\tpowershell-output')
    expect(powershell.call).toHaveBeenCalledTimes(1)
    expect(powershell.call.mock.calls[0]?.[0]).toEqual({
      command: 'Write-Output 中文',
    })
    expect(bash.call).not.toHaveBeenCalled()
  })

  test('keeps Bash content on Bash', async () => {
    const bash = createTool(BashTool, 'bash-output')
    const powershell = createTool(PowerShellTool, 'powershell-output')

    const result = await executeShellCommandsInPrompt(
      'result: !`printf ok`',
      createContext(),
      '/bash-command',
      'bash',
      {
        availability: { bash: true, powershell: false },
        bashTool: bash,
        powerShellTool: powershell,
        checkPermission: allow,
      },
    )

    expect(result).toBe('result: bash-output')
    expect(bash.call).toHaveBeenCalledTimes(1)
    expect(bash.call.mock.calls[0]?.[0]).toEqual({ command: 'printf ok' })
    expect(powershell.call).not.toHaveBeenCalled()
  })

  test('reports an unavailable explicit shell instead of changing syntax', async () => {
    await expect(
      executeShellCommandsInPrompt(
        'result: !`printf ok`',
        createContext(),
        '/bash-command',
        'bash',
        { availability: { bash: false, powershell: true } },
      ),
    ).rejects.toThrow('Bash is required to execute commands in /bash-command')
  })
})
