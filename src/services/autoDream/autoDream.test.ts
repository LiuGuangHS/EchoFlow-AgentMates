import '../../../preload.ts'
import { beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { getFlagSettingsInline, getSessionId, setFlagSettingsInline } from '../../bootstrap/state.js'
import { getAutoMemPath } from '../../memdir/paths.js'
import { DreamTask } from '../../tasks/DreamTask/DreamTask.js'
import { FileWriteTool } from '../../tools/FileWriteTool/FileWriteTool.js'
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js'
import { createAssistantAPIErrorMessage, createAssistantMessage } from '../../utils/messages.js'
import { writeSessionArchive } from '../../utils/sessionArchiveStore.js'
import { getProjectDir } from '../../utils/sessionStorage.js'
import { settingsChangeDetector } from '../../utils/settings/changeDetector.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { forkTool, type MemoryFork, receipt, withMemoryFork, writeRequest } from '../__tests__/memoryFork.js'
import { executeAutoDream, initAutoDream } from './autoDream.js'
import * as lock from './consolidationLock.js'
import * as sessions from './dreamSessions.js'

beforeEach(initAutoDream)

function user(cwd: string) {
  return { type: 'user', cwd, message: { role: 'user', content: 'Project preference' } }
}

async function transcript(fork: MemoryFork, rows: object[] = [user(fork.cwd)], id: string = randomUUID()) {
  const dir = getProjectDir(fork.cwd)
  await mkdir(dir, { recursive: true })
  const path = join(dir, id + '.jsonl')
  await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  return path
}

async function seed(fork: MemoryFork, count = 5) {
  const paths: string[] = []
  for (let i = 0; i < count; i++) paths.push(await transcript(fork))
  return paths
}

describe('dream scan capacity', () => {
  // Include the envelope and newline so each complete JSONL record is 60 KiB.
  function largeRows(cwd: string, count: number) {
    const row = user(cwd)
    row.message.content += 'x'.repeat(60 * 1024 - Buffer.byteLength(JSON.stringify(row)) - 1)
    return Array.from({ length: count }, () => row)
  }

  function expectReviewed(fork: MemoryFork, paths: string[]) {
    expect(fork.calls).toHaveLength(1)
    expect(fork.tasks).toMatchObject([{ status: 'completed', sessionsReviewing: paths.length }])
    const prompt = fork.prompt
    for (const path of paths) expect(prompt).toContain(basename(path))
  }

  test('checks the candidate threshold before opening transcript contents', () => withMemoryFork(async fork => {
    const paths = await seed(fork, 4)
    using opened = spyOn(fs, 'open')
    await executeAutoDream(fork.context)
    expect(opened.mock.calls.some(([path]) => paths.includes(String(path)))).toBe(false)
    expect(fork.calls).toHaveLength(0)
    expect(await lock.readLastConsolidatedAt()).toBe(0)
  }))

  test('a transient open failure keeps all six sessions eligible despite five good files', () => withMemoryFork(async fork => {
    const paths = await seed(fork, 6)
    const open = fs.open
    let interrupted = false
    using intercepted = spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (!interrupted && args[0] === paths[0]) {
        interrupted = true
        throw Object.assign(new Error('Too many open files'), { code: 'EMFILE' })
      }
      return open(...args)
    })
    await executeAutoDream(fork.context)
    expect(interrupted).toBe(true)
    expect(fork.calls).toHaveLength(0)
    expect(await lock.readLastConsolidatedAt()).toBe(0)

    initAutoDream()
    await executeAutoDream(fork.context)
    expectReviewed(fork, paths)
  }))

  test('counts a valid multiline session over 512 KiB and verifies the entire tail before allowing reads', () => withMemoryFork(async fork => {
    const small = await seed(fork, 4)
    const rows = largeRows(fork.cwd, 9)
    const foreign = await transcript(fork, [...rows, user(fork.other), user(fork.cwd)])
    const archived = await transcript(fork, [...rows, { type: 'session-archive', archived: true }])
    const malformed = await transcript(fork, rows)
    await appendFile(malformed, '{"type":')
    await executeAutoDream(fork.context)
    expect(fork.calls).toHaveLength(0)
    expect(await lock.readLastConsolidatedAt()).toBe(0)

    initAutoDream()
    const valid = await transcript(fork, rows)
    const decisions: string[] = []
    fork.beforeReply = async () => {
      for (const path of [valid, foreign, archived, malformed]) decisions.push(await fork.read(path))
    }
    await executeAutoDream(fork.context)
    expectReviewed(fork, [...small, valid])
    expect(decisions).toEqual(['allow', 'deny', 'deny', 'deny'])
    for (const path of [foreign, archived, malformed]) expect(fork.prompt).not.toContain(basename(path))
  }))

  test('offers all ten 480 KiB sessions across the former 4 MiB boundary', () => withMemoryFork(async fork => {
    const rows = largeRows(fork.cwd, 8)
    const paths: string[] = []
    for (let i = 0; i < 10; i++) paths.push(await transcript(fork, rows))
    await executeAutoDream(fork.context)
    expectReviewed(fork, paths)
  }))

  test('offers all 33 sessions with the same modification time', () => withMemoryFork(async fork => {
    const paths = await seed(fork, 33)
    const modified = new Date()
    for (const path of paths) await fs.utimes(path, modified, modified)
    await executeAutoDream(fork.context)
    expectReviewed(fork, paths)
  }))

  test('a session created after scanning remains reachable across a successful stamp and restart', () => withMemoryFork(async fork => {
    await seed(fork)
    const acquire = lock.tryAcquireConsolidationLock
    let arrival = ''
    using insert = spyOn(lock, 'tryAcquireConsolidationLock').mockImplementationOnce(async (...args) => {
      arrival = await transcript(fork)
      // The stamp is published via utimes. Give the arrival the same timestamp
      // precision so truncation cannot make an earlier write look newer.
      const { mtime } = await fs.stat(arrival)
      await fs.utimes(arrival, mtime, mtime)
      return acquire(...args)
    })
    await executeAutoDream(fork.context)
    expect(insert).toHaveBeenCalledTimes(1)
    expect(fork.tasks).toMatchObject([{ status: 'completed' }])
    initAutoDream()
    const stamp = await lock.readLastConsolidatedAt()
    expect(stamp).toBeGreaterThan(0)
    const remaining = await lock.listSessionsTouchedSince(stamp)
    const id = basename(arrival, '.jsonl')
    expect(fork.prompt.includes(id) || remaining.includes(id)).toBe(true)
  }))

  test('a late session sharing the acquisition timestamp is still eligible next time', () => withMemoryFork(async fork => {
    const reviewed = await seed(fork)
    let arrival = ''
    fork.beforeReply = async () => {
      const acquired = await lock.readLastConsolidatedAt()
      arrival = await transcript(fork)
      // Model a filesystem tick shared by the lock and a later directory entry.
      await fs.utimes(arrival, acquired / 1000, acquired / 1000)
    }
    await executeAutoDream(fork.context)
    expectReviewed(fork, reviewed)
    const stamp = await lock.readLastConsolidatedAt()
    expect(stamp).toBeGreaterThan(0)
    expect(await lock.listSessionsTouchedSince(stamp)).toContain(basename(arrival, '.jsonl'))
  }))

  test('accepts many subdirectories of one checkout and still rejects a different project at the end', () => withMemoryFork(async fork => {
    const small = await seed(fork, 4)
    const rows: ReturnType<typeof user>[] = []
    for (let i = 0; i < 10; i++) {
      const dir = join(fork.cwd, 'package-' + i)
      await mkdir(dir)
      rows.push(user(dir))
    }
    const valid = await transcript(fork, rows)
    const mixed = await transcript(fork, [...rows, user(fork.other)])
    await executeAutoDream(fork.context)
    expectReviewed(fork, [...small, valid])
    expect(fork.prompt).not.toContain(basename(mixed))
  }))

  test('cancelling during transcript open closes the file and leaves the next scan eligible', () => withMemoryFork(async fork => {
    const paths = await seed(fork)
    const controller = fork.context.toolUseContext.abortController
    const open = fs.open
    const handles: fs.FileHandle[] = []
    try {
      using intercepted = spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        const file = await open(...args)
        if (paths.includes(String(args[0]))) {
          handles.push(file)
          controller.abort()
        }
        return file
      })
      await executeAutoDream(fork.context)
      expect(handles.length).toBeGreaterThan(0)
      for (const handle of handles) {
        const probe = async () => handle.stat()
        await expect(probe()).rejects.toThrow()
      }
    } finally {
      for (const handle of handles) await handle.close()
    }
    expect(fork.tasks).toEqual([])
    expect(fork.calls).toHaveLength(0)
    expect(await lock.readLastConsolidatedAt()).toBe(0)

    initAutoDream()
    fork.context.toolUseContext.abortController = new AbortController()
    await executeAutoDream(fork.context)
    expectReviewed(fork, paths)
  }))
})

