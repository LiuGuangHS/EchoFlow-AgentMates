import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { CACHE_PATHS } from '../cachePaths.js'
import { getErrorLogByIndex } from '../log.js'

const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR

afterEach(() => {
  if (originalClaudeConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR
  } else {
    process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir
  }
})

describe('CACHE_PATHS portable mode', () => {
  test('error logs resolve a Unicode filename inside the selected storage root', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'agentmates-errors-'))
    try {
      process.env.CLAUDE_CONFIG_DIR = configDir
      const directory = CACHE_PATHS.errors()
      expect(directory.startsWith(join(configDir, 'Cache'))).toBe(true)
      await mkdir(directory, { recursive: true })
      const path = join(directory, '会话 测试.json')
      await writeFile(path, JSON.stringify([{
        type: 'user', message: { role: 'user', content: '查日志\n下一行' },
        timestamp: '2026-01-01T00:00:00.000Z',
      }]))
      expect(await getErrorLogByIndex(0)).toMatchObject({ fullPath: path, messageCount: 1, firstPrompt: '查日志' })
      expect(await getErrorLogByIndex(1)).toBeNull()
    } finally {
      await rm(configDir, { recursive: true, force: true })
    }
  })

  test('places logs under CLAUDE_CONFIG_DIR when portable mode is active', () => {
    const configDir = join(tmpdir(), 'agentmates-portable-cache')
    process.env.CLAUDE_CONFIG_DIR = configDir

    expect(CACHE_PATHS.baseLogs().startsWith(join(configDir, 'Cache'))).toBe(true)
    expect(CACHE_PATHS.errors().startsWith(join(configDir, 'Cache'))).toBe(true)
    expect(CACHE_PATHS.messages().startsWith(join(configDir, 'Cache'))).toBe(true)
    expect(CACHE_PATHS.mcpLogs('test:server').startsWith(join(configDir, 'Cache'))).toBe(true)
  })
})
