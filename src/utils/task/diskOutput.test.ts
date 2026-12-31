import { afterEach, describe, expect, mock, test } from 'bun:test'
import * as fsPromises from 'fs/promises'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'

import { getSessionId, getSessionProjectDir, regenerateSessionId, switchSession } from '../../bootstrap/state.js'
import { createTaskStateBase } from '../../Task.js'
import { TaskOutput } from './TaskOutput.js'
import {
  _clearOutputsForTest,
  _resetTaskOutputDirForTest,
  _setSymlinkCapableForTest,
  appendTaskOutput,
  cleanupTaskOutput,
  evictTaskOutput,
  flushTaskOutput,
  getTaskOutput,
  getTaskOutputDir,
  getTaskOutputPath,
  getTaskOutputSize,
  initTaskOutput,
  initTaskOutputAsSymlink,
  writeTaskOutput,
} from './diskOutput.js'

const TRANSCRIPT_BODY =
  '{"type":"assistant","message":{"content":[{"type":"text","text":"agent result"}]}}\n'

/** Mirrors the real layout: transcripts live outside the tasks directory. */
function writeTranscript(taskId: string): string {
  const target = join(
    getTaskOutputDir(),
    '..',
    'subagents',
    `agent-${taskId}.jsonl`,
  )
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, TRANSCRIPT_BODY)
  return target
}

afterEach(async () => {
  await _clearOutputsForTest()
  mock.restore()
  rmSync(join(getTaskOutputDir(), '..'), { recursive: true, force: true })
  _resetTaskOutputDirForTest()
})

test('after /clear only new producers move to the new session and each shell receipt reads its own output', async () => {
  const { BashTool } = await import('../../tools/BashTool/BashTool.js')
  const { readSessionBackgroundTaskOutput } = await import('../../server/services/sessionBackgroundActivity.js')
  const session = getSessionId()
  const project = getSessionProjectDir()
  const first = new TaskOutput('pre-clear', null)
  first.writeStdout('before\n')
  const workflow = createTaskStateBase('deferred', 'local_workflow', 'deferred snapshot')
  const pending = initTaskOutput('pending')
  const firstDir = getTaskOutputDir()
  const next = regenerateSessionId()
  try {
    const second = new TaskOutput('post-clear', null, true)
    const secondDir = join(dirname(dirname(firstDir)), next, 'tasks')
    expect(await pending).toBe(join(firstDir, 'pending.output'))
    await writeTaskOutput(workflow.id, 'completed')
    expect(readFileSync(workflow.outputFile, 'utf8')).toBe('completed')
    expect(second.path).toBe(join(secondDir, 'post-clear.output'))
    expect(getTaskOutputDir()).toBe(secondDir)
    mkdirSync(secondDir, { recursive: true })
    writeFileSync(second.path, 'new session\n', { flag: 'wx' })
    first.spillToDisk()
    first.writeStdout('after\n')
    await first.flush()
    first.clear()
    await evictTaskOutput(first.taskId)
    expect(await getTaskOutput(first.taskId)).toBe('before\nafter\n')
    expect(existsSync(join(secondDir, 'pre-clear.output'))).toBe(false)
    expect(existsSync(join(firstDir, 'post-clear.output'))).toBe(false)

    const receipt = (taskId: string) => {
      const data = { stdout: '', stderr: '', interrupted: false, backgroundTaskId: taskId }
      const result = BashTool.mapToolResultToToolResultBlockParam(data, 'run')
      return (owner: string) => readSessionBackgroundTaskOutput(owner, taskId, [
        { id: 'call', type: 'tool_use', cwd: firstDir, timestamp: '', content: [
          { type: 'tool_use', id: 'run', name: 'Bash', input: { command: 'fixture', run_in_background: true } },
        ] },
        { id: 'receipt', type: 'tool_result', timestamp: '', toolUseResult: data, content: [result] },
      ])
    }
    const readFirst = receipt(first.taskId)
    const readSecond = receipt(second.taskId)
    _resetTaskOutputDirForTest()
    expect((await readFirst(session)).text).toBe('before\nafter\n')
    await expect(readFirst(next)).rejects.toMatchObject({ statusCode: 403 })
    expect((await readSecond(next)).text).toBe('new session\n')
    await expect(readSecond(session)).rejects.toMatchObject({ statusCode: 403 })
  } finally {
    await pending
    await first.flush()
    first.clear()
    rmSync(join(dirname(dirname(firstDir)), next), { recursive: true, force: true })
    switchSession(session, project)
  }
})

