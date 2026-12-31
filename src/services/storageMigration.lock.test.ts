import { afterEach, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { copyFileSync, renameSync } from 'node:fs'
import fs from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as configRoot from '../utils/echoFlowConfigRoot'
import { acquireStorageWriter, executeStorageMigration, recoverStorageMigration, regularIdentity } from './storageMigration'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true })
})

async function fixture() {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'migration-lock-'))
  roots.push(root)
  const binding = configRoot.resolveStorageBinding({ env: {}, roots: [join(root, 'profile')] })
  const directory = join(binding.internalDir, 'migrations')
  const lock = join(directory, 'lock.json')
  const writers = join(directory, 'writers')
  let checks = 0
  const hooks = { assertQuiescent: async () => { checks++ }, platform: 'linux' as const }
  const migrate = () => executeStorageMigration({ binding, hooks, sources: [] })
  expect((await recoverStorageMigration(binding, hooks)).state).toBe('ready')
  await fs.mkdir(writers, { recursive: true })
  return { root, binding, lock, writers, hooks, migrate, checks: () => checks }
}

for (const kind of ['lock', 'writer'] as const) {
  test.each(['empty', 'truncated', 'same bytes', 'other owner'] as const)(
    `${kind} creation preserves interrupted or replaced receipts: %s`, async fault => {
      const f = await fixture()
      const interrupted = fault === 'empty' || fault === 'truncated'
      const prefix = fault === 'empty' ? '' : '{"version":1,"host":'
      let receipt = ''
      let expected = prefix
      const open = fs.open
      const spy = spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
        const handle = await open(file, flags, mode)
        if (flags !== 'wx' || typeof file !== 'string' ||
          (kind === 'lock' ? file !== f.lock : dirname(file) !== f.writers)) return handle
        receipt = file
        if (interrupted) {
          const write = handle.writeFile.bind(handle)
          handle.writeFile = async () => {
            if (prefix) await write(prefix)
            throw new Error('interrupted receipt write')
          }
        } else {
          const close = handle.close.bind(handle)
          handle.close = async () => {
            await close()
            const bytes = await fs.readFile(file, 'utf8')
            expected = fault === 'same bytes' ? bytes : JSON.stringify({ ...JSON.parse(bytes), token: randomUUID() })
            if (fault === 'same bytes') await fs.rename(file, join(f.root, 'created'))
            await fs.writeFile(file, expected, { mode: 0o600 })
          }
        }
        return handle
      })
      try {
        const reason = interrupted ? 'interrupted receipt write' : 'identity or bytes changed'
        if (kind === 'writer') {
          await expect(acquireStorageWriter(f.binding)).rejects.toThrow(reason)
        } else {
          const result = await f.migrate()
          expect(result.state).toBe('blocked')
          expect(result.issues.join(' ')).toContain(reason)
        }
      } finally { spy.mockRestore() }
      expect(receipt).not.toBe('')
      expect(await fs.readFile(receipt, 'utf8')).toBe(expected)
      const original = await regularIdentity(receipt)
      if (kind === 'lock') {
        await expect(acquireStorageWriter(f.binding)).rejects.toThrow()
        expect((await recoverStorageMigration(f.binding, f.hooks)).state).toBe('blocked')
      }
      expect((await f.migrate()).state).toBe('blocked')
      expect(await regularIdentity(receipt)).toEqual(original)
      expect(f.checks()).toBe(0)
    },
  )

  test(`${kind} needs unambiguous identity and a confirmed process exit`, async () => {
    const f = await fixture()
    const pid = 4242
    const receipt = kind === 'lock' ? f.lock : join(f.writers, `${pid}-${randomUUID()}.json`)
    const raw = JSON.stringify({ version: 1, host: hostname(), pid, token: 'fixture' })
    const probe = spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('fixture process exited'), { code: 'ESRCH' })
    })
    try {
      for (const bytes of [
        Buffer.from(`{"pid":${process.pid},${raw.slice(1)}`),
        Buffer.from(raw.replace('"pid":4242', '"pid":4242.00000000000001')),
        Buffer.from(raw.replace('"version":1', '"version":1.0000000000000001')),
        Buffer.from(raw.replace('fixture', '\xff'), 'latin1'),
        Buffer.from(raw.replace('fixture', '')),
        Buffer.from(JSON.stringify({ ...JSON.parse(raw), host: hostname() + '-other' })),
      ]) {
        await fs.writeFile(receipt, bytes)
        expect((await f.migrate()).state).toBe('blocked')
        expect(await fs.readFile(receipt)).toEqual(bytes)
      }
      expect(probe).not.toHaveBeenCalled()
      await fs.writeFile(receipt, raw)
      probe.mockImplementationOnce(() => { throw Object.assign(new Error('inaccessible'), { code: 'EPERM' }) })
      expect((await f.migrate()).state).toBe('blocked')
      expect(await fs.readFile(receipt, 'utf8')).toBe(raw)
      probe.mockReturnValueOnce(true)
      expect((await f.migrate()).state).toBe('blocked')
      expect(await fs.readFile(receipt, 'utf8')).toBe(raw)
      expect((await f.migrate()).state).toBe('ready')
      expect(probe).toHaveBeenCalledTimes(3)
      expect(probe).toHaveBeenCalledWith(pid, 0)
      expect(await fs.exists(receipt)).toBe(false)
      expect(f.checks()).toBe(1)
    } finally { probe.mockRestore() }
  })

  test(`${kind} cannot transfer a stopped PID check to a replacement receipt`, async () => {
    const f = await fixture()
    const pid = 4242
    const receipt = kind === 'lock' ? f.lock : join(f.writers, `${pid}-${randomUUID()}.json`)
    const previous = join(f.root, 'previous')
    const bytes = JSON.stringify({ version: 1, host: hostname(), pid, token: 'fixture' })
    await fs.writeFile(receipt, bytes)
    const probe = spyOn(process, 'kill').mockImplementation(() => {
      renameSync(receipt, previous)
      copyFileSync(previous, receipt)
      throw Object.assign(new Error('fixture process exited'), { code: 'ESRCH' })
    })
    try {
      const result = await f.migrate()
      expect(result.state).toBe('blocked')
      expect(result.issues.join(' ')).toContain('identity or bytes changed')
      expect(probe).toHaveBeenCalledWith(pid, 0)
      expect(await fs.readFile(receipt, 'utf8')).toBe(bytes)
      expect(f.checks()).toBe(0)
    } finally { probe.mockRestore() }
  })
}

test('writer admission rechecks its own registration after final root verification', async () => {
  const f = await fixture()
  const verify = configRoot.ensureEchoFlowConfigRoot
  const spy = spyOn(configRoot, 'ensureEchoFlowConfigRoot').mockImplementation(async root => {
    await verify(root)
    const [name] = await fs.readdir(f.writers)
    if (!name) throw new Error('Missing writer registration')
    const file = join(f.writers, name)
    const original = join(f.root, 'registered')
    await fs.rename(file, original)
    await fs.copyFile(original, file)
  })
  try {
    await expect(acquireStorageWriter(f.binding)).rejects.toThrow('identity or bytes changed')
    const names = await fs.readdir(f.writers)
    expect(names).toHaveLength(1)
    const [name] = names
    if (!name) throw new Error('Missing replacement registration')
    expect(await fs.readFile(join(f.writers, name))).toEqual(await fs.readFile(join(f.root, 'registered')))
  } finally { spy.mockRestore() }
})