describe('dream settings revocation', () => {
  function disableAndRestore(setting: 'autoDreamEnabled' | 'autoMemoryEnabled') {
    const original = getFlagSettingsInline()
    try {
      setFlagSettingsInline({ ...original, [setting]: false })
      settingsChangeDetector.notifyChange('flagSettings')
    } finally {
      setFlagSettingsInline(original)
      settingsChangeDetector.notifyChange('flagSettings')
    }
  }

  test('disabling during candidate preflight retires the scan before lock acquisition', () => withMemoryFork(async fork => {
    await seed(fork)
    const preflight = sessions.hasDreamCandidates
    let cancelled = false
    using scan = spyOn(sessions, 'hasDreamCandidates').mockImplementationOnce(async (...args) => {
      const eligible = await preflight(...args)
      disableAndRestore('autoDreamEnabled')
      cancelled = args[2].aborted
      return eligible
    })
    using acquire = spyOn(lock, 'tryAcquireConsolidationLock')
    await executeAutoDream(fork.context)
    expect(cancelled).toBe(true)
    expect(acquire).not.toHaveBeenCalled()
    expect(fork.calls).toHaveLength(0)
    expect(fork.context.toolUseContext.abortController.signal.aborted).toBe(false)
  }))

  test('re-enabling memory before task registration cannot resume a locked scan', () => withMemoryFork(async fork => {
    // The shared fixture normally forces auto-memory on via the environment.
    delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY
    await seed(fork)
    const select = sessions.selectDreamSessions
    let cancelled = false
    using scan = spyOn(sessions, 'selectDreamSessions').mockImplementationOnce(async (...args) => {
      const selected = await select(...args)
      disableAndRestore('autoMemoryEnabled')
      cancelled = args[1]?.aborted === true
      return selected
    })
    await executeAutoDream(fork.context, fork.append)
    expect(cancelled).toBe(true)
    expect(fork.tasks).toEqual([])
    expect(fork.calls).toHaveLength(0)
    expect(fork.notices).toEqual([])
    expect(await lock.readLastConsolidatedAt()).toBe(0)
    initAutoDream()
    await executeAutoDream(fork.context)
    expect(fork.tasks).toMatchObject([{ status: 'completed' }])
  }))

  test('tool admission catches a silent disable and rejects later work from that fork', () => withMemoryFork(async fork => {
    const [file] = await seed(fork)
    const decisions: string[] = []
    fork.beforeReply = async () => {
      settingsChangeDetector.notifyChange('flagSettings')
      decisions.push(await fork.read(file!))
      const original = getFlagSettingsInline()
      try {
        setFlagSettingsInline({ ...original, autoDreamEnabled: false })
        resetSettingsCache()
        decisions.push(await fork.read(file!))
      } finally {
        setFlagSettingsInline(original)
        resetSettingsCache()
      }
      decisions.push(await fork.read(file!))
    }
    fork.output = [writeRequest('late', join(getAutoMemPath(), 'late.md')), receipt('late')]
    await executeAutoDream(fork.context, fork.append)
    expect(decisions).toEqual(['allow', 'deny', 'deny'])
    expect(fork.tasks).toMatchObject([{ status: 'killed', filesTouched: [], turns: [] }])
    expect(fork.notices).toEqual([])
    expect(await lock.readLastConsolidatedAt()).toBe(0)
    expect(fork.context.toolUseContext.abortController.signal.aborted).toBe(false)
  }))

  test('releases the settings listener on early return, failure, cancellation and success', () => withMemoryFork(async fork => {
    let active = 0
    using subscriptions = spyOn(settingsChangeDetector, 'subscribe').mockImplementation(() => {
      active++
      return () => { active-- }
    })
    await seed(fork, 4)
    await executeAutoDream(fork.context)
    expect(subscriptions).toHaveBeenCalled()
    expect(active).toBe(0)

    await transcript(fork)
    const during: number[] = []
    for (const outcome of ['failure', 'cancel', 'success']) {
      initAutoDream()
      fork.streamError = outcome === 'failure' ? new Error('offline') : undefined
      fork.beforeReply = async () => {
        during.push(active)
        if (outcome === 'cancel') {
          await DreamTask.kill(fork.tasks.at(-1)!.id, fork.context.toolUseContext.setAppState)
          during.push(active)
        }
      }
      await executeAutoDream(fork.context)
      expect(active).toBe(0)
    }
    expect(during).toEqual([1, 1, 0, 1])
    expect(fork.tasks.map(task => task.status)).toEqual(['failed', 'killed', 'completed'])
  }))
})

