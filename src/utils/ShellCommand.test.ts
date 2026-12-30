import { afterEach, describe, expect, test } from 'bun:test'
import { ChildProcess } from 'node:child_process'
import { killDetachedProcessGroup, wrapSpawn } from './ShellCommand.js'
import { TaskOutput } from './task/TaskOutput.js'

// Drive child events synchronously without spawning a process or signalling a PID.
function shellFixture() {
  const child = Object.defineProperties(new ChildProcess(), {
    stdout: { value: null },
    stderr: { value: null },
    pid: { value: undefined },
  })
  const controller = new AbortController()
  const output = new TaskOutput('shell-exit-fixture', null)
  const command = wrapSpawn(child, controller.signal, 10_000, output)
  return { child, controller, command, [Symbol.dispose]: () => command.cleanup() }
}

describe('shell command settlement', () => {
  test('exit wins over cancellation in the same turn and repeated cleanup', async () => {
    using fixture = shellFixture()
    const { child, controller, command } = fixture
    child.emit('exit', 0, null)
    controller.abort()
    expect(await command.result).toMatchObject({ code: 0, interrupted: false })
    expect(command.status).toBe('completed')
    command.cleanup()
    command.kill()
    expect(command.status).toBe('completed')
  })

  test('an exited process cannot be backgrounded while output is settling', async () => {
    using fixture = shellFixture()
    const { child, command } = fixture
    child.emit('exit', 0, null)
    expect(command.background('late')).toBe(false)
    expect(await command.result).toMatchObject({ code: 0, backgroundTaskId: undefined })
  })

  test('cancel wins over cleanup, a late exit and another kill', async () => {
    using fixture = shellFixture()
    const { child, controller, command } = fixture
    controller.abort()
    command.cleanup()
    child.emit('exit', 0, null)
    command.kill()
    expect(await command.result).toMatchObject({ code: 137, interrupted: true })
    expect(command.status).toBe('killed')
  })

  test('kill after releasing the child leaves its pending exit authoritative', async () => {
    using fixture = shellFixture()
    const { child, command } = fixture
    command.cleanup()
    command.kill()
    child.emit('exit', 2, null)
    expect(await command.result).toMatchObject({ code: 2, interrupted: false })
    expect(command.status).toBe('completed')
  })

  test.each([false, true])('interrupt permits normal exit with background=%p', async background => {
    using fixture = shellFixture()
    const { child, controller, command } = fixture
    controller.abort('interrupt')
    expect(command.status).toBe('running')
    if (background) {
      expect(command.background('task-id')).toBe(true)
      expect(command.background('another-task')).toBe(false)
      expect(command.status).toBe('backgrounded')
    }
    child.emit('exit', 2, null)
    expect(await command.result).toMatchObject({
      code: 2,
      interrupted: false,
      backgroundTaskId: background ? 'task-id' : undefined,
    })
    expect(command.status).toBe('completed')
  })
})

describe('killDetachedProcessGroup', () => {
  const originalKill = process.kill

  afterEach(() => {
    process.kill = originalKill
  })

  test('targets the process group for POSIX detached shell commands', () => {
    if (process.platform === 'win32') {
      expect(killDetachedProcessGroup(1234)).toBe(false)
      return
    }

    const calls: Array<{ pid: number, signal: NodeJS.Signals | number | undefined }> = []
    process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
      calls.push({ pid, signal })
      return true
    }) as typeof process.kill

    expect(killDetachedProcessGroup(1234)).toBe(true)
    expect(calls).toEqual([{ pid: -1234, signal: 'SIGKILL' }])
  })

  test('treats a missing process group as an already-clean fallback case', () => {
    if (process.platform === 'win32') {
      expect(killDetachedProcessGroup(1234)).toBe(false)
      return
    }

    process.kill = (() => {
      throw Object.assign(new Error('missing'), { code: 'ESRCH' })
    }) as typeof process.kill

    expect(killDetachedProcessGroup(1234)).toBe(false)
  })
})
