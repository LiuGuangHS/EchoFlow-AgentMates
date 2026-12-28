import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sanitizePath } from '../../utils/sessionStoragePortable.js'
import { getSessionInfo, listSessions } from '../agentSdkTypes.js'

test('lookup selects the same newest valid copy as both session listing paths', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  const root = await mkdtemp(join(tmpdir(), 'sdk-copies-'))
  try {
    process.env.CLAUDE_CONFIG_DIR = root
    const projects = join(root, 'projects')
    for (const name of ['first', 'second']) await mkdir(join(projects, name), { recursive: true })
    const dirs = await readdir(projects)
    const duplicate = crypto.randomUUID()
    const shadowed = crypto.randomUUID()
    async function seed(index: number, id: string, text: string, time: number, isSidechain = false) {
      const path = join(projects, dirs[index]!, id + '.jsonl')
      const entry = { type: 'user', isSidechain, message: { role: 'user', content: text } }
      await writeFile(path, JSON.stringify(entry))
      await utimes(path, time, time)
    }
    await seed(0, duplicate, 'Older', 100)
    await seed(1, duplicate, 'Newer', 200)
    await seed(0, shadowed, 'Sidechain', 400, true)
    await seed(1, shadowed, 'Main', 300)
    const listed = await listSessions()
    expect(listed.map(row => row.summary)).toEqual(['Main', 'Newer'])
    expect(await listSessions({ limit: 2 })).toStrictEqual(listed)
    expect(await Promise.all(listed.map(row => getSessionInfo(row.sessionId)))).toStrictEqual(listed)
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    await rm(root, { recursive: true, force: true })
  }
})

test('the SDK lists and looks up the same read-only session metadata', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  const root = await mkdtemp(join(tmpdir(), 'sdk-history-'))
  try {
    process.env.CLAUDE_CONFIG_DIR = root
    const project = join(await realpath(root), '项目')
    const archive = join(root, 'projects', sanitizePath(project))
    await mkdir(project)
    await mkdir(archive, { recursive: true })
    const first = crypto.randomUUID()
    const second = crypto.randomUUID()
    const sidechain = crypto.randomUUID()
    const empty = crypto.randomUUID()
    const path = (id: string) => join(archive, id + '.jsonl')
    const input = { type: 'user', message: { role: 'user', content: 'Review notes' } }
    const prompt = JSON.stringify(input)
    const titled = prompt + '\n' + JSON.stringify({ type: 'custom-title', customTitle: 'Reviewed' })
    await writeFile(path(first), prompt)
    await utimes(path(first), 1_700_000_000, 1_700_000_000)
    await writeFile(path(second), titled)
    await writeFile(path(sidechain), JSON.stringify({ ...input, isSidechain: true }))
    await writeFile(path(empty), '')

    const options = { dir: project, includeWorktrees: false }
    const sessions = await listSessions(options)
    expect(sessions.map(row => row.sessionId)).toEqual([second, first])
    expect(sessions[0]).toMatchObject({ summary: 'Reviewed', firstPrompt: 'Review notes', cwd: project })
    expect(await listSessions({ ...options, offset: 1, limit: 1 })).toEqual([sessions[1]!])
    expect(await getSessionInfo(second, options)).toEqual(sessions[0]!)
    expect(await getSessionInfo(first)).toMatchObject({ sessionId: first, summary: 'Review notes' })
    expect(await getSessionInfo(second, { dir: join(root, 'unrelated') })).toBeUndefined()
    for (const id of [sidechain, empty, crypto.randomUUID(), 'invalid']) {
      expect(await getSessionInfo(id)).toBeUndefined()
    }
    expect(await readFile(path(second), 'utf8')).toBe(titled)
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    await rm(root, { recursive: true, force: true })
  }
})