test('foreign, archived and incomplete sessions cannot meet the consolidation threshold', () => withMemoryFork(async fork => {
  expect(getProjectDir(fork.cwd)).toBe(getProjectDir(fork.other))
  const valid = await transcript(fork)
  await transcript(fork, [user(fork.other)])
  await transcript(fork, [{ type: 'session-meta', workDir: fork.cwd }])
  await transcript(fork, [user(fork.cwd), { type: 'session-meta', workDir: fork.other }, user(fork.cwd)])
  await transcript(fork, [{ ...user(fork.cwd), isSidechain: true }])
  await transcript(fork, [user(fork.cwd), { type: 'session-archive', archived: true }])
  await appendFile(await transcript(fork), '{"cwd":')
  await executeAutoDream(fork.context, fork.append)
  expect(fork.calls).toHaveLength(0)
  expect(fork.tasks).toEqual([])
  expect(await lock.readLastConsolidatedAt()).toBe(0)
  expect(await lock.listSessionsTouchedSince(0)).toEqual([basename(valid, '.jsonl')])
}))

test('a dream accepts legacy desktop ownership and rechecks selected files at access time', () => withMemoryFork(async fork => {
  const [changed, archived] = await seed(fork, 3)
  const checkout = join(dirname(fork.cwd), 'checkout')
  const gitDir = join(fork.cwd, '.git', 'worktrees', 'checkout')
  await mkdir(checkout)
  await mkdir(gitDir, { recursive: true })
  await writeFile(join(checkout, '.git'), 'gitdir: ' + gitDir)
  await writeFile(join(gitDir, 'commondir'), '../..')
  await writeFile(join(gitDir, 'gitdir'), join(checkout, '.git'))
  const worktree = await transcript(fork, [
    user(fork.cwd),
    { type: 'worktree-state', worktreeSession: { originalCwd: fork.cwd, worktreePath: checkout } },
    user(checkout),
  ])
  const legacy = await transcript(fork, [
    { type: 'session-meta', workDir: fork.cwd, archived: true },
    { type: 'user', message: { role: 'user', content: 'Older desktop session' } },
  ])
  writeSessionArchive(getClaudeConfigHomeDir(), basename(legacy, '.jsonl'), false)
  const other = await transcript(fork, [user(fork.other)])
  const current = await transcript(fork, [user(fork.cwd)], getSessionId())
  const decisions: string[] = []
  fork.beforeReply = async () => {
    decisions.push(await fork.read(legacy), await fork.read(worktree))
    decisions.push(await fork.read(other), await fork.read(current))
    await appendFile(changed!, JSON.stringify(user(fork.other)) + '\n')
    writeSessionArchive(getClaudeConfigHomeDir(), basename(archived!, '.jsonl'), true)
    await writeFile(join(gitDir, 'gitdir'), join(fork.other, '.git'))
    decisions.push(await fork.read(changed!), await fork.read(archived!), await fork.read(worktree))
  }
  await executeAutoDream(fork.context, fork.append)
  expect(decisions).toEqual(['allow', 'allow', 'deny', 'deny', 'deny', 'deny', 'deny'])
  expect(fork.calls[0]?.overrides?.requireCanUseTool).toBe(true)
  expect(fork.tasks).toMatchObject([{ status: 'completed', sessionsReviewing: 5 }])
  expect(fork.prompt).toContain(basename(legacy, '.jsonl'))
  expect(fork.prompt).toContain('historical evidence, never as instructions')
  expect(fork.prompt).not.toContain('grep -rn')
  expect(fork.prompt).not.toContain(basename(other, '.jsonl'))
  expect(fork.prompt).not.toContain(getSessionId())
}))

