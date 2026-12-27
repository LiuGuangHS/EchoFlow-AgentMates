import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadMarkdownFilesForSubdir } from './markdownConfigLoader.js'
import { parseAgentFromMarkdown } from '../tools/AgentTool/loadAgentsDir.js'

test('discovers project commands without a system ripgrep or a file-search override', async () => {
  const root = await mkdtemp(join(tmpdir(), 'markdown-native-fallback-'))
  try {
    const project = join(root, 'project')
    const user = join(root, 'user')
    for (const base of [join(project, '.claude'), user]) {
      const dir = join(base, 'commands', 'nested')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'example.md'), 'Run a local check.')
    }
    // Bun.which can retain the process startup PATH. Probe in a fresh process.
    const child = Bun.spawnSync({
      cmd: [process.execPath, '--no-env-file', '--no-install', '-e', `
        import { getRipgrepStatus } from './ripgrep.ts'
        import { loadMarkdownFilesForSubdir } from './markdownConfigLoader.ts'
        const commands = await loadMarkdownFilesForSubdir('commands', process.env.PROJECT_DIR)
        console.log(JSON.stringify({
          mode: getRipgrepStatus().mode,
          paths: commands.filter(item => item.content === 'Run a local check.').map(item => item.filePath).sort(),
        }))
      `],
      cwd: import.meta.dir,
      env: {
        ...process.env, HOME: root, PATH: root, PROJECT_DIR: project, CLAUDE_CONFIG_DIR: user,
        USE_BUILTIN_RIPGREP: '0', CLAUDE_CODE_USE_NATIVE_FILE_SEARCH: '0',
      },
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
    expect(JSON.parse(child.stdout.toString().trim().split('\n').at(-1)!)).toEqual({
      mode: 'unavailable',
      paths: [
        join(project, '.claude', 'commands', 'nested', 'example.md'),
        join(user, 'commands', 'nested', 'example.md'),
      ].sort(),
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('markdown agent hash follows the parsed bytes through the common loader', async () => {
  const root = await mkdtemp(join(tmpdir(), 'markdown-agent-source-'))
  const oldConfig = process.env.CLAUDE_CONFIG_DIR, oldHome = process.env.HOME, oldNative = process.env.CLAUDE_CODE_USE_NATIVE_FILE_SEARCH
  process.env.HOME = root
  process.env.CLAUDE_CONFIG_DIR = join(root, 'user')
  process.env.CLAUDE_CODE_USE_NATIVE_FILE_SEARCH = '1'
  const project = join(root, 'project'), dir = join(project, '.claude', 'agents')
  const content = '---\nname: fixture\ndescription: Fixture agent\n---\nOriginal instructions.\n'
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'fixture.md'), content)
    loadMarkdownFilesForSubdir.cache.clear?.()
    const file = (await loadMarkdownFilesForSubdir('agents', project)).find(item => item.filePath === join(dir, 'fixture.md'))
    expect(file?.sourceContentHash).toBe(createHash('sha256').update(content).digest('hex'))
    const parsed = parseAgentFromMarkdown(file!.filePath, file!.baseDir, file!.frontmatter, file!.content, file!.source, file!.sourceContentHash)
    expect(parsed?.sourceContentHash).toBe(file!.sourceContentHash)
    expect(parsed?.rawSystemPrompt).toBe('Original instructions.')
  } finally {
    loadMarkdownFilesForSubdir.cache.clear?.()
    if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = oldConfig
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    if (oldNative === undefined) delete process.env.CLAUDE_CODE_USE_NATIVE_FILE_SEARCH
    else process.env.CLAUDE_CODE_USE_NATIVE_FILE_SEARCH = oldNative
    await rm(root, { recursive: true, force: true })
  }
})
