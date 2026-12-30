import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LITE_READ_BUF_SIZE, sanitizePath } from '../../utils/sessionStoragePortable.js'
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

test.each(['nested fields', 'worker first', 'truncated main'])('SDK reads the newest main copy across projects with %s', async scenario => {
  const previous = process.env.CLAUDE_CONFIG_DIR
  const root = await mkdtemp(join(tmpdir(), 'sdk-main-copy-'))
  try {
    process.env.CLAUDE_CONFIG_DIR = root
    const id = crypto.randomUUID()
    const worker = {
      type: 'user', isSidechain: true, cwd: '/worker', teamName: 'worker',
      timestamp: '2023-01-01T00:00:00Z',
      message: { role: 'user', content: 'Worker prompt' },
    }
    const text = scenario === 'truncated main' ? 'q'.repeat(LITE_READ_BUF_SIZE) : 'Newest prompt'
    const main = {
      type: 'user', isSidechain: false,
      metadata: { isSidechain: true, teamName: 'nested', cwd: '/nested', timestamp: '2024-01-01T00:00:00Z' },
      cwd: '/main', timestamp: '2025-01-01T00:00:00Z',
      message: { role: 'user', content: text },
    }
    async function writeCopy(project: string, rows: object[], time: number) {
      const dir = join(root, 'projects', project)
      await mkdir(dir, { recursive: true })
      const file = join(dir, id + '.jsonl')
      await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n'))
      await utimes(file, time, time)
    }
    await writeCopy('old', [{ type: 'user', message: { content: 'Old prompt' } }], 100)
    await writeCopy('current', scenario === 'nested fields' ? [main] : [worker, main], 200)
    const listed = await listSessions()
    const limited = await listSessions({ limit: 1 })
    const lookup = await getSessionInfo(id)
    const preview = text.slice(0, 200)
    expect([listed[0]?.summary, limited[0]?.summary, lookup?.summary]).toEqual([preview, preview, preview])
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      sessionId: id, cwd: '/main', firstPrompt: preview,
      createdAt: Date.parse('2025-01-01T00:00:00Z'),
    })
    expect(limited).toStrictEqual(listed)
    expect(lookup).toStrictEqual(listed[0])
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
    const prompt = [
      { ...input, metadata: { timestamp: '2024-01-01T00:00:00Z' } },
      { type: 'assistant', timestamp: '2026-01-01T00:00:00Z', message: { content: 'Later' } },
    ].map(row => JSON.stringify(row)).join('\n')
    const titled = [
      { type: 'session-meta', isMeta: true, metadata: { timestamp: '2024-01-01T00:00:00Z' } },
      { ...input, timestamp: '2025-01-01T00:00:00Z', metadata: { isSidechain: true, cwd: '/nested' } },
      { ...input, isSidechain: true, teamName: 'worker', cwd: '/worker' },
      { type: 'custom-title', customTitle: 'Reviewed' },
    ].map(row => JSON.stringify(row)).join('\n')
    await writeFile(path(first), prompt)
    await utimes(path(first), 1_700_000_000, 1_700_000_000)
    await writeFile(path(second), titled)
    await writeFile(path(sidechain), JSON.stringify({ ...input, isSidechain: true }))
    await writeFile(path(empty), '')
    const hidden = crypto.randomUUID()
    const largeWorker = crypto.randomUUID()
    const titledWorker = crypto.randomUUID()
    await writeFile(path(hidden), JSON.stringify({
      type: 'user', message: { content: '<system-reminder>internal</system-reminder>' },
    }))
    await writeFile(path(largeWorker), JSON.stringify({
      type: 'user', isSidechain: true, message: { content: 'x'.repeat(LITE_READ_BUF_SIZE) },
    }))
    await writeFile(path(titledWorker), [
      { type: 'session-meta', isMeta: true },
      { ...input, isSidechain: true },
      { type: 'custom-title', customTitle: 'Worker title' },
    ].map(row => JSON.stringify(row)).join('\n'))

    const options = { dir: project, includeWorktrees: false }
    const sessions = await listSessions(options)
    expect(sessions.map(row => row.sessionId)).toEqual([second, first])
    expect(sessions[0]).toMatchObject({ summary: 'Reviewed', firstPrompt: 'Review notes', cwd: project })
    expect(sessions[0]?.createdAt).toBe(Date.parse('2025-01-01T00:00:00Z'))
    expect(sessions[1]?.createdAt).toBeUndefined()
    expect(await listSessions({ ...options, offset: 1, limit: 1 })).toEqual([sessions[1]!])
    expect(await getSessionInfo(second, options)).toEqual(sessions[0]!)
    expect(await getSessionInfo(first)).toMatchObject({ sessionId: first, summary: 'Review notes' })
    expect(await getSessionInfo(second, { dir: join(root, 'unrelated') })).toBeUndefined()
    for (const id of [sidechain, empty, crypto.randomUUID(), 'invalid', hidden, largeWorker, titledWorker]) {
      expect(await getSessionInfo(id)).toBeUndefined()
    }
    expect(await readFile(path(second), 'utf8')).toBe(titled)
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    await rm(root, { recursive: true, force: true })
  }
})
