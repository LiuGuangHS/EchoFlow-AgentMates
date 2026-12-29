import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import * as filesystemAccessRoots from './filesystemAccessRoots.js'

const originalEnvironment = { ...process.env }
let sandbox: string
let configDir: string
let listSessionTurnCheckpoints: typeof import('./sessionRewindService.js').listSessionTurnCheckpoints
let canonicalize: ReturnType<typeof spyOn<typeof filesystemAccessRoots, 'canonicalizeFilesystemAccessPath'>>
let readBackup: ReturnType<typeof spyOn<typeof import('../../utils/fileHistory.js'), 'readBackupFileSafely'>>
let publish: ReturnType<typeof spyOn<typeof import('node:fs/promises'), 'link'>>
let removeFile: ReturnType<typeof spyOn<typeof import('node:fs/promises'), 'unlink'>>
let inspectFile: ReturnType<typeof spyOn<typeof import('node:fs/promises'), 'lstat'>>

beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'checkpoint-scan-'))
  const environment = createSandboxedTestEnvironment(sandbox, {
    DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, environment)
  configDir = environment.CLAUDE_CONFIG_DIR!
  // Spy before the service links its import; a later spy is not seen there.
  canonicalize = spyOn(filesystemAccessRoots, 'canonicalizeFilesystemAccessPath')
  readBackup = spyOn(await import('../../utils/fileHistory.js'), 'readBackupFileSafely')
  publish = spyOn(await import('node:fs/promises'), 'link')
  removeFile = spyOn(await import('node:fs/promises'), 'unlink')
  inspectFile = spyOn(await import('node:fs/promises'), 'lstat')
  listSessionTurnCheckpoints = (await import('./sessionRewindService.js')).listSessionTurnCheckpoints
})

afterAll(async () => {
  canonicalize.mockRestore()
  readBackup.mockRestore()
  publish.mockRestore()
  removeFile.mockRestore()
  inspectFile.mockRestore()
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnvironment)
  await rm(sandbox, { recursive: true, force: true })
})

type Backup = { backupFileName: string | null; version: number; backupTime: string }

/**
 * Like the CLI, every snapshot carries all files tracked so far, while each turn
 * changes only `editedFileOfTurn(turn)`, through a recorded Edit call when
 * `recordEdits` is set.
 */