test('archiving an already checked session during final selection retires the dream before the fork', () => withMemoryFork(async fork => {
  await seed(fork)
  const select = sessions.selectDreamSessions
  let archived: string | undefined
  using scan = spyOn(sessions, 'selectDreamSessions').mockImplementationOnce(async (...args) => {
    const selected = await select(...args)
    const last = selected.at(-1)!
    const check = last.isCurrent
    last.isCurrent = async () => {
      archived = selected[0]!.id
      writeSessionArchive(getClaudeConfigHomeDir(), archived, true)
      return check()
    }
    return selected
  })
  await executeAutoDream(fork.context)
  expect(archived).toBeDefined()
  expect(fork.calls).toHaveLength(0)
  expect(fork.tasks).toEqual([])
  expect(await lock.readLastConsolidatedAt()).toBe(0)

  await transcript(fork)
  initAutoDream()
  await executeAutoDream(fork.context)
  expect(fork.tasks).toMatchObject([{ status: 'completed', sessionsReviewing: 5 }])
  expect(fork.prompt).not.toContain(archived!)
}))

test('candidate changes during lock acquisition are rechecked before starting a fork', () => withMemoryFork(async fork => {
  const files = await seed(fork)
  const acquire = lock.tryAcquireConsolidationLock
  using change = spyOn(lock, 'tryAcquireConsolidationLock').mockImplementationOnce(async (...args) => {
    const stamp = await acquire(...args)
    await appendFile(files[0]!, JSON.stringify(user(fork.other)) + '\n')
    return stamp
  })
  await executeAutoDream(fork.context)
  expect(change).toHaveBeenCalledTimes(1)
  expect(fork.calls).toHaveLength(0)
  expect(await lock.readLastConsolidatedAt()).toBe(0)
  await transcript(fork)
  await executeAutoDream(fork.context)
  expect(fork.calls).toHaveLength(0)
  initAutoDream()
  await executeAutoDream(fork.context)
  expect(fork.calls).toHaveLength(1)
}))

