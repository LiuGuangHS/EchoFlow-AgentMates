// @vitest-environment node
import childProcess from 'node:child_process'
import { once } from 'node:events'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { relaunchAppImage } from './appImageUpdate'

describe.skipIf(process.platform !== 'linux')('AppImage restart after desktop shutdown', () => {
  const homes: string[] = []

  afterEach(() => {
    vi.restoreAllMocks()
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  })

  function fixture() {
    const home = mkdtempSync(join(tmpdir(), 'appimage-relaunch-'))
    homes.push(home)
    const image = join(home, 'My Desktop $.AppImage')
    const result = join(home, 'result')
    writeFileSync(image, `#!/bin/bash
[[ ! -e /proc/self/fd/4 ]] || exit 5
printf '%s\\n' "$@" > "$1"
`, { mode: 0o700 })
    return { home, image, result }
  }

  it.each(['unchanged', 'modified', 'submillisecond write', 'replaced', 'symlink'])('waits for exit, releases old files and rechecks the image (%s)', async mode => {
    const { home, image, result } = fixture()
    const handle = openSync(join(home, 'old profile'), 'w')
    const spawn = childProcess.spawn
    const originalOptions = process.env.SHELLOPTS
    if (mode === 'unchanged') process.env.SHELLOPTS = 'errexit:noglob'
    let waiter: childProcess.ChildProcess | undefined
    // Add a non-close-on-exec descriptor like the 0.7.7 Electron updater.
    vi.spyOn(childProcess, 'spawn').mockImplementation((command, args, options) => {
      if (!Array.isArray(options.stdio)) throw new Error('Missing relaunch descriptors')
      waiter = spawn(command, args, { ...options, stdio: [...options.stdio, handle] })
      return waiter
    })
    const args = [result, '--user-data-dir=My folder', 'literal $1 *', '']
    try {
      if (mode === 'submillisecond write') utimesSync(image, 1650000000, 1650000000)
      relaunchAppImage(image, args)
      expect(waiter?.pid).toBeDefined()
      expect(existsSync(result)).toBe(false)
      const moved = image + '.saved'
      if (mode === 'modified') writeFileSync(image, '# added while closing\n', { flag: 'a' })
      if (mode === 'submillisecond write') {
        writeFileSync(image, readFileSync(image, 'utf8').replace('exit 5', 'exit 6'))
        utimesSync(image, 1650000000, 1650000000.0005)
      }
      if (mode === 'symlink' || mode === 'replaced') renameSync(image, moved)
      if (mode === 'symlink') symlinkSync(moved, image)
      if (mode === 'replaced') writeFileSync(image, readFileSync(moved), { mode: 0o700 })
      const exited = once(waiter!, 'exit')
      waiter!.ref()
      waiter!.stdin!.end()
      const [code] = await exited
      if (mode === 'unchanged') {
        expect(code).toBe(0)
        expect(readFileSync(result, 'utf8')).toBe(args.join('\n') + '\n')
      } else {
        expect(code).toBe(1)
        expect(existsSync(result)).toBe(false)
      }
    } finally {
      if (originalOptions === undefined) delete process.env.SHELLOPTS
      else process.env.SHELLOPTS = originalOptions
      closeSync(handle)
      if (waiter && waiter.exitCode === null) waiter.kill()
    }
  })

  it.each(['current', 'previous'])('waits for the %s AppImage mount to release its files', async which => {
    const { home, image, result } = fixture()
    const current = join(home, '.mount_Current $1')
    const previous = join(home, '.mount_Previous *')
    const held = which === 'current' ? current : previous
    mkdirSync(held)
    const appRun = join(held, 'AppRun')
    writeFileSync(appRun, '')
    const spawn = childProcess.spawn
    let waiter: childProcess.ChildProcess | undefined
    vi.spyOn(childProcess, 'spawn').mockImplementation((command, args, options) => {
      waiter = spawn(command, args, { ...options, env: { ...options.env, APPDIR: current } })
      return waiter
    })
    try {
      relaunchAppImage(image, [result, 'keep $3'], previous)
      const exited = once(waiter!, 'exit')
      waiter!.ref()
      waiter!.stdin!.end()
      await delay(150)
      expect(existsSync(result)).toBe(false)
      expect(waiter!.exitCode).toBeNull()
      rmSync(appRun)
      expect((await exited)[0]).toBe(0)
      expect(readFileSync(result, 'utf8')).toBe(result + '\nkeep $3\n')
    } finally {
      if (waiter && waiter.exitCode === null) waiter.kill()
    }
  })

  it('rejects a missing or non-executable installer before scheduling a restart', () => {
    const { image, result } = fixture()
    expect(() => relaunchAppImage('relative.AppImage', [])).toThrow()
    expect(() => relaunchAppImage(result, [])).toThrow()
    writeFileSync(result, 'incomplete', { mode: 0o600 })
    expect(() => relaunchAppImage(result, [])).toThrow()
    expect(existsSync(image)).toBe(true)
  })
})