test('temporary shells and hooks keep their own path without reserving future tasks', async () => {
  const session = getSessionId()
  const project = getSessionProjectDir()
  const temporary = new TaskOutput('finished', null, true)
  const hook = new TaskOutput('hook_77', null, false, 1)
  const before = getTaskOutputDir()
  temporary.clear()
  const next = regenerateSessionId()
  try {
    hook.writeStdout('delayed')
    await hook.flush()
    expect(readFileSync(hook.path, 'utf8')).toBe('delayed')
    expect(dirname(hook.path)).toBe(before)
    expect(getTaskOutputPath(temporary.taskId)).toBe(join(getTaskOutputDir(), 'finished.output'))
    expect(getTaskOutputPath(hook.taskId)).toBe(join(getTaskOutputDir(), 'hook_77.output'))
    expect(new TaskOutput(hook.taskId, null).path).not.toBe(hook.path)
  } finally {
    hook.clear()
    rmSync(join(dirname(dirname(before)), next), { recursive: true, force: true })
    switchSession(session, project)
  }
})

test('the file reader recognizes preserved task receipts after a session switch', async () => {
  const { renderToolUseMessage } = await import('../../tools/FileReadTool/UI.js')
  const session = getSessionId()
  const project = getSessionProjectDir()
  const job = createTaskStateBase('retained', 'local_workflow', 'deferred')
  regenerateSessionId()
  try {
    expect(renderToolUseMessage({ file_path: job.outputFile }, { verbose: true })).toBe('')
    const unrelated = join(dirname(job.outputFile), 'unrelated.output')
    expect(renderToolUseMessage({ file_path: unrelated }, { verbose: true })).not.toBe('')
  } finally {
    switchSession(session, project)
  }
})

test('a missing read and a cleaned task cannot reserve a later producer in the old session', async () => {
  const session = getSessionId()
  const project = getSessionProjectDir()
  expect(await getTaskOutput('missing')).toBe('')
  await initTaskOutput('released')
  await cleanupTaskOutput('released')
  const firstDir = getTaskOutputDir()
  const next = regenerateSessionId()
  try {
    for (const id of ['missing', 'released']) {
      expect(await initTaskOutput(id)).toBe(join(getTaskOutputDir(), id + '.output'))
      expect(existsSync(join(firstDir, id + '.output'))).toBe(false)
    }
  } finally {
    rmSync(join(dirname(dirname(firstDir)), next), { recursive: true, force: true })
    switchSession(session, project)
  }
})

describe('writeTaskOutput', () => {
  test('creates a missing session output directory for the first task', async () => {
    const taskId = 'workflow-first-output'
    rmSync(getTaskOutputDir(), { recursive: true, force: true })

    await writeTaskOutput(taskId, '{"cached":true}')

    expect(readFileSync(getTaskOutputPath(taskId), 'utf8')).toBe('{"cached":true}')
  })
})