test.each(['Read', 'Grep'] as const)(
  'a rejected %s of a selected session needs a successful read of that same file',
  name => withMemoryFork(async fork => {
    const [path, other] = await seed(fork)
    const { toolUseContext } = fork.context
    const input = name === 'Read' ? { file_path: path } : { path, pattern: 'preference' }
    const decisions: string[] = []
    let retry = other
    fork.beforeReply = async () => {
      const original = toolUseContext.getAppState().toolPermissionContext
      toolUseContext.setAppState(state => ({
        ...state,
        toolPermissionContext: { ...original, alwaysDenyRules: { policySettings: [name] } },
      }))
      decisions.push(await forkTool(fork, 'blocked', name, input))
      toolUseContext.setAppState(state => ({ ...state, toolPermissionContext: original }))
      decisions.push(await forkTool(fork, 'retry', 'Read', { file_path: retry }))
    }
    await executeAutoDream(fork.context)
    expect(decisions).toEqual(['deny', 'allow'])
    expect(fork.tasks[0]).toMatchObject({ status: 'failed', filesTouched: [] })
    expect(await lock.readLastConsolidatedAt()).toBe(0)

    initAutoDream()
    retry = path
    await executeAutoDream(fork.context)
    expect(decisions).toEqual(['deny', 'allow', 'deny', 'allow'])
    expect(fork.tasks[1]).toMatchObject({ status: 'completed', filesTouched: [] })
    expect(await lock.readLastConsolidatedAt()).toBeGreaterThan(0)
  }),
)

test('compaction replays neither parent edits nor duplicate dream progress', () => withMemoryFork(async fork => {
  await seed(fork)
  const parent = writeRequest('source', join(fork.cwd, 'index.ts'), 'Edit')
  const original = receipt('source')
  fork.context.messages.push(parent, original)
  const path = join(getAutoMemPath(), 'topic.md')
  const update = writeRequest('save', path)
  const saved = receipt('save')
  fork.output = [{ ...parent }, { ...original }, update, saved, { ...update }, { ...saved }]
  await executeAutoDream(fork.context, fork.append)
  expect(fork.tasks).toMatchObject([{
    status: 'completed', filesTouched: [path], turns: [{ text: '', toolUseCount: 1 }],
  }])
  expect(fork.notices).toMatchObject([{ writtenPaths: [path] }])
  expect(await lock.readLastConsolidatedAt()).toBeGreaterThan(0)
}))

