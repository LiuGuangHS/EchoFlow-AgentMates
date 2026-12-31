// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { copyFileSync, renameSync } from 'node:fs'
import fs from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { prepareStorageMigration, regularIdentity } from '../../../src/services/storageMigration'
import { buildEchoFlowOwnershipMarker, resolveStorageBinding } from '../../../src/utils/echoFlowConfigRoot'
import { armDesktopMove, desktopMovePreview, lockDesktopMoveSource } from './desktopStorageMove'
import { initializeDesktopStorage } from './desktopStorageStartup'

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true })
})

async function fixture() {
  const home = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'desktop-move-lock-'))
  roots.push(home)
  const source = join(home, 'source')
  const directory = join(source, 'echoflow-code', 'migrations')
  const writers = join(directory, 'writers')
  await fs.mkdir(writers, { recursive: true })
  const pid = 4242
  const writer = join(writers, `${pid}-${randomUUID()}.json`)
  const receipt = JSON.stringify({ version: 1, host: hostname(), pid, token: randomUUID() })
  return { home, source, lock: join(directory, 'lock.json'), writer, receipt, pid }
}

function exited(): never {
  throw Object.assign(new Error('fixture process exited'), { code: 'ESRCH' })
}

for (const kind of ['lock', 'writer'] as const) {
  it.each(['empty token', 'blank token', 'duplicate pid', 'rounded pid', 'invalid UTF-8'] as const)(
    `preserves a pending desktop move with an invalid source ${kind}: %s`, async fault => {
      const f = await fixture()
      const original = join(f.source, 'saved.txt')
      await fs.writeFile(join(f.source, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
      await fs.writeFile(original, 'original')
      const binding = resolveStorageBinding({ env: {}, roots: [join(f.home, 'target')] })
      const sources = [{ directory: f.source, markerRoot: f.source }]
      const plan = await prepareStorageMigration({ binding, sources })
      const move = await armDesktopMove(await desktopMovePreview(plan), randomUUID(), { desktop: true })
      const request = join(f.source, 'echoflow-code', 'storage-handoffs', `${move.id}.json`)
      const pending = await regularIdentity(request)
      const bytes = {
        'empty token': f.receipt.replace(/"token":"[^"]+"/, '"token":""'),
        'blank token': f.receipt.replace(/"token":"[^"]+"/, '"token":"  "'),
        'duplicate pid': `{"pid":${process.pid},${f.receipt.slice(1)}`,
        'rounded pid': f.receipt.replace('"pid":4242', '"pid":4242.00000000000001'),
        'invalid UTF-8': Buffer.from(f.receipt.replace(/"token":"[^"]+"/, '"token":"\xff"'), 'latin1'),
      }[fault]
      const file = f[kind]
      await fs.writeFile(file, bytes)
      const before = await regularIdentity(file)
      const probe = vi.spyOn(process, 'kill').mockImplementation(exited)
      const validate = vi.fn(async () => {})
      const start = () => initializeDesktopStorage(
        { binding, sources: [], issues: [], move },
        { platform: 'linux', assertQuiescent: async () => {} },
        validate,
      )

      await expect(start()).rejects.toThrow('Unknown storage process receipt')
      expect(probe).not.toHaveBeenCalled()
      expect(validate).not.toHaveBeenCalled()
      expect(await regularIdentity(file)).toEqual(before)
      expect(await regularIdentity(request)).toEqual(pending)
      expect(await fs.readFile(original, 'utf8')).toBe('original')
      expect(await fs.readdir(binding.root)).toEqual([])
    },
  )
}

it('renews a stopped v0.8.0 lock and preserves the independent writer registration until cleanup', async () => {
  const f = await fixture()
  await fs.writeFile(f.lock, f.receipt)
  const writer = JSON.stringify({ version: 1, host: hostname(), pid: f.pid, token: randomUUID() })
  await fs.writeFile(f.writer, writer)
  const probe = vi.spyOn(process, 'kill').mockImplementation(exited)
  const assertHeld = await lockDesktopMoveSource(f.source)
  expect(probe).toHaveBeenCalledTimes(2)
  expect(probe).toHaveBeenCalledWith(f.pid, 0)
  expect(await fs.readFile(f.writer, 'utf8')).toBe(writer)
  expect(JSON.parse(await fs.readFile(f.lock, 'utf8'))).toMatchObject({ version: 1, host: hostname(), pid: process.pid })
  await assertHeld()
  await fs.rename(f.lock, join(f.home, 'previous'))
  await fs.writeFile(f.lock, f.receipt)
  await expect(assertHeld()).rejects.toThrow()
})

it('preserves a writer whose filename and receipt disagree before probing its PID', async () => {
  const f = await fixture()
  const bytes = JSON.stringify({ version: 1, host: hostname(), pid: f.pid + 1, token: randomUUID() })
  await fs.writeFile(f.writer, bytes)
  const probe = vi.spyOn(process, 'kill').mockImplementation(exited)
  await expect(lockDesktopMoveSource(f.source)).rejects.toThrow('Unknown storage process receipt')
  expect(probe).not.toHaveBeenCalled()
  expect(await fs.readFile(f.writer, 'utf8')).toBe(bytes)
})

it('requires proof of exit even for an unowned lock with the current PID', async () => {
  const f = await fixture()
  const bytes = JSON.stringify({ version: 1, host: hostname(), pid: process.pid, token: 'legacy' })
  await fs.writeFile(f.lock, bytes)
  const probe = vi.spyOn(process, 'kill').mockReturnValue(true)
  await expect(lockDesktopMoveSource(f.source)).rejects.toThrow('Active storage writer')
  probe.mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) })
  await expect(lockDesktopMoveSource(f.source)).rejects.toMatchObject({ code: 'EPERM' })
  expect(await fs.readFile(f.lock, 'utf8')).toBe(bytes)
})

it('never renews a byte-identical replacement after probing a stopped PID', async () => {
  const f = await fixture()
  await fs.writeFile(f.lock, f.receipt)
  const previous = join(f.home, 'previous')
  vi.spyOn(process, 'kill').mockImplementation(() => {
    renameSync(f.lock, previous)
    copyFileSync(previous, f.lock)
    return exited()
  })
  await expect(lockDesktopMoveSource(f.source)).rejects.toThrow('identity or bytes changed')
  expect(await fs.readFile(f.lock, 'utf8')).toBe(f.receipt)
})

it('rejects a lock swapped during writer checks and preserves its replacement on retry', async () => {
  const f = await fixture()
  await fs.writeFile(f.writer, f.receipt)
  const previous = join(f.home, 'previous')
  vi.spyOn(process, 'kill').mockImplementation(() => {
    renameSync(f.lock, previous)
    copyFileSync(previous, f.lock)
    return exited()
  })
  await expect(lockDesktopMoveSource(f.source)).rejects.toThrow('identity or bytes changed')
  const replacement = await regularIdentity(f.lock)
  await expect(lockDesktopMoveSource(f.source)).rejects.toThrow('identity or bytes changed')
  expect(await regularIdentity(f.lock)).toEqual(replacement)
})