async function createSession(options: {
  turns: number
  files: number
  editedFileOfTurn: (turn: number) => number | null
  recordEdits?: boolean
  createdFile?: number
}) {
  const sessionId = crypto.randomUUID()
  const workDir = join(sandbox, `work-${sessionId}`)
  const historyDir = join(configDir, 'file-history', sessionId)
  await mkdir(join(workDir, 'src'), { recursive: true })
  await mkdir(historyDir, { recursive: true })
  const contents = Array.from({ length: options.files }, (_, file) => `export const value${file} = 0\n`)
  const backups: Record<string, Backup> = {}
  const versions = new Array<number>(options.files).fill(1)
  for (let file = 0; file < options.files; file++) {
    const backupFileName = options.createdFile === file ? null : `f${file}@v1`
    if (backupFileName) await writeFile(join(historyDir, backupFileName), contents[file]!)
    backups[`src/f${file}.ts`] = { backupFileName, version: 1, backupTime: '2026-10-14T00:00:00.000Z' }
  }

  const rows: unknown[] = [{ type: 'session-meta', isMeta: true, workDir, timestamp: '2026-10-14T00:00:00.000Z' }]
  for (let turn = 0; turn < options.turns; turn++) {
    const userId = crypto.randomUUID()
    rows.push({
      type: 'file-history-snapshot',
      messageId: crypto.randomUUID(),
      snapshot: { messageId: userId, trackedFileBackups: { ...backups }, timestamp: '2026-10-14T00:00:00.000Z' },
      isSnapshotUpdate: false,
    })
    rows.push({
      parentUuid: null, isSidechain: false, type: 'user', uuid: userId, cwd: workDir, sessionId,
      userType: 'external', timestamp: '2026-10-14T00:01:00.000Z',
      message: { role: 'user', content: `turn ${turn}` },
    })
    const edited = options.editedFileOfTurn(turn)
    const addedLine = `export const turn${turn} = ${turn}`
    if (edited !== null && options.recordEdits) {
      const lastLine = contents[edited]!.trimEnd().split('\n').at(-1)!
      const toolUseId = `toolu_edit_${turn}`
      rows.push({
        parentUuid: userId, isSidechain: false, type: 'assistant', uuid: crypto.randomUUID(), cwd: workDir,
        timestamp: '2026-10-14T00:01:30.000Z',
        message: { id: `msg_edit_${turn}`, type: 'message', role: 'assistant', content: [{
          type: 'tool_use', id: toolUseId, name: 'Edit',
          input: { file_path: join(workDir, 'src', `f${edited}.ts`), old_string: lastLine, new_string: `${lastLine}\n${addedLine}` },
        }] },
      })
      rows.push({
        parentUuid: null, isSidechain: false, type: 'user', uuid: crypto.randomUUID(), cwd: workDir,
        timestamp: '2026-10-14T00:01:40.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'The file has been updated.' }] },
      })
    }
    rows.push({
      parentUuid: userId, isSidechain: false, type: 'assistant', uuid: crypto.randomUUID(), cwd: workDir,
      timestamp: '2026-10-14T00:02:00.000Z',
      message: { id: `msg_${turn}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: `done ${turn}` }] },
    })

    if (edited === null) continue
    contents[edited] += `${addedLine}\n`
    versions[edited]! += 1
    const backupFileName = `f${edited}@v${versions[edited]}`
    await writeFile(join(historyDir, backupFileName), contents[edited]!)
    backups[`src/f${edited}.ts`] = { backupFileName, version: versions[edited]!, backupTime: '2026-10-14T00:00:00.000Z' }
  }
  for (let file = 0; file < options.files; file++) {
    await writeFile(join(workDir, 'src', `f${file}.ts`), contents[file]!)
  }

  const projectDir = join(configDir, 'projects', `-checkpoint-scan-${sessionId.slice(0, 8)}`)
  await mkdir(projectDir, { recursive: true })
  const transcriptPath = join(projectDir, `${sessionId}.jsonl`)
  await writeFile(transcriptPath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  return { sessionId, workDir, historyDir, transcriptPath }
}

test('a root API error finishes a legacy turn, but a child error and stop marker cannot finish the next prompt', async () => {
  const { sessionId, workDir, transcriptPath } = await createSession({ turns: 0, files: 0, editedFileOfTurn: () => null })
  const failed = crypto.randomUUID()
  const error = { type: 'assistant', isApiErrorMessage: true, message: { role: 'assistant', content: 'API Error: 500' } }
  const rows = [
    { type: 'user', uuid: failed, message: { role: 'user', content: 'First prompt' } },
    { ...error, parentUuid: failed },
    { type: 'user', message: { role: 'user', content: 'Next prompt' } },
    { ...error, parent_tool_use_id: 'earlier-agent' },
    { type: 'user', message: { role: 'user', content: '[Request interrupted by user]' } },
  ]
  await appendFile(transcriptPath, rows.map(row => JSON.stringify({ sessionId, cwd: workDir, uuid: crypto.randomUUID(), ...row })).join('\n') + '\n')

  const checkpoints = await listSessionTurnCheckpoints(sessionId)
  expect(checkpoints.map(checkpoint => checkpoint.target)).toEqual([
    { targetUserMessageId: failed, userMessageIndex: 0, userMessageCount: 2 },
  ])
})

test('legacy rewind distinguishes a missing backup from a deleted file and restores exact binary bytes', async () => {
  const { executeSessionRewind, getSessionTurnCheckpointDiff } = await import('./sessionRewindService.js')
  const { sessionId, workDir, historyDir, transcriptPath } = await createSession({ turns: 1, files: 2, editedFileOfTurn: () => null })
  const target = { userMessageIndex: 0 }
  const binary = join(workDir, 'src/f0.ts')
  const deleted = join(workDir, 'src/f1.ts')
  const backup = join(historyDir, 'f0@v1')
  const transcript = await readFile(transcriptPath)
  const before = Buffer.from([0xff])
  const after = Buffer.from([0xfe])
  expect(before.toString('utf8')).toBe(after.toString('utf8'))
  await writeFile(binary, after)
  await rm(deleted)
  await rm(backup)

  expect((await listSessionTurnCheckpoints(sessionId))[0]?.restoreAvailable).toBe(false)
  await expect(executeSessionRewind(sessionId, target, 'code')).rejects.toThrow('without a complete restorable checkpoint')
  expect(await readFile(binary)).toEqual(after)
  await expect(readFile(deleted)).rejects.toMatchObject({ code: 'ENOENT' })

  await writeFile(backup, before)
  expect((await listSessionTurnCheckpoints(sessionId))[0]).toMatchObject({
    restoreAvailable: true,
    code: { filesChanged: [binary, deleted], insertions: 0, deletions: 1 },
  })
  const diff = await getSessionTurnCheckpointDiff(sessionId, target, 'src/f0.ts')
  expect(diff).toMatchObject({ state: 'missing', error: 'This file cannot be compared as UTF-8 text.' })
  expect(diff.diff).toBeUndefined()
  await executeSessionRewind(sessionId, target, 'code')
  expect(await readFile(binary)).toEqual(before)
  expect(await readFile(deleted)).toEqual(await readFile(join(historyDir, 'f1@v1')))
  expect(await readFile(transcriptPath)).toEqual(transcript)
})

test('a failed transcript trim only rolls back files still owned by this rewind', async () => {
  const { executeSessionRewind, previewSessionRewind } = await import('./sessionRewindService.js')
  const { sessionService } = await import('./sessionService.js')
  const { sessionId, workDir, historyDir, transcriptPath } = await createSession({ turns: 1, files: 3, editedFileOfTurn: () => null })
  const transcript = await readFile(transcriptPath)
  const first = join(workDir, 'src/f0.ts')
  const second = join(workDir, 'src/f1.ts')
  const third = join(workDir, 'src/f2.ts')
  await writeFile(first, 'first after')
  await writeFile(second, 'second after')
  await rm(third)
  const preview = await previewSessionRewind(sessionId, { userMessageIndex: 0 })
  const trim = spyOn(sessionService, 'trimSessionMessagesFrom').mockImplementationOnce(async () => {
    expect(await readFile(first)).toEqual(await readFile(join(historyDir, 'f0@v1')))
    expect(await readFile(second)).toEqual(await readFile(join(historyDir, 'f1@v1')))
    expect(await readFile(third)).toEqual(await readFile(join(historyDir, 'f2@v1')))
    await writeFile(first, 'outside edit')
    await writeFile(third, 'outside creation')
    throw new Error('simulated trim failure')
  })
  try {
    await expect(executeSessionRewind(sessionId, {
      userMessageIndex: 0, previewToken: preview.previewToken,
    })).rejects.toThrow()
    expect(trim).toHaveBeenCalledTimes(1)
    expect(await readFile(first, 'utf8')).toBe('outside edit')
    expect(await readFile(second, 'utf8')).toBe('second after')
    expect(await readFile(third, 'utf8')).toBe('outside creation')
    expect(await readFile(transcriptPath)).toEqual(transcript)
  } finally {
    trim.mockRestore()
  }
})

test('a file changed during runtime drain invalidates the confirmation before the first write', async () => {
  const { executeSessionRewind, previewSessionRewind } = await import('./sessionRewindService.js')
  const { conversationService } = await import('./conversationService.js')
  const { sessionId, workDir, transcriptPath } = await createSession({ turns: 2, files: 2, editedFileOfTurn: turn => turn })
  const transcript = await readFile(transcriptPath)
  const first = join(workDir, 'src/f0.ts')
  const second = join(workDir, 'src/f1.ts')
  const before = await readFile(first)
  const preview = await previewSessionRewind(sessionId, { userMessageIndex: 0 })
  const stop = spyOn(conversationService, 'stopSessionAndWait').mockImplementationOnce(async () => {
    await writeFile(second, 'late edit')
  })
  try {
    await expect(executeSessionRewind(sessionId, {
      userMessageIndex: 0, previewToken: preview.previewToken,
    })).rejects.toMatchObject({ statusCode: 409 })
    expect(await readFile(first)).toEqual(before)
    expect(await readFile(second, 'utf8')).toBe('late edit')
    expect(await readFile(transcriptPath)).toEqual(transcript)
  } finally {
    stop.mockRestore()
  }
})

test('a late edit of the next file stops an in-flight rewind and rolls back the first file', async () => {
  const { executeSessionRewind, previewSessionRewind } = await import('./sessionRewindService.js')
  const { sessionId, workDir, transcriptPath } = await createSession({ turns: 1, files: 2, editedFileOfTurn: () => null })
  const transcript = await readFile(transcriptPath)
  const first = join(workDir, 'src/f0.ts')
  const second = join(workDir, 'src/f1.ts')
  await writeFile(first, 'first after')
  await writeFile(second, 'second after')
  const preview = await previewSessionRewind(sessionId, { userMessageIndex: 0 })
  const original = readBackup.getMockImplementation()!
  let injected = false
  readBackup.mockImplementation(async (name, id) => {
    if (!injected && name === 'f1@v1' && await readFile(first, 'utf8') === 'export const value0 = 0\n') {
      injected = true
      await writeFile(second, 'outside edit')
    }
    return original(name, id)
  })
  try {
    await expect(executeSessionRewind(sessionId, {
      userMessageIndex: 0, previewToken: preview.previewToken,
    })).rejects.toMatchObject({ statusCode: 409 })
    expect(injected).toBe(true)
    expect(await readFile(first, 'utf8')).toBe('first after')
    expect(await readFile(second, 'utf8')).toBe('outside edit')
    expect(await readFile(transcriptPath)).toEqual(transcript)
    expect((await readdir(join(workDir, 'src'))).sort()).toEqual(['f0.ts', 'f1.ts'])
  } finally {
    readBackup.mockImplementation(original)
  }
})

test('a filesystem without hard links never strands the original under a temporary name', async () => {
  const { executeSessionRewind } = await import('./sessionRewindService.js')
  const { sessionId, workDir, transcriptPath } = await createSession({
    turns: 1, files: 2, createdFile: 0, editedFileOfTurn: () => 1,
  })
  const created = join(workDir, 'src/f0.ts')
  const transcript = await readFile(transcriptPath)
  const file = join(workDir, 'src/f1.ts')
  const contents = await readFile(file)
  const original = publish.getMockImplementation()!
  publish.mockImplementation(async () => {
    throw Object.assign(new Error('hard links unavailable'), { code: 'ENOTSUP' })
  })
  try {
    await expect(executeSessionRewind(sessionId, { userMessageIndex: 0 })).rejects.toThrow()
    expect(await readFile(file)).toEqual(contents)
    expect(await readFile(created, 'utf8')).toBe('export const value0 = 0\n')
    expect(await readFile(transcriptPath)).toEqual(transcript)
    expect((await readdir(join(workDir, 'src'))).sort()).toEqual(['f0.ts', 'f1.ts'])
  } finally {
    publish.mockImplementation(original)
  }
})

test.each(['parent', 'workspace'] as const)('a missing file cannot be restored into a replaced %s', async level => {
  const { executeSessionRewind, previewSessionRewind } = await import('./sessionRewindService.js')
  const { sessionId, workDir, transcriptPath } = await createSession({ turns: 1, files: 1, editedFileOfTurn: () => null })
  const parent = join(workDir, 'src')
  const transcript = await readFile(transcriptPath)
  await rm(join(parent, 'f0.ts'))
  const preview = await previewSessionRewind(sessionId, { userMessageIndex: 0 })
  expect(preview.restoreAvailable).toBe(true)
  const replaced = level === 'parent' ? parent : workDir
  await rename(replaced, replaced + '.saved')
  await mkdir(replaced)
  // Even retaining the very same src directory does not preserve its workspace.
  if (level === 'workspace') await rename(join(replaced + '.saved', 'src'), parent)
  await writeFile(join(parent, 'other.txt'), 'new checkout')
  await expect(executeSessionRewind(sessionId, {
    userMessageIndex: 0, previewToken: preview.previewToken,
  })).rejects.toMatchObject({ statusCode: 409 })
  expect(await readdir(parent)).toEqual(['other.txt'])
  expect(await readFile(transcriptPath)).toEqual(transcript)
})

test('a rewind can recreate a missing directory shared by multiple deleted files', async () => {
  const { executeSessionRewind, previewSessionRewind } = await import('./sessionRewindService.js')
  const { sessionId, workDir, historyDir } = await createSession({ turns: 1, files: 2, editedFileOfTurn: () => null })
  await rm(join(workDir, 'src'), { recursive: true })
  const preview = await previewSessionRewind(sessionId, { userMessageIndex: 0 })
  await executeSessionRewind(sessionId, { userMessageIndex: 0, previewToken: preview.previewToken }, 'code')
  for (const name of ['f0', 'f1']) {
    expect(await readFile(join(workDir, 'src', name + '.ts'))).toEqual(await readFile(join(historyDir, name + '@v1')))
  }
})

test('a displaced original stays recoverable when its directory moves during transcript trim', async () => {
  const { executeSessionRewind, previewSessionRewind } = await import('./sessionRewindService.js')
  const { sessionService } = await import('./sessionService.js')
  const { sessionId, workDir, transcriptPath } = await createSession({
    turns: 1, files: 1, createdFile: 0, editedFileOfTurn: () => null,
  })
  const transcript = await readFile(transcriptPath)
  const parent = join(workDir, 'src')
  const original = await readFile(join(parent, 'f0.ts'))
  const preview = await previewSessionRewind(sessionId, { userMessageIndex: 0 })
  const trim = spyOn(sessionService, 'trimSessionMessagesFrom').mockImplementationOnce(async () => {
    await rename(parent, parent + '.saved')
    await mkdir(parent)
    await writeFile(join(parent, 'other.txt'), 'new checkout')
    throw new Error('simulated trim failure')
  })
  try {
    await expect(executeSessionRewind(sessionId, {
      userMessageIndex: 0, previewToken: preview.previewToken,
    })).rejects.toThrow()
    expect(trim).toHaveBeenCalledTimes(1)
    expect(await readdir(parent)).toEqual(['other.txt'])
    const saved = await readdir(parent + '.saved')
    expect(saved).toHaveLength(1)
    expect(await readFile(join(parent + '.saved', saved[0]!))).toEqual(original)
    expect(await readFile(transcriptPath)).toEqual(transcript)
  } finally {
    trim.mockRestore()
  }
})

test.each(['edit', 'remove', 'restore'] as const)('a busy temporary name after %s cannot strand a partial rewind', async kind => {
  const { executeSessionRewind } = await import('./sessionRewindService.js')
  const { sessionId, workDir, historyDir, transcriptPath } = await createSession({
    turns: 1, files: 1, createdFile: kind === 'remove' ? 0 : undefined, editedFileOfTurn: () => 0,
  })
  const parent = join(workDir, 'src')
  const file = join(parent, 'f0.ts')
  if (kind === 'restore') await rm(file)
  const original = removeFile.getMockImplementation()!
  let busy = false
  removeFile.mockImplementation(async path => {
    const name = basename(String(path))
    if (!busy && dirname(String(path)) === parent && name.startsWith('.rewind-') &&
        name.endsWith('.previous') === (kind !== 'restore')) {
      busy = true
      throw Object.assign(new Error('temporary file busy'), { code: 'EBUSY' })
    }
    return original(path)
  })
  try {
    const result = await executeSessionRewind(sessionId, { userMessageIndex: 0 })
    expect(busy).toBe(true)
    expect(result.conversation.messagesRemoved).toBe(2)
    expect(await readFile(transcriptPath, 'utf8')).not.toContain('turn 0')
    expect(await readdir(parent)).toEqual(kind === 'remove' ? [] : ['f0.ts'])
    if (kind !== 'remove') expect(await readFile(file)).toEqual(await readFile(join(historyDir, 'f0@v1')))
  } finally {
    removeFile.mockImplementation(original)
  }
})

test('a persistently busy staging link cannot block recovery of the original filename', async () => {
  const { executeSessionRewind } = await import('./sessionRewindService.js')
  const { sessionId, workDir, transcriptPath } = await createSession({ turns: 1, files: 1, editedFileOfTurn: () => 0 })
  const file = join(workDir, 'src/f0.ts')
  const before = await readFile(file)
  const transcript = await readFile(transcriptPath)
  const original = removeFile.getMockImplementation()!
  let busy: string | undefined
  removeFile.mockImplementation(async path => {
    const name = String(path)
    if (!busy && dirname(name) === dirname(file) && basename(name).startsWith('.rewind-') && !name.endsWith('.previous')) {
      busy = name
    }
    if (name === busy) throw Object.assign(new Error('staging link busy'), { code: 'EBUSY' })
    return original(path)
  })
  try {
    await expect(executeSessionRewind(sessionId, { userMessageIndex: 0 })).rejects.toThrow('staging link busy')
    expect(busy).toBeDefined()
    expect(await readFile(file)).toEqual(before)
    expect((await stat(file)).nlink).toBe(1)
    expect(await readFile(transcriptPath)).toEqual(transcript)
  } finally {
    removeFile.mockImplementation(original)
  }
})

test.each(['owned file', 'external save'] as const)('post-publication stat failure protects the %s', async scenario => {
  const { executeSessionRewind } = await import('./sessionRewindService.js')
  const { sessionId, workDir, transcriptPath } = await createSession({ turns: 1, files: 2, editedFileOfTurn: () => 0 })
  const transcript = await readFile(transcriptPath)
  const first = join(workDir, 'src/f0.ts')
  const second = join(workDir, 'src/f1.ts')
  const firstBytes = await readFile(first)
  await writeFile(second, 'before confirmation')
  const initial = await stat(second)
  const original = inspectFile.getMockImplementation()!
  let failed = false
  inspectFile.mockImplementation((async (...args: Parameters<typeof original>) => {
    if (!failed && String(args[0]) === second && (await stat(second)).ino !== initial.ino) {
      failed = true
      if (scenario === 'external save') await writeFile(second, 'outside save')
      throw Object.assign(new Error('publication stat failed'), { code: 'EIO' })
    }
    return original(...args)
  }) as typeof original)
  try {
    await expect(executeSessionRewind(sessionId, { userMessageIndex: 0 })).rejects.toThrow('publication stat failed')
    expect(failed).toBe(true)
    expect(await readFile(first)).toEqual(firstBytes)
    expect(await readFile(second, 'utf8')).toBe(scenario === 'external save' ? 'outside save' : 'before confirmation')
    expect(await readFile(transcriptPath)).toEqual(transcript)
    expect((await readdir(dirname(second))).sort()).toEqual(['f0.ts', 'f1.ts'])
  } finally {
    inspectFile.mockImplementation(original)
  }
})

test('keeps checkpoint path canonicalization linear in tracked files per turn', async () => {
  const turns = 8
  const files = 80
  const { sessionId, workDir } = await createSession({ turns, files, editedFileOfTurn: (turn) => turn })

  canonicalize.mockClear()
  const checkpoints = await listSessionTurnCheckpoints(sessionId)

  expect(checkpoints.some(checkpoint => 'previewToken' in checkpoint)).toBe(false)
  expect(checkpoints.map((checkpoint) => checkpoint.code.filesChanged)).toEqual(
    Array.from({ length: turns }, (_, turn) => [join(workDir, 'src', `f${turn}.ts`)]),
  )
  // Each call is a realpath syscall. Matching every tracked file against the
  // whole next snapshot needs turns × files² (44,800 here); an index needs a
  // few per file.
  expect(canonicalize.mock.calls.length).toBeGreaterThan(0)
  expect(canonicalize.mock.calls.length).toBeLessThan(turns * files * 8)
})

test('an unchanged carried-forward file still requires a readable backup to restore', async () => {
  // f1 is tracked but never edited, so both boundaries of every turn share f1@v1.
  const { sessionId, historyDir } = await createSession({
    turns: 3,
    files: 2,
    editedFileOfTurn: (turn) => turn === 2 ? null : 0,
  })

  const readable = await listSessionTurnCheckpoints(sessionId)
  expect(readable.map((checkpoint) => checkpoint.restoreAvailable)).toEqual([true, true, true])

  await rm(join(historyDir, 'f1@v1'))
  const missing = await listSessionTurnCheckpoints(sessionId)
  expect(missing.map((checkpoint) => checkpoint.restoreAvailable)).toEqual([false, false, false])
  // Losing the backup makes undo unsafe without turning the unchanged file into
  // a change, including on the latest turn whose after state is the disk.
  expect(missing.map((checkpoint) => checkpoint.code.filesChanged.length)).toEqual([1, 1, 0])
})

test('after file-history retention cleanup, turns fall back to recorded edits', async () => {
  // Transcripts outlive file-history backups (365 vs 30 days by default).
  const { sessionId, workDir, historyDir } = await createSession({
    turns: 3,
    files: 4,
    editedFileOfTurn: (turn) => turn,
    recordEdits: true,
  })
  await rm(historyDir, { recursive: true })

  const checkpoints = await listSessionTurnCheckpoints(sessionId)
  expect(checkpoints.map((checkpoint) => checkpoint.code.filesChanged)).toEqual(
    [0, 1, 2].map((file) => [join(workDir, 'src', `f${file}.ts`)]),
  )
  // Counted from each Edit's old/new strings, not a fabricated whole-file add.
  expect(checkpoints.map((checkpoint) => [checkpoint.code.insertions, checkpoint.code.deletions])).toEqual(
    [[2, 1], [2, 1], [2, 1]],
  )
  expect(checkpoints.map((checkpoint) => checkpoint.restoreAvailable)).toEqual([false, false, false])
})
