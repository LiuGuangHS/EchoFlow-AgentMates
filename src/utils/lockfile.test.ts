import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withJsonFileLease } from '../server/services/recoverableJsonFile.js'
import { lock, lockDirectoryGuard, lockSync } from './lockfile.js'

// Limit each one-shot spy to the filesystem overload used by the lock.
const nativeFs: {
  lstatSync(path: fs.PathLike, options: { bigint: true }): fs.BigIntStats
  mkdir(path: fs.PathLike, done: fs.NoParamCallback): void
} = fs

let root: string
let file: string
let directory: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'directory-lease-'))
  file = join(root, 'settings.json')
  directory = file + '.lock'
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

function replaceDirectory() {
  const time = statSync(directory).mtime
  renameSync(directory, directory + '.retired')
  mkdirSync(directory)
  utimesSync(directory, time, time)
}

test('a filesystem completion delayed beyond stale takeover cannot adopt the new directory', async () => {
  const first = lockDirectoryGuard(directory)
  const second = lockDirectoryGuard(directory)
  const stat = fs.lstatSync
  const clock = spyOn(Date, 'now')
  let releaseSecond: (() => void) | undefined
  // Suspend between the mkdir syscall and the first chance to identify its result.
  const pause = spyOn(nativeFs, 'lstatSync').mockImplementationOnce((path, options) => {
    clock.mockReturnValue(Date.now() + 11_000)
    releaseSecond = lockSync(file + '.second', { realpath: false, lockfilePath: directory, fs: second.fs })
    second.claim()
    return stat(path, options)
  })
  try {
    const pending = lock(file, { realpath: false, lockfilePath: directory, fs: first.fs })
      .then(async release => {
        try { first.claim() } finally { await release() }
      })
    await expect(pending).rejects.toThrow()
    expect(releaseSecond).toBeDefined()
    expect(second.inspect().isDirectory()).toBe(true)
  } finally {
    pause.mockRestore()
    clock.mockRestore()
    releaseSecond?.()
  }
  expect(readdirSync(root)).toEqual([])
})

test('the first writer cannot adopt a directory reclaimed while its native mkdir callback waits', async () => {
  const guard = lockDirectoryGuard(directory)
  const mkdir = fs.mkdir
  let release: (() => void) | undefined
  function takeOver() {
    if (release) return
    utimesSync(directory, 1, 1)
    release = lockSync(file + '.successor', { realpath: false, lockfilePath: directory })
  }
  // Pause as soon as the create completes, before notifying proper-lockfile.
  const pause = spyOn(nativeFs, 'mkdir').mockImplementationOnce((path, done) => {
    mkdir(path, error => {
      if (!error) takeOver()
      done(error)
    })
  })
  try {
    const first = lock(file, {
      realpath: false, lockfilePath: directory,
      fs: {
        ...guard.fs,
        mkdir(path: string, done: (error: unknown) => void) {
          guard.fs.mkdir(path, error => {
            if (!error) takeOver()
            done(error)
          })
        },
      },
    }).then(async unlock => {
      try { guard.claim() } finally { await unlock() }
    })
    await expect(first).rejects.toThrow()
    expect(release).toBeDefined()
    expect(existsSync(directory)).toBe(true)
  } finally {
    pause.mockRestore()
    release?.()
  }
})

test('a delayed mkdir acknowledgement cannot renew, claim or release a successor JSON lease', async () => {
  const guard = lockDirectoryGuard(directory)
  const created = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const first = lock(file + '.first', {
    realpath: false, lockfilePath: directory,
    fs: {
      ...guard.fs,
      mkdir(path: string, done: (error: unknown) => void) {
        guard.fs.mkdir(path, error => {
          if (error) return done(error)
          created.resolve()
          void resume.promise.then(() => done(null))
        })
      },
    },
  }).then(async release => {
    try { guard.claim() } finally { await release() }
  })
  try {
    await Promise.race([created.promise, first])
    utimesSync(directory, 1, 1)
    await withJsonFileLease(file, async () => {
      const time = new Date(Date.now() - 1000)
      utimesSync(directory, time, time)
      const before = statSync(directory, { bigint: true })
      resume.resolve()
      await expect(first).rejects.toThrow()
      const after = statSync(directory, { bigint: true })
      expect(after.ino).toBe(before.ino)
      expect(after.mtimeNs).toBe(before.mtimeNs)
    })
  } finally {
    resume.resolve()
    await Promise.allSettled([first])
  }
  expect(readdirSync(root)).toEqual([])
})

