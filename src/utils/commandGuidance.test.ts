import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as flags from '../services/analytics/growthbook.js'
import * as sockets from './claudeInChrome/common.js'
import { createChromeContext } from './claudeInChrome/mcpServer.js'
import * as debug from './debug.js'
import { getHookEventMetadata } from './hooks/hooksConfigManager.js'
import { validatePluginContents, validatePluginManifest } from './plugins/validatePlugin.js'

afterEach(() => mock.restore())

test('hook setup distinguishes blocking prompts from informational startup and load events', () => {
  const menu = getHookEventMetadata(['Read', 'Edit'])
  expect(menu.PreToolUse.matcherMetadata).toEqual({ fieldToMatch: 'tool_name', values: ['Read', 'Edit'] })
  expect(menu.Stop.summary).toBe('Right before EchoFlow AgentMates concludes its response')
  expect(menu.UserPromptSubmit.description.split('\n')).toContain(
    'Exit code 2 - block processing, erase original prompt, and show stderr to user only',
  )
  for (const event of [menu.UserPromptSubmit, menu.SessionStart, menu.Setup]) {
    expect(event.description.split('\n')).toContain('Exit code 0 - stdout shown to the assistant')
  }
  for (const event of [menu.SessionStart, menu.Setup]) {
    expect(event.description.split('\n')).toContain('Blocking errors are ignored')
  }
  expect(menu.SessionStart.matcherMetadata).toEqual({
    fieldToMatch: 'source', values: ['startup', 'resume', 'clear', 'compact'],
  })
  expect(menu.Setup.matcherMetadata).toEqual({ fieldToMatch: 'trigger', values: ['init', 'maintenance'] })
  expect(menu.InstructionsLoaded.description).toContain(
    'trigger_file_path (optional — the file the assistant accessed that caused the load)',
  )
  expect(menu.InstructionsLoaded.description).toContain('This hook is observability-only and does not support blocking.')
})

test('plugin authors can fix marketplace-only fields, names and command descriptions without losing valid commands', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-guidance-'))
  try {
    const path = join(dir, 'plugin.json')
    const manifest = { version: '1.0.0', description: 'Review changes', author: { name: 'Fixture' } }
    await writeFile(path, JSON.stringify({ ...manifest, name: 'MyPlugin', category: 'tools' }))
    const result = await validatePluginManifest(path)
    expect(result.success).toBe(true)
    expect(result.errors).toEqual([])
    expect(result.warnings).toEqual([
      {
        path: 'category',
        message: "Field 'category' belongs in the marketplace entry (marketplace.json), " +
          "not plugin.json. It's harmless here but unused — EchoFlow AgentMates ignores it at load time.",
      },
      {
        path: 'name',
        message: 'Plugin name "MyPlugin" is not kebab-case. EchoFlow AgentMates accepts it, ' +
          'but the Claude.ai marketplace sync requires kebab-case (lowercase letters, digits, and hyphens only, e.g., "my-plugin").',
      },
    ])
    await writeFile(path, JSON.stringify({ ...manifest, name: 'my-plugin' }))
    expect(await validatePluginManifest(path)).toMatchObject({ success: true, errors: [], warnings: [] })

    await mkdir(join(dir, 'commands'))
    const filePath = join(dir, 'commands', 'review.md')
    await writeFile(filePath, '---\nname: review\n---\nReview changes.')
    expect(await validatePluginContents(dir)).toEqual([{
      fileType: 'command', filePath, success: true, errors: [],
      warnings: [{
        path: 'description',
        message: 'No description in frontmatter. A description helps users and the assistant understand when to use this command.',
      }],
    }])
    await writeFile(filePath, '---\nname: review\ndescription: Review changes\n---\nReview changes.')
    expect(await validatePluginContents(dir)).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Chrome distinguishes a mismatched account from a disconnected extension', () => {
  spyOn(flags, 'getFeatureValue_CACHED_MAY_BE_STALE').mockImplementation((_, fallback) => fallback)
  spyOn(sockets, 'getSecureSocketPath').mockReturnValue(join(tmpdir(), 'offline.sock'))
  const log = spyOn(debug, 'logForDebugging').mockImplementation(() => {})
  const context = createChromeContext({ CLAUDE_CHROME_PERMISSION_MODE: 'ask' }) as {
    initialPermissionMode: string
    onAuthenticationError(): void
    onToolCallDisconnected(): string
  }
  expect(context.initialPermissionMode).toBe('ask')
  context.onAuthenticationError()
  expect(log).toHaveBeenCalledWith(
    'Authentication error occurred. Please ensure you are logged into the Claude browser extension with the same claude.ai account as EchoFlow AgentMates.',
    { level: 'warn' },
  )
  const help = context.onToolCallDisconnected()
  expect(help).toContain('Browser extension is not connected.')
  expect(help).toContain('installed and running (https://claude.ai/chrome)')
  expect(help).toContain('logged into claude.ai with the same account as EchoFlow AgentMates.')
  expect(help).toContain('you may need to restart Chrome for the installation to take effect.')
})
