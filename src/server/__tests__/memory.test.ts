import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { handleMemoryApi } from '../api/memory.js'
import * as bundledCli from '../../utils/desktopBundledCli.js'
import { sanitizePath } from '../../utils/path.js'
import { getProjectRoot, setProjectRoot } from '../../bootstrap/state.js'
import { getAutoMemPath } from '../../memdir/paths.js'

let tmpDir: string
let originalConfigDir: string | undefined
let originalHome: string | undefined
let originalUserProfile: string | undefined

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-memory-api-'))
  originalConfigDir = process.env.CLAUDE_CONFIG_DIR
  originalHome = process.env.HOME
  originalUserProfile = process.env.USERPROFILE
  process.env.CLAUDE_CONFIG_DIR = tmpDir
  process.env.HOME = tmpDir
  process.env.USERPROFILE = tmpDir
})

afterEach(async () => {
  if (originalConfigDir !== undefined) {
    process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  } else {
    delete process.env.CLAUDE_CONFIG_DIR
  }
  if (originalHome !== undefined) {
    process.env.HOME = originalHome
  } else {
    delete process.env.HOME
  }
  if (originalUserProfile !== undefined) {
    process.env.USERPROFILE = originalUserProfile
  } else {
    delete process.env.USERPROFILE
  }
  await fs.rm(tmpDir, { recursive: true, force: true })
})

async function listProjects(cwd: string) {
  const response = await request('GET', `/api/memory/projects?cwd=${encodeURIComponent(cwd)}`)
  expect(response.status).toBe(200)
  return (await response.json() as {
    projects: Array<{ id: string; label: string; isCurrent: boolean; memoryDir: string }>
  }).projects
}