describe('initTaskOutputAsSymlink', () => {
  test('symlinks .output at the transcript when the platform allows it', async () => {
    _setSymlinkCapableForTest(true)
    const taskId = 'symlink-ok'
    const target = writeTranscript(taskId)

    const outputPath = await initTaskOutputAsSymlink(taskId, target)

    expect(outputPath).toBe(join(getTaskOutputDir(), `${taskId}.output`))
    expect((await fsPromises.lstat(outputPath)).isSymbolicLink()).toBe(true)
    expect(getTaskOutputPath(taskId)).toBe(outputPath)
    expect(await getTaskOutput(taskId)).toBe(TRANSCRIPT_BODY)
  })

  test('links before the target exists — the agent transcript is written later', async () => {
    _setSymlinkCapableForTest(true)
    const taskId = 'symlink-dangling'
    const target = join(
      getTaskOutputDir(),
      '..',
      'subagents',
      `agent-${taskId}.jsonl`,
    )

    await initTaskOutputAsSymlink(taskId, target)
    // Agent starts producing output only now.
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, TRANSCRIPT_BODY)

    expect(await getTaskOutput(taskId)).toBe(TRANSCRIPT_BODY)
  })

  test('replaces a file already sitting at the output path', async () => {
    _setSymlinkCapableForTest(true)
    const taskId = 'symlink-occupied'
    const target = writeTranscript(taskId)
    await initTaskOutput(taskId)

    const outputPath = await initTaskOutputAsSymlink(taskId, target)

    expect((await fsPromises.lstat(outputPath)).isSymbolicLink()).toBe(true)
    expect(await getTaskOutput(taskId)).toBe(TRANSCRIPT_BODY)
  })

  test('successive clears keep the latest transcript at the originally published path', async () => {
    const taskId = 'multiple-clears'
    const original = writeTranscript(taskId)
    _setSymlinkCapableForTest(false)
    await initTaskOutputAsSymlink(taskId, original)
    _setSymlinkCapableForTest(true)
    const first = initTaskOutputAsSymlink(taskId, writeTranscript('first-clear'))
    const target = writeTranscript('last-clear')
    writeFileSync(target, 'current')
    const last = initTaskOutputAsSymlink(taskId, target)
    await Promise.all([first, last])
    expect(getTaskOutputPath(taskId)).toBe(join(getTaskOutputDir(), `${taskId}.output`))
    expect(await getTaskOutput(taskId)).toBe('current')
    expect(readFileSync(original, 'utf8')).toBe(TRANSCRIPT_BODY)
  })

  // #1141: Windows only grants symlink privileges to administrators / Developer
  // Mode. Agent tasks never append to .output — the symlink is how the result
  // is delivered — so falling back to an empty placeholder lost the result
  // entirely: every background agent's .output stayed 0 bytes.
  describe('when symlinks are unavailable (Windows without Developer Mode)', () => {
    test('reads resolve to the transcript instead of an empty placeholder', async () => {
      _setSymlinkCapableForTest(false)
      const taskId = 'symlink-denied'
      const target = writeTranscript(taskId)

      const outputPath = await initTaskOutputAsSymlink(taskId, target)

      expect(outputPath).toBe(target)
      expect(await getTaskOutput(taskId)).toBe(TRANSCRIPT_BODY)
      expect(await getTaskOutputSize(taskId)).toBe(TRANSCRIPT_BODY.length)
    })

    test('hands the model a path that actually has the output', async () => {
      _setSymlinkCapableForTest(false)
      const taskId = 'symlink-denied-path'
      const target = writeTranscript(taskId)

      // registerAsyncAgent voids this promise and AgentTool reads the path in
      // the same tick, so the redirect has to be registered synchronously.
      void initTaskOutputAsSymlink(taskId, target)

      const exposed = getTaskOutputPath(taskId)
      expect(exposed).toBe(target)
      expect(readFileSync(exposed, 'utf8')).toBe(TRANSCRIPT_BODY)
    })

    test('never writes into the redirected transcript', async () => {
      _setSymlinkCapableForTest(false)
      const taskId = 'symlink-denied-write'
      const target = writeTranscript(taskId)
      await initTaskOutputAsSymlink(taskId, target)

      appendTaskOutput(taskId, 'stray write')
      await flushTaskOutput(taskId)

      expect(readFileSync(target, 'utf8')).toBe(TRANSCRIPT_BODY)
      expect(readFileSync(join(getTaskOutputDir(), `${taskId}.output`), 'utf8')).toBe(
        'stray write',
      )
    })

    test('never unlinks the redirected transcript on cleanup', async () => {
      _setSymlinkCapableForTest(false)
      const taskId = 'symlink-denied-cleanup'
      const target = writeTranscript(taskId)
      await initTaskOutputAsSymlink(taskId, target)

      await cleanupTaskOutput(taskId)

      expect(existsSync(target)).toBe(true)
      expect(getTaskOutputPath(taskId)).toBe(
        join(getTaskOutputDir(), `${taskId}.output`),
      )
    })
  })

  test('redirects reads when symlink() fails despite the probe passing', async () => {
    _setSymlinkCapableForTest(true)
    const taskId = 'symlink-throws'

    mock.module('fs/promises', () => ({
      ...fsPromises,
      symlink: async () => {
        const err = new Error(
          'EPERM: operation not permitted, symlink',
        ) as NodeJS.ErrnoException
        err.code = 'EPERM'
        throw err
      },
    }))
    const disk = await import(`./diskOutput.js?throwing=${process.pid}`)
    disk._setSymlinkCapableForTest(true)
    const target = writeTranscript(taskId)

    await disk.initTaskOutputAsSymlink(taskId, target)

    expect(await disk.getTaskOutput(taskId)).toBe(TRANSCRIPT_BODY)
    // Placeholder still exists so a path captured earlier stays valid.
    expect(statSync(join(getTaskOutputDir(), `${taskId}.output`)).size).toBe(0)

    // If a foreground row disappears while its link is pending, a late
    // fallback must not redirect a later task that happens to use its ID.
    const session = getSessionId()
    const project = getSessionProjectDir()
    const pending = disk.initTaskOutputAsSymlink('reused', target)
    disk.releaseTaskOutputPath('reused')
    regenerateSessionId()
    const second = getTaskOutputDir()
    try {
      disk._setSymlinkCapableForTest(false)
      const replacement = writeTranscript('reused')
      await disk.initTaskOutputAsSymlink('reused', replacement)
      await pending
      expect(disk.getTaskOutputPath('reused')).toBe(replacement)
      expect(existsSync(join(second, 'reused.output'))).toBe(false)
      expect(readFileSync(target, 'utf8')).toBe(TRANSCRIPT_BODY)
    } finally {
      switchSession(session, project)
      rmSync(dirname(second), { recursive: true, force: true })
    }
    await disk._clearOutputsForTest()
  })
})

describe('appendTaskOutput', () => {
  test('appends across calls and reports size', async () => {
    const taskId = 'append-basic'
    appendTaskOutput(taskId, 'first\n')
    appendTaskOutput(taskId, 'second\n')
    await flushTaskOutput(taskId)

    expect(await getTaskOutput(taskId)).toBe('first\nsecond\n')
    expect(await getTaskOutputSize(taskId)).toBe('first\nsecond\n'.length)
  })

  test('reads of an absent task are empty rather than throwing', async () => {
    expect(await getTaskOutput('never-created')).toBe('')
    expect(await getTaskOutputSize('never-created')).toBe(0)
  })
})
