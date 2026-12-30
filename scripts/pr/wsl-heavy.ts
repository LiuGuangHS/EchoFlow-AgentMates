#!/usr/bin/env bun

import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { release } from 'node:os'

function signalGroup(pid: number, signal: NodeJS.Signals | 0) {
  try {
    process.kill(-pid, signal)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    return false
  }
}

async function run(command: string[], stdin: number | 'inherit' = 'inherit', detached = false) {
  const child = Bun.spawn(command, { stdin, stdout: 'inherit', stderr: 'inherit', env: process.env, detached })
  let cancelled = false
  function cancel(signal: 'SIGINT' | 'SIGTERM') {
    cancelled = true
    if (detached) signalGroup(child.pid, signal)
    else child.kill(signal)
  }
  const interrupt = () => cancel('SIGINT')
  const terminate = () => cancel('SIGTERM')
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  try {
    const status = await child.exited
    if (cancelled && detached) {
      // A shell can exit before its workers finish handling the signal. Keep the slot until they stop.
      for (let i = 0; i < 100; i++) {
        if (!signalGroup(child.pid, 0)) return status
        await Bun.sleep(20)
      }
      signalGroup(child.pid, 'SIGKILL')
    }
    return status
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
  }
}

// Local tools set CI=1 for offline and non-interactive runs, including Expo.
export function wslLockPath(kernel = release(), env: NodeJS.ProcessEnv = process.env) {
  if (process.platform !== 'linux' || !/microsoft|wsl/i.test(kernel) || env.GITHUB_ACTIONS === 'true') return
  return `/tmp/echoflow-agentmates-heavy-${process.getuid!()}.lock`
}

// Only inspect ancestry on contention. A sandbox may scrub the marker or inherit a reused PID.
function inheritedSlot(fd: number) {
  const slot = fstatSync(fd)
  let pid = process.pid
  while (pid > 1) {
    const dir = `/proc/${pid}`
    try {
      for (const file of readdirSync(dir + '/fd')) {
        const info = statSync(dir + '/fd/' + file, { throwIfNoEntry: false })
        if (info?.dev === slot.dev && info.ino === slot.ino &&
            /^lock:.*\bFLOCK\b.*\bWRITE\b/m.test(readFileSync(dir + '/fdinfo/' + file, 'utf8'))) return true
      }
      pid = Number(readFileSync(dir + '/status', 'utf8').match(/^PPid:\s+(\d+)/m)?.[1])
    } catch {
      // An inaccessible parent cannot authorize bypassing the queue.
      return false
    }
  }
  return false
}

export async function withWslSlot(task: () => number | void | Promise<number>, lock = wslLockPath()): Promise<number> {
  async function runTask() {
    const status = await task()
    return typeof status === 'number' ? status : 0
  }
  if (!lock) return runTask()
  const owner = process.env.ECHOFLOW_WSL_HEAVY_PID

  // Keep the shared file description in this process. A nested execve can close the child's copy.
  const fd = openSync(lock, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
  try {
    const flock = '/usr/bin/flock'
    let status = await run([flock, '--nonblock', '0'], fd)
    if (status === 1 && inheritedSlot(fd)) return await runTask()
    if (status === 1) {
      const waiting = run([flock, '0'], fd)
      console.error('[wsl:heavy] Waiting for another WSL check. Press Ctrl+C to cancel.')
      status = await waiting
    }
    if (status !== 0) return status
    process.env.ECHOFLOW_WSL_HEAVY_PID = String(process.pid)
    return await runTask()
  } finally {
    if (owner === undefined) delete process.env.ECHOFLOW_WSL_HEAVY_PID
    else process.env.ECHOFLOW_WSL_HEAVY_PID = owner
    closeSync(fd)
  }
}

export async function runHeavy(command: string[], lock = wslLockPath()) {
  if (!command.length) {
    console.error('Usage: bun run wsl:heavy <command> [args...]')
    return 2
  }

  const executable = Bun.which(command[0])
  if (!executable) {
    console.error(`[wsl:heavy] Command not found: ${command[0]}`)
    return 127
  }

  const preview = command[1] === 'run' && command[2] === 'scripts/quality-gate/index.ts' &&
    (command.includes('--dry-run') || command.includes('--list-providers'))
  if (!lock || preview) {
    if (process.platform !== 'win32' && process.execve) process.execve(executable, command, process.env)
    return run(command)
  }
  return withWslSlot(() => run(command, 'inherit', process.env.ECHOFLOW_WSL_HEAVY_PID === String(process.pid)), lock)
}

if (import.meta.main) process.exitCode = await runHeavy(process.argv.slice(2))