test.each(['renewed', 'replaced'])('stale cleanup rechecks a %s directory before taking over', change => {
  mkdirSync(directory)
  utimesSync(directory, 1, 1)
  const guard = lockDirectoryGuard(directory)
  let observed = false
  const fs = {
    ...guard.fs,
    statSync() {
      const current = guard.fs.statSync()
      if (!observed) {
        observed = true
        if (change === 'renewed') utimesSync(directory, new Date(), new Date())
        else replaceDirectory()
      }
      return current
    },
  }
  expect(() => {
    const release = lockSync(file, { realpath: false, lockfilePath: directory, fs })
    try { guard.claim() } finally { release() }
  }).toThrow()
  expect(observed).toBe(true)
  expect(existsSync(directory)).toBe(true)
})

test('a failed initial timestamp probe only removes the directory it created', () => {
  for (const replaced of [false, true]) {
    const guard = lockDirectoryGuard(directory)
    const fs = {
      ...guard.fs,
      utimesSync() {
        if (replaced) replaceDirectory()
        throw new Error('fixture timestamp failure')
      },
    }
    expect(() => lockSync(file, { realpath: false, lockfilePath: directory, fs })).toThrow('fixture timestamp failure')
    expect(existsSync(directory)).toBe(replaced)
  }
})

test('a replacement between the first timestamp probe and claim invalidates the original lock', async () => {
  const guard = lockDirectoryGuard(directory)
  const release = await lock(file, { realpath: false, lockfilePath: directory, fs: guard.fs })
  try {
    replaceDirectory()
    expect(() => guard.claim()).toThrow()
  } finally { await release() }
  expect(existsSync(directory)).toBe(true)
})

test('the first renewal detects a successor even with the same timestamp', async () => {
  const guard = lockDirectoryGuard(directory)
  const lost = Promise.withResolvers<Error>()
  const release = await lock(file, {
    realpath: false, lockfilePath: directory, fs: guard.fs,
    stale: 2000, update: 1000, onCompromised: lost.resolve,
  })
  const timeout = setTimeout(() => lost.reject(new Error('renewal did not run')), 4000)
  try {
    guard.claim()
    replaceDirectory()
    const before = statSync(directory, { bigint: true })
    expect(await lost.promise).toMatchObject({ code: 'ECOMPROMISED' })
    expect(statSync(directory, { bigint: true }).mtimeNs).toBe(before.mtimeNs)
  } finally {
    clearTimeout(timeout)
    await release().catch(error => {
      if (error.code !== 'ERELEASED') throw error
    })
  }
  expect(existsSync(directory)).toBe(true)
}, 6000)

test.each([false, true])('exit before claim removes only the acquired directory (replaced=%j)', replaced => {
  const child = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '--eval', `
    import { mkdirSync, renameSync } from 'node:fs'
    import { lockDirectoryGuard, lockSync } from './src/utils/lockfile.ts'
    const file = process.env.FIXTURE_LOCK
    const lockfilePath = file + '.lock'
    const guard = lockDirectoryGuard(lockfilePath)
    lockSync(file, { realpath: false, lockfilePath, fs: guard.fs })
    if (${replaced}) {
      renameSync(lockfilePath, lockfilePath + '.retired')
      mkdirSync(lockfilePath)
    }
    process.exit(0)
  `], {
    cwd: join(import.meta.dir, '../..'), timeout: 4000,
    env: { HOME: root, CLAUDE_CONFIG_DIR: root, FIXTURE_LOCK: file },
  })
  expect(child.exitCode, child.stderr.toString()).toBe(0)
  expect(existsSync(directory)).toBe(replaced)
})