describe('memory API', () => {
  it('selects only the phone project that wrote the memory, including after a checkout replacement', async () => {
    const original = getProjectRoot()
    const appRoot = process.env.CLAUDE_APP_ROOT
    const root = path.join(await fs.realpath(tmpDir), 'project')
    const alpha = path.join(root, 'Alpha')
    const beta = path.join(root, 'Beta')
    const phone = spyOn(bundledCli, 'isMobileSidecar').mockReturnValue(true)
    try {
      process.env.CLAUDE_APP_ROOT = path.dirname(root)
      await fs.mkdir(path.join(root, '.git'), { recursive: true })
      for (const dir of [alpha, beta]) {
        await fs.mkdir(dir)
        setProjectRoot(dir)
        const memory = getAutoMemPath()
        await fs.mkdir(memory, { recursive: true })
        await fs.writeFile(path.join(memory, 'MEMORY.md'), path.basename(dir), { flag: 'wx' })
      }
      for (const dir of [alpha, beta, alpha]) {
        const current = (await listProjects(dir)).filter(project => project.isCurrent)
        expect(current).toMatchObject([{ label: dir }])
        const read = await request('GET', '/api/memory/file?projectId=' + current[0]!.id + '&path=MEMORY.md')
        expect(await read.json()).toMatchObject({ file: { content: path.basename(dir) } })
      }
      await fs.rename(alpha, path.join(root, 'Retired'))
      await fs.mkdir(alpha)
      expect((await listProjects(alpha)).filter(project => project.isCurrent)).toEqual([])
      expect((await listProjects(beta)).filter(project => project.isCurrent)).toMatchObject([{ label: beta }])
    } finally {
      phone.mockRestore()
      if (appRoot === undefined) delete process.env.CLAUDE_APP_ROOT
      else process.env.CLAUDE_APP_ROOT = appRoot
      getAutoMemPath.cache.clear?.()
      setProjectRoot(original)
    }
  })

  it.each([
    ['demo-a', 'demo_a'],
    ['甲方', '乙方'],
  ])('keeps CLI and settings on the same distinct memories for %s and %s', async (first, second) => {
    const original = getProjectRoot()
    const a = path.join(tmpDir, first)
    const b = path.join(tmpDir, second)
    try {
      for (const cwd of [a, b]) await fs.mkdir(path.join(cwd, '.git'), { recursive: true })
      setProjectRoot(a)
      const directoryA = getAutoMemPath()
      await fs.mkdir(directoryA, { recursive: true })
      await fs.writeFile(path.join(directoryA, 'MEMORY.md'), 'only A')
      expect((await listProjects(b)).some(project => project.isCurrent)).toBe(false)

      setProjectRoot(b)
      const directoryB = getAutoMemPath()
      await fs.mkdir(directoryB, { recursive: true })
      // Prompt setup creates the directory even before the first memory is written.
      expect((await listProjects(b)).some(project => project.isCurrent)).toBe(false)
      await fs.writeFile(path.join(directoryB, 'MEMORY.md'), 'only B', { flag: 'wx' })
      const listed = await listProjects(b)
      expect(listed).toHaveLength(2)
      expect(listed[0]).toMatchObject({ label: b, isCurrent: true, memoryDir: path.resolve(directoryB) })
      expect(listed[1]).toMatchObject({ label: a, isCurrent: false })
      const projectId = listed[0]!.id
      const read = await request('GET', `/api/memory/file?projectId=${projectId}&path=MEMORY.md`)
      const { file } = await read.json() as { file: { content: string; updatedAt: string; bytes: number; revision: string } }
      expect(file.content).toBe('only B')
      const save = await request('PUT', '/api/memory/file', {
        projectId, path: 'MEMORY.md', content: 'B updated',
        expectedUpdatedAt: file.updatedAt, expectedBytes: file.bytes, expectedRevision: file.revision,
      })
      expect(save.status).toBe(200)
      expect(await fs.readFile(path.join(directoryB, 'MEMORY.md'), 'utf8')).toBe('B updated')
      expect(await fs.readFile(path.join(directoryA, 'MEMORY.md'), 'utf8')).toBe('only A')
      expect((await listProjects(a))[0]?.id).toBe(listed[1]?.id)
    } finally {
      getAutoMemPath.cache.clear?.()
      setProjectRoot(original)
    }
  })

  it('keeps an unconfirmed old memory out of the active project after an empty session and a mid-file conflict', async () => {
    const a = path.join(tmpDir, 'demo-a')
    const b = path.join(tmpDir, 'demo_a')
    for (const cwd of [a, b]) await fs.mkdir(path.join(cwd, '.git'), { recursive: true })
    const id = sanitizePath(a)
    const project = path.join(tmpDir, 'projects', id)
    await fs.mkdir(path.join(project, 'memory'), { recursive: true })
    await fs.writeFile(path.join(project, 'memory', 'MEMORY.md'), 'only A')
    const session = path.join(project, 'b.jsonl')
    const meta = JSON.stringify({ type: 'session-meta', workDir: b, isMeta: true })
    await fs.writeFile(session, meta)
    expect(await listProjects(b)).toMatchObject([{ id, isCurrent: false }])
    const padding = JSON.stringify({ type: 'assistant', content: 'x'.repeat(96 * 1024) })
    await fs.writeFile(session, [meta, padding, JSON.stringify({ type: 'user', cwd: a }), padding, meta].join('\n'))
    expect(await listProjects(b)).toMatchObject([{ id, isCurrent: false }])
    expect(await fs.readdir(path.dirname(project))).toEqual([id])
  })

  it('keeps ambiguous old memories explicitly accessible regardless of the first recorded cwd', async () => {
    const a = path.join(tmpDir, 'demo-a')
    const b = path.join(tmpDir, 'demo_a')
    for (const cwd of [a, b]) await fs.mkdir(path.join(cwd, '.git'), { recursive: true })
    const id = sanitizePath(a)
    const directory = path.join(tmpDir, 'projects', id)
    const memoryDir = path.join(directory, 'memory')
    await fs.mkdir(memoryDir, { recursive: true })
    await fs.writeFile(path.join(memoryDir, 'MEMORY.md'), 'old')
    const [first, second] = await Promise.all([listProjects(a), listProjects(b)])
    for (const result of [first, second]) {
      expect(result).toMatchObject([{ id, memoryDir, isCurrent: false }])
    }
    const read = await request('GET', `/api/memory/file?projectId=${id}&path=MEMORY.md`)
    expect(await read.json()).toMatchObject({ file: { content: 'old' } })
    await fs.writeFile(path.join(directory, 'first.jsonl'), JSON.stringify({ type: 'user', cwd: a }))
    expect(await listProjects(a)).toMatchObject([{ id, isCurrent: false, label: id }])
    expect(await listProjects(b)).toMatchObject([{ id, isCurrent: false, label: id }])
    await fs.writeFile(path.join(directory, 'second.jsonl'), JSON.stringify({ type: 'user', cwd: b }))
    for (const cwd of [a, b, tmpDir]) {
      const projects = await listProjects(cwd)
      expect(projects).toMatchObject([{ id, isCurrent: false }])
      expect([a, b]).not.toContain(projects[0]?.label)
    }
    expect(await fs.readFile(path.join(memoryDir, 'MEMORY.md'), 'utf8')).toBe('old')
  })

  it('opens the desktop launcher’s memory from the main repository and its authenticated worktree only', async () => {
    const main = path.join(tmpDir, 'demo-a')
    const other = path.join(tmpDir, 'demo_a')
    const worktree = path.join(tmpDir, 'worktree')
    const gitDir = path.join(main, '.git', 'worktrees', 'example')
    await fs.mkdir(gitDir, { recursive: true })
    await fs.mkdir(path.join(other, '.git'), { recursive: true })
    await fs.mkdir(worktree)
    await fs.writeFile(path.join(worktree, '.git'), 'gitdir: ' + gitDir)
    await fs.writeFile(path.join(gitDir, 'commondir'), '../..')
    await fs.writeFile(path.join(gitDir, 'gitdir'), path.join(worktree, '.git'))
    const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '--eval', `
      import fs from 'node:fs/promises'
      globalThis.fetch = async () => { throw new Error('Unexpected network request') }
      const { ConversationService } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../services/conversationService.ts'))})
      const service = new ConversationService()
      service.shouldMarkManagedOAuth = () => false
      Object.assign(process.env, await service.buildChildEnv(process.cwd()))
      const { getAutoMemPath, getAutoMemEntrypoint } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../../memdir/paths.ts'))})
      await fs.mkdir(getAutoMemPath(), { recursive: true })
      await fs.writeFile(getAutoMemEntrypoint(), 'from desktop', { flag: 'wx' })
    `], {
      cwd: worktree,
      env: createSandboxedTestEnvironment(tmpDir, { CLAUDE_CONFIG_DIR: tmpDir }),
      stdout: 'pipe', stderr: 'pipe', timeout: 15000,
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    expect({ code, stderr, stdout }).toEqual({ code: 0, stderr: '', stdout: '' })
    const projects = await listProjects(main)
    expect(projects).toMatchObject([{ label: main, isCurrent: true }])
    expect(await listProjects(worktree)).toEqual(projects)
    expect(await listProjects(other)).toMatchObject([{ label: main, isCurrent: false }])
    expect(await fs.readFile(path.join(projects[0]!.memoryDir, 'MEMORY.md'), 'utf8')).toBe('from desktop')
    await fs.rename(path.join(worktree, '.git'), path.join(tmpDir, 'previous-link'))
    await fs.mkdir(path.join(worktree, '.git'))
    expect(await listProjects(worktree)).toMatchObject([{ label: main, isCurrent: false }])
  }, 20000)

  it('never assigns an unconfirmed legacy directory on GET or CLI startup, including after a colliding session starts', async () => {
    const a = path.join(tmpDir, '甲方')
    const b = path.join(tmpDir, '乙方')
    for (const cwd of [a, b]) await fs.mkdir(path.join(cwd, '.git'), { recursive: true })
    const id = sanitizePath(a)
    const projects = path.join(tmpDir, 'projects')
    const memory = path.join(projects, id, 'memory')
    await fs.mkdir(memory, { recursive: true })
    await fs.writeFile(path.join(memory, 'MEMORY.md'), 'A')
    await fs.writeFile(path.join(projects, id, 'a.jsonl'), JSON.stringify({ type: 'user', cwd: a }))
    expect(await listProjects(a)).toMatchObject([{ id, isCurrent: false }])
    expect(await fs.readdir(projects)).toEqual([id])
    const previous = getProjectRoot()
    try {
      setProjectRoot(a)
      expect(path.resolve(getAutoMemPath())).not.toBe(memory)
      await fs.writeFile(path.join(projects, id, 'b.jsonl'), JSON.stringify({ type: 'user', cwd: b }))
      expect(await listProjects(a)).toMatchObject([{ id, label: id, isCurrent: false }])
      expect(await listProjects(b)).toMatchObject([{ id, isCurrent: false }])
      expect(await fs.readdir(projects)).toEqual([id])
      expect(await fs.readdir(memory)).toEqual(['MEMORY.md'])
      expect(await fs.readFile(path.join(memory, 'MEMORY.md'), 'utf8')).toBe('A')
    } finally {
      setProjectRoot(previous)
      getAutoMemPath.cache.clear?.()
    }
  })

  it('does not infer ownership from an ambiguous directory hierarchy', async () => {
    const nested = path.join(tmpDir, 'workspace', 'app')
    const sibling = path.join(tmpDir, 'workspace-app')
    for (const cwd of [nested, sibling]) await fs.mkdir(path.join(cwd, '.git'), { recursive: true })
    const id = sanitizePath(nested)
    await fs.mkdir(path.join(tmpDir, 'projects', id, 'memory'), { recursive: true })
    for (const cwd of [nested, sibling]) {
      expect(await listProjects(cwd)).toMatchObject([{ id, isCurrent: false }])
    }
  })

  it('rejects a project directory alias to a sibling before reading or writing memory', async () => {
    const projects = path.join(tmpDir, 'projects')
    const original = path.join(projects, 'one', 'memory', 'MEMORY.md')
    await fs.mkdir(path.dirname(original), { recursive: true })
    await fs.writeFile(original, 'only A')
    await fs.symlink(path.join(projects, 'one'), path.join(projects, 'two'), 'dir')
    expect((await listProjects(tmpDir)).map(project => project.id)).toEqual(['one'])
    expect((await request('GET', '/api/memory/file?projectId=two&path=MEMORY.md')).status).toBe(400)
    const write = await request('PUT', '/api/memory/file', {
      projectId: 'two', path: 'MEMORY.md', content: 'wrong project',
    })
    expect(write.status).toBe(400)
    expect(await fs.readFile(original, 'utf8')).toBe('only A')
  })

  it('does not fabricate a current memory project when no memory directory exists', async () => {
    const cwd = path.join(tmpDir, 'fresh-install', 'app')

    const projectsRes = await request('GET', `/api/memory/projects?cwd=${encodeURIComponent(cwd)}`)
    expect(projectsRes.status).toBe(200)
    const projectsBody = await projectsRes.json() as {
      projects: Array<{ id: string; isCurrent: boolean; exists: boolean; fileCount: number }>
    }

    expect(projectsBody.projects).toEqual([])
  })

  it('lists current project memory files with frontmatter metadata', async () => {
    const cwd = path.join(tmpDir, 'workspace', 'app')
    // A sandbox can itself have a .git ancestor above the temporary directory.
    await fs.mkdir(path.join(cwd, '.git'), { recursive: true })
    const projectId = sanitizePath(cwd)
    const memoryDir = path.join(tmpDir, 'projects', projectId, 'memory')
    await fs.mkdir(path.join(memoryDir, 'notes'), { recursive: true })
    await fs.writeFile(
      path.join(memoryDir, 'MEMORY.md'),
      [
        '---',
        'type: project',
        'description: Stable project conventions.',
        '---',
        '',
        '# Project Memory',
      ].join('\n'),
    )
    await fs.writeFile(path.join(memoryDir, 'notes', 'manual.md'), '# Manual')

    const projectsRes = await request('GET', `/api/memory/projects?cwd=${encodeURIComponent(cwd)}`)
    expect(projectsRes.status).toBe(200)
    const projectsBody = await projectsRes.json() as {
      projects: Array<{ id: string; isCurrent: boolean; fileCount: number }>
    }
    expect(projectsBody.projects[0]).toMatchObject({
      id: projectId,
      isCurrent: true,
      fileCount: 2,
    })

    const filesRes = await request('GET', `/api/memory/files?projectId=${encodeURIComponent(projectId)}`)
    expect(filesRes.status).toBe(200)
    const filesBody = await filesRes.json() as {
      files: Array<{ path: string; type?: string; description?: string; isIndex: boolean }>
    }
    expect(filesBody.files[0]).toMatchObject({
      path: 'MEMORY.md',
      type: 'project',
      description: 'Stable project conventions.',
      isIndex: true,
    })
    expect(filesBody.files.some((file) => file.path === 'notes/manual.md')).toBe(true)
  })

  it('uses session metadata for project labels when sanitized paths contain non-ascii characters', async () => {
    const cwd = path.join(tmpDir, '中文 项目', 'GLM', '5V', 'turbo')
    const projectId = sanitizePath(cwd)
    const projectDir = path.join(tmpDir, 'projects', projectId)
    const memoryDir = path.join(projectDir, 'memory')
    await fs.mkdir(memoryDir, { recursive: true })
    await fs.writeFile(path.join(memoryDir, 'MEMORY.md'), '# Project Memory')
    await fs.writeFile(
      path.join(projectDir, 'session.jsonl'),
      JSON.stringify({
        type: 'user',
        cwd,
        message: { role: 'user', content: 'hello' },
      }) + '\n',
    )

    const projectsRes = await request('GET', '/api/memory/projects')
    expect(projectsRes.status).toBe(200)
    const projectsBody = await projectsRes.json() as {
      projects: Array<{ id: string; label: string }>
    }

    const project = projectsBody.projects.find((item) => item.id === projectId)
    expect(project).toMatchObject({ label: cwd })
  })

  it('recovers project labels from existing directories when no session metadata exists', async () => {
    const cwd = path.join(tmpDir, '个人自媒体', '314', 'opus4', 'PicTacticAgent')
    const projectId = sanitizePath(cwd)
    const memoryDir = path.join(tmpDir, 'projects', projectId, 'memory')
    await fs.mkdir(cwd, { recursive: true })
    await fs.mkdir(memoryDir, { recursive: true })
    await fs.writeFile(path.join(memoryDir, 'MEMORY.md'), '# Project Memory')

    const projectsRes = await request('GET', '/api/memory/projects')
    expect(projectsRes.status).toBe(200)
    const projectsBody = await projectsRes.json() as {
      projects: Array<{ id: string; label: string }>
    }

    const project = projectsBody.projects.find((item) => item.id === projectId)
    expect(project).toMatchObject({ label: cwd })
  })

  it('reads and writes only markdown files inside the project memory directory', async () => {
    const projectId = sanitizePath(path.join(tmpDir, 'workspace', 'app'))

    const writeRes = await request('PUT', '/api/memory/file', {
      projectId,
      path: 'notes/project.md',
      content: '# Edited Memory\n',
    })
    expect(writeRes.status).toBe(200)

    const filePath = path.join(tmpDir, 'projects', projectId, 'memory', 'notes', 'project.md')
    expect(await fs.readFile(filePath, 'utf-8')).toBe('# Edited Memory\n')

    const readRes = await request('GET', `/api/memory/file?projectId=${encodeURIComponent(projectId)}&path=notes%2Fproject.md`)
    expect(readRes.status).toBe(200)
    const body = await readRes.json() as { file: { path: string; content: string } }
    expect(body.file).toMatchObject({
      path: 'notes/project.md',
      content: '# Edited Memory\n',
    })
  })

  it('returns a typed 404 for missing files and directories without creating them', async () => {
    const memoryDir = path.join(tmpDir, 'projects', 'demo', 'memory')
    await fs.mkdir(memoryDir, { recursive: true })
    await fs.writeFile(path.join(memoryDir, 'plain'), 'file')
    for (const filename of ['missing.md', 'absent/note.md', 'plain/note.md']) {
      const response = await request('GET', `/api/memory/file?projectId=demo&path=${filename}`)
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ error: 'NOT_FOUND' })
    }
    expect(await fs.readdir(memoryDir)).toEqual(['plain'])
    const missing = await request('GET', '/api/memory/files?projectId=missing')
    expect(await missing.json()).toEqual({ files: [] })
  })

  it('lists and edits internal directory and file aliases without replacing links or following cycles', async () => {
    const project = path.join(tmpDir, 'projects', 'demo')
    const memory = path.join(project, 'saved-memory')
    const notes = path.join(memory, 'notes')
    await fs.mkdir(notes, { recursive: true })
    await fs.symlink(memory, path.join(project, 'memory'), 'dir')
    await fs.writeFile(path.join(notes, 'topic.md'), 'original')
    await fs.symlink(notes, path.join(memory, 'linked'), 'dir')
    await fs.symlink(memory, path.join(notes, 'parent'), 'dir')
    await fs.symlink(path.join(notes, 'topic.md'), path.join(memory, 'alias.md'), 'file')
    await fs.symlink(path.join(tmpDir, 'missing.md'), path.join(memory, 'broken.md'), 'file')

    const projects = await request('GET', '/api/memory/projects')
    expect(await projects.json()).toMatchObject({
      projects: [{ id: 'demo', memoryDir: path.join(project, 'memory'), fileCount: 3 }],
    })
    const listed = await request('GET', '/api/memory/files?projectId=demo')
    const { files } = await listed.json() as { files: Array<{ path: string }> }
    expect(files.map(file => file.path)).toEqual(['alias.md', 'linked/topic.md', 'notes/topic.md'])
    const read = await request('GET', '/api/memory/file?projectId=demo&path=linked/topic.md')
    expect(await read.json()).toMatchObject({ file: { path: 'linked/topic.md', content: 'original' } })
    const saved = await request('PUT', '/api/memory/file', {
      projectId: 'demo', path: 'alias.md', content: 'new',
    })
    expect(saved.status).toBe(200)
    expect((await fs.lstat(path.join(memory, 'alias.md'))).isSymbolicLink()).toBe(true)
    expect(await fs.readFile(path.join(notes, 'topic.md'), 'utf8')).toBe('new')
    const created = await request('PUT', '/api/memory/file', {
      projectId: 'demo', path: 'linked/nested/new.md', content: 'created',
    })
    expect(created.status).toBe(200)
    expect(await fs.readFile(path.join(notes, 'nested', 'new.md'), 'utf8')).toBe('created')
  })

  it('skips escaped projects and rejects unsafe links before creating any directories', async () => {
    const projects = path.join(tmpDir, 'projects')
    const memory = path.join(projects, 'demo', 'memory')
    const outside = path.join(tmpDir, 'other')
    await fs.mkdir(memory, { recursive: true })
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, 'private.md'), 'unchanged')
    await fs.mkdir(path.join(projects, 'unsafe'))
    await fs.symlink(outside, path.join(projects, 'unsafe', 'memory'), 'dir')
    await fs.symlink(outside, path.join(memory, 'outside'), 'dir')
    await fs.symlink(path.join(outside, 'private.md'), path.join(memory, 'private.md'), 'file')
    await fs.symlink(path.join(outside, 'absent.md'), path.join(memory, 'dangling.md'), 'file')
    await fs.symlink(path.join(memory, 'loop'), path.join(memory, 'loop'), 'dir')

    const listed = await request('GET', '/api/memory/projects')
    const body = await listed.json() as { projects: Array<{ id: string }> }
    expect(body.projects.map(project => project.id)).toEqual(['demo'])
    expect(await (await request('GET', '/api/memory/files?projectId=demo')).json()).toEqual({ files: [] })
    expect((await request('GET', '/api/memory/files?projectId=unsafe')).status).toBe(400)
    expect((await request('GET', '/api/memory/file?projectId=demo&path=outside/private.md')).status).toBe(400)
    expect((await request('GET', '/api/memory/file?projectId=demo&path=dangling.md')).status).toBe(404)
    for (const filename of ['outside/new/note.md', 'private.md', 'dangling.md', 'loop/note.md']) {
      const response = await request('PUT', '/api/memory/file', {
        projectId: 'demo', path: filename, content: 'must not escape',
      })
      expect(response.status).toBe(400)
    }
    expect(await fs.readdir(outside)).toEqual(['private.md'])
    expect(await fs.readFile(path.join(outside, 'private.md'), 'utf8')).toBe('unchanged')
    expect((await fs.lstat(path.join(memory, 'dangling.md'))).isSymbolicLink()).toBe(true)
  })

  it('detects same-size external edits with restored timestamps and advances the saved revision', async () => {
    const memory = path.join(tmpDir, 'projects', 'demo', 'memory')
    const filename = path.join(memory, 'MEMORY.md')
    await fs.mkdir(memory, { recursive: true })
    await fs.writeFile(filename, 'before')
    const time = new Date('2026-06-01T12:00:00Z')
    await fs.utimes(filename, time, time)
    const read = async () => {
      const response = await request('GET', '/api/memory/file?projectId=demo&path=MEMORY.md')
      const { file } = await response.json() as { file: { updatedAt: string; bytes: number; revision: string } }
      return { expectedUpdatedAt: file.updatedAt, expectedBytes: file.bytes, expectedRevision: file.revision }
    }
    const original = await read()
    await fs.writeFile(filename, 'edited')
    await fs.utimes(filename, time, time)
    const input = { projectId: 'demo', path: 'MEMORY.md', content: 'mine' }
    const stale = await request('PUT', '/api/memory/file', { ...input, ...original })
    expect(stale.status).toBe(409)
    expect(await fs.readFile(filename, 'utf8')).toBe('edited')
    const current = await read()
    expect(current.expectedRevision).not.toBe(original.expectedRevision)
    const result = await request('PUT', '/api/memory/file', { ...input, ...current })
    expect(result.status).toBe(200)
    const saved = await read()
    expect(saved.expectedRevision).not.toBe(current.expectedRevision)
    expect(await result.json()).toMatchObject({ file: { revision: saved.expectedRevision } })
    await fs.rm(memory, { recursive: true })
    expect((await request('PUT', '/api/memory/file', { ...input, ...saved })).status).toBe(409)
    await expect(fs.stat(memory)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('serializes aliases by destination and does not overwrite a concurrent creation', async () => {
    const memory = path.join(tmpDir, 'projects', 'demo', 'memory')
    await fs.mkdir(memory, { recursive: true })
    await fs.symlink(path.join(memory, 'notes'), path.join(memory, 'alias'), 'dir')
    await fs.mkdir(path.join(memory, 'notes'))
    const responses = await Promise.all(['alias', 'notes'].map(dir =>
      request('PUT', '/api/memory/file', {
        projectId: 'demo', path: `${dir}/topic.md`, content: dir, createOnly: true,
      }),
    ))
    expect(responses.map(response => response.status).sort()).toEqual([200, 409])
    expect(await fs.readFile(path.join(memory, 'notes', 'topic.md'), 'utf8'))
      .toBe(responses[0]?.status === 200 ? 'alias' : 'notes')
    expect(await fs.readdir(path.join(memory, 'notes'))).toEqual(['topic.md'])
  })

  it('rejects malformed request bodies and absolute memory paths as bad requests', async () => {
    const projectId = sanitizePath(path.join(tmpDir, 'workspace', 'app'))

    for (const body of [null, [], 'memory']) {
      const response = await request('PUT', '/api/memory/file', body)
      expect(response.status).toBe(400)
    }

    for (const memoryPath of ['/absolute.md', 'C:\\Users\\fixture\\absolute.md']) {
      const response = await request('PUT', '/api/memory/file', {
        projectId,
        path: memoryPath,
        content: '# Must not be written',
      })
      expect(response.status).toBe(400)
    }
  })

  it('rejects stale and concurrent saves instead of silently overwriting newer content', async () => {
    const projectId = sanitizePath(path.join(tmpDir, 'workspace', 'app'))
    const memoryDir = path.join(tmpDir, 'projects', projectId, 'memory')
    const filePath = path.join(memoryDir, 'MEMORY.md')
    await fs.mkdir(memoryDir, { recursive: true })
    await fs.writeFile(filePath, '# Original\n')
    const original = await fs.stat(filePath)
    const expected = {
      expectedUpdatedAt: original.mtime.toISOString(),
      expectedBytes: original.size,
    }

    const [first, second] = await Promise.all([
      request('PUT', '/api/memory/file', {
        projectId,
        path: 'MEMORY.md',
        content: '# First writer\n',
        ...expected,
      }),
      request('PUT', '/api/memory/file', {
        projectId,
        path: 'MEMORY.md',
        content: '# Second writer\n',
        ...expected,
      }),
    ])

    expect([first.status, second.status].sort()).toEqual([200, 409])
    const savedContent = await fs.readFile(filePath, 'utf-8')
    expect(['# First writer\n', '# Second writer\n']).toContain(savedContent)

    const stale = await request('PUT', '/api/memory/file', {
      projectId,
      path: 'MEMORY.md',
      content: '# Stale overwrite\n',
      ...expected,
    })
    expect(stale.status).toBe(409)
    expect(await fs.readFile(filePath, 'utf-8')).toBe(savedContent)
  })

  it('keeps the old file intact when an atomic replacement cannot be created', async () => {
    if (process.platform === 'win32') return

    const projectId = sanitizePath(path.join(tmpDir, 'workspace', 'app'))
    const memoryDir = path.join(tmpDir, 'projects', projectId, 'memory')
    const filePath = path.join(memoryDir, 'MEMORY.md')
    await fs.mkdir(memoryDir, { recursive: true })
    await fs.writeFile(filePath, '# Original\n')
    await fs.chmod(filePath, 0o600)
    await fs.chmod(memoryDir, 0o500)
    const consoleError = spyOn(console, 'error').mockImplementation(() => undefined)

    try {
      const response = await request('PUT', '/api/memory/file', {
        projectId,
        path: 'MEMORY.md',
        content: '# Replacement\n',
      })
      expect(response.status).toBe(500)
      expect(await fs.readFile(filePath, 'utf-8')).toBe('# Original\n')
    } finally {
      consoleError.mockRestore()
      await fs.chmod(memoryDir, 0o700)
    }
  })

  it('enforces the editable file size boundary for writes and reads', async () => {
    const projectId = sanitizePath(path.join(tmpDir, 'workspace', 'app'))
    const memoryDir = path.join(tmpDir, 'projects', projectId, 'memory')
    await fs.mkdir(memoryDir, { recursive: true })

    const exact = 'a'.repeat(512 * 1024)
    const exactResponse = await request('PUT', '/api/memory/file', {
      projectId,
      path: 'exact.md',
      content: exact,
    })
    expect(exactResponse.status).toBe(200)

    const oversizedResponse = await request('PUT', '/api/memory/file', {
      projectId,
      path: 'oversized.md',
      content: `${exact}a`,
    })
    expect(oversizedResponse.status).toBe(400)

    await fs.writeFile(path.join(memoryDir, 'external.md'), `${exact}a`)
    const readResponse = await request(
      'GET',
      `/api/memory/file?projectId=${encodeURIComponent(projectId)}&path=external.md`,
    )
    expect(readResponse.status).toBe(400)
  })

  it('rejects traversal and symlink escapes', async () => {
    const projectId = sanitizePath(path.join(tmpDir, 'workspace', 'app'))
    const memoryDir = path.join(tmpDir, 'projects', projectId, 'memory')
    const outsideDir = path.join(tmpDir, 'outside')
    await fs.mkdir(memoryDir, { recursive: true })
    await fs.mkdir(outsideDir, { recursive: true })
    await fs.symlink(outsideDir, path.join(memoryDir, 'linked'), 'dir')

    const traversalRes = await request('PUT', '/api/memory/file', {
      projectId,
      path: '../outside.md',
      content: 'escape',
    })
    expect(traversalRes.status).toBe(400)

    const symlinkRes = await request('PUT', '/api/memory/file', {
      projectId,
      path: 'linked/outside.md',
      content: 'escape',
    })
    expect(symlinkRes.status).toBe(400)
    await expect(fs.readFile(path.join(outsideDir, 'outside.md'), 'utf-8')).rejects.toThrow()
  })
})

function request(method: string, pathname: string, body?: unknown): Promise<Response> {
  const url = new URL(pathname, 'http://localhost:3456')
  const init: RequestInit = { method }
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' }
    init.body = JSON.stringify(body)
  }
  return handleMemoryApi(
    new Request(url.toString(), init),
    url,
    url.pathname.split('/').filter(Boolean),
  )
}