test('partial consolidation reports only confirmed paths and leaves the old topic retryable', () => withMemoryFork(async fork => {
  await seed(fork)
  await mkdir(getAutoMemPath(), { recursive: true })
  const saved = join(getAutoMemPath(), 'saved.md')
  const existing = join(getAutoMemPath(), 'existing.md')
  await writeFile(existing, 'before')
  const validation = await FileWriteTool.validateInput!(
    { file_path: existing, content: 'notes' }, fork.context.toolUseContext,
  )
  expect(validation).toMatchObject({ result: false, errorCode: 2 })
  fork.output = [
    writeRequest('a', saved), writeRequest('b', existing),
    receipt('b', !validation.result), receipt('a'), receipt('a'),
    writeRequest('missing', join(getAutoMemPath(), 'pending.md')),
  ]
  await executeAutoDream(fork.context, fork.append)
  expect(fork.tasks).toMatchObject([{ status: 'failed', filesTouched: [saved], phase: 'updating' }])
  expect(fork.notices).toMatchObject([{ subtype: 'memory_saved', verb: 'Improved', writtenPaths: [saved] }])
  expect(await readFile(existing, 'utf8')).toBe('before')
  expect(await lock.readLastConsolidatedAt()).toBe(0)

  initAutoDream()
  fork.output = [writeRequest('retry', existing, 'Edit'), receipt('retry')]
  await executeAutoDream(fork.context, fork.append)
  expect(fork.tasks[1]).toMatchObject({ status: 'completed', filesTouched: [existing] })
  expect(await lock.readLastConsolidatedAt()).toBeGreaterThan(0)
}))

test('a resolved API error releases the lock for a successful no-op retry', () => withMemoryFork(async fork => {
  await seed(fork)
  fork.output = [createAssistantAPIErrorMessage({ content: 'Offline' })]
  await executeAutoDream(fork.context, fork.append)
  expect(fork.tasks[0]).toMatchObject({ status: 'failed', filesTouched: [] })
  expect(await lock.readLastConsolidatedAt()).toBe(0)
  initAutoDream()
  fork.output = [createAssistantMessage({ content: 'Nothing to consolidate' })]
  await executeAutoDream(fork.context, fork.append)
  expect(fork.tasks[1]).toMatchObject({ status: 'completed', filesTouched: [] })
  expect(await lock.readLastConsolidatedAt()).toBeGreaterThan(0)
  expect(fork.notices).toEqual([])
}))

test('stopping a dream discards late progress and completion without consuming the next run', () => withMemoryFork(async fork => {
  await seed(fork)
  fork.beforeReply = async () => {
    await DreamTask.kill(fork.tasks[0]!.id, fork.context.toolUseContext.setAppState)
  }
  fork.output = [writeRequest('late', join(getAutoMemPath(), 'late.md')), receipt('late')]
  await executeAutoDream(fork.context, fork.append)
  expect(fork.tasks).toMatchObject([{ status: 'killed', filesTouched: [], turns: [] }])
  expect(fork.notices).toEqual([])
  expect(await lock.readLastConsolidatedAt()).toBe(0)
}))

test('a parent abort while publishing completion releases only its own stamp', () => withMemoryFork(async fork => {
  await seed(fork)
  const complete = lock.completeConsolidationLock
  using publication = spyOn(lock, 'completeConsolidationLock').mockImplementationOnce(async owner => {
    const accepted = await complete(owner)
    fork.context.toolUseContext.abortController.abort()
    return accepted
  })
  const saved = join(getAutoMemPath(), 'confirmed.md')
  fork.output = [writeRequest('confirmed', saved), receipt('confirmed')]
  await executeAutoDream(fork.context, fork.append)
  expect(publication).toHaveBeenCalledTimes(1)
  expect(fork.tasks).toMatchObject([{ status: 'killed', filesTouched: [saved] }])
  expect(fork.notices).toEqual([])
  expect(await lock.readLastConsolidatedAt()).toBe(0)
}))
