import { EventEmitter } from 'node:events'
import type { SpawnOptions } from 'node:child_process'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, test } from 'bun:test'
import type { ScreenshotResult } from '../../vendor/computer-use-mcp/executor.js'
import {
  __cursorBadgeIsRunning,
  __resetCursorBadgeState,
  type CursorBadgeDependencies,
  hideCursorBadge,
  showCursorBadge,
} from './winCursorBadge.js'
import { callHelper } from './helperBridge.js'

class CursorBadgeChild extends EventEmitter {
  readonly exitCode = null
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly writes: string[] = []
  readonly stdin = new Writable({
    write: (chunk: Buffer, _encoding, done) => {
      this.writes.push(chunk.toString())
      done()
    },
  })
  killed = false

  kill() {
    this.killed = true
    return true
  }
}

function dependencies(
  spawnChild: CursorBadgeDependencies['spawnChild'],
): CursorBadgeDependencies {
  return {
    platform: 'win32',
    bootstrap: async () => {},
    command: () => ({ python: 'python.exe', script: 'cursor.py' }),
    environment: () => ({ ECHOFLOW_COMPUTER_USE_INPUT_TAG: '1234' }),
    spawnChild,
  }
}

async function waitForSpawn(spawned: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 10 && !spawned(); attempt++) {
    await Promise.resolve()
  }
  expect(spawned()).toBe(true)
}

afterEach(() => {
  hideCursorBadge()
  __resetCursorBadgeState()
})

describe('Windows virtual cursor process lifecycle', () => {
  test('waits for READY, forwards the action, and reuses the turn process', async () => {
    const child = new CursorBadgeChild()
    const spawns: Array<{
      file: string
      args: readonly string[]
      options: SpawnOptions
    }> = []
    const deps = dependencies((file, args, options) => {
      spawns.push({ file, args, options })
      return child
    })

    const first = showCursorBadge('click', { x: 40, y: 50, pid: 91 }, deps)
    await waitForSpawn(() => spawns.length === 1)
    expect(child.writes).toEqual([])
    child.stdout.emit('data', Buffer.from('READY\r\n'))
    await first

    expect(spawns).toHaveLength(1)
    expect(spawns[0]).toMatchObject({
      file: 'python.exe',
      args: ['cursor.py'],
      options: {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: false,
        env: { ECHOFLOW_COMPUTER_USE_INPUT_TAG: '1234' },
      },
    })
    expect(JSON.parse(child.writes[0])).toEqual({
      command: 'click',
      payload: { x: 40, y: 50, pid: 91 },
      targetPid: 91,
    })
    child.stderr.emit('data', Buffer.from('diagnostic fixture'))

    await showCursorBadge('move_mouse', { x: 60, y: 70 }, deps)
    expect(spawns).toHaveLength(1)
    expect(JSON.parse(child.writes[1])).toEqual({
      command: 'move_mouse',
      payload: { x: 60, y: 70 },
    })
    expect(__cursorBadgeIsRunning()).toBe(true)
  })

  test('clears exited children and contains stdin write failures', async () => {
    const child = new CursorBadgeChild()
    let spawned = false
    const starting = showCursorBadge('move_mouse', { x: 3, y: 4 }, dependencies(() => {
      spawned = true
      return child
    }))
    await waitForSpawn(() => spawned)
    child.stdout.emit('data', Buffer.from('READY\n'))
    await starting

    child.stdin.write = () => { throw new Error('closed pipe') }
    await expect(showCursorBadge(
      'move_mouse',
      { x: 5, y: 6 },
      dependencies(() => { throw new Error('must reuse child') }),
    )).resolves.toBeUndefined()
    expect(__cursorBadgeIsRunning()).toBe(true)

    child.emit('exit', 0, null)
    expect(__cursorBadgeIsRunning()).toBe(false)
  })

  test('turn cleanup closes stdin and terminates the tracked child', async () => {
    const child = new CursorBadgeChild()
    let spawned = false
    const running = showCursorBadge('scroll', { x: 10, y: 20 }, dependencies(() => {
      spawned = true
      return child
    }))
    await waitForSpawn(() => spawned)
    child.stdout.emit('data', Buffer.from('READY\n'))
    await running

    hideCursorBadge()

    expect(child.stdin.writableEnded).toBe(true)
    expect(child.killed).toBe(true)
    expect(__cursorBadgeIsRunning()).toBe(false)
  })

  test('process errors and spawn failures fail open without dispatching input twice', async () => {
    const child = new CursorBadgeChild()
    let spawned = false
    const starting = showCursorBadge('click', { x: 1, y: 2 }, dependencies(() => {
      spawned = true
      return child
    }))
    await waitForSpawn(() => spawned)
    child.emit('error', new Error('overlay unavailable'))
    await expect(starting).resolves.toBeUndefined()
    expect(child.writes).toEqual([])
    expect(__cursorBadgeIsRunning()).toBe(false)

    await expect(showCursorBadge('click', {}, dependencies(() => {
      throw new Error('spawn refused')
    }))).resolves.toBeUndefined()
    expect(__cursorBadgeIsRunning()).toBe(false)
  })

  test('non-Windows callers do not bootstrap or spawn the Windows overlay', async () => {
    let bootstrapped = false
    const deps = {
      ...dependencies(() => { throw new Error('must not spawn') }),
      platform: 'darwin' as const,
      bootstrap: async () => { bootstrapped = true },
    }

    await showCursorBadge('click', { x: 1, y: 2 }, deps)

    expect(bootstrapped).toBe(false)
    expect(__cursorBadgeIsRunning()).toBe(false)
  })
})

describe('Windows helper and virtual cursor join', () => {
  test('makes the overlay ready before dispatching an injecting command', async () => {
    const order: string[] = []
    const result = await callHelper<boolean>('click', { x: 8, y: 9 }, {
      platform: 'win32',
      showCursorBadge: async (command, payload) => {
        order.push(`overlay:${command}:${payload.x},${payload.y}`)
      },
      callPy: async (command, payload) => {
        expect(command).toBe('click')
        expect(payload).toEqual({ x: 8, y: 9 })
        order.push('input')
        return true
      },
    })

    expect(result).toBe(true)
    expect(order).toEqual(['overlay:click:8,9', 'input'])
  })

  test('does not start the overlay for a read-only Windows command', async () => {
    let overlayCalls = 0
    const screenshot: ScreenshotResult = {
      base64: '/9j/2Q==',
      width: 800,
      height: 600,
      displayWidth: 1600,
      displayHeight: 1200,
      displayId: 2,
      originX: -1600,
      originY: 0,
    }
    const result = await callHelper<ScreenshotResult>('screenshot', {
      displayId: 2, targetWidth: 800, targetHeight: 600,
    }, {
      platform: 'win32',
      showCursorBadge: () => { overlayCalls++ },
      callPy: async (command, payload) => {
        expect(command).toBe('screenshot')
        expect(payload).toEqual({ displayId: 2, targetWidth: 800, targetHeight: 600 })
        return screenshot
      },
    })
    expect(overlayCalls).toBe(0)
    expect(result).toEqual(screenshot)
  })
})
