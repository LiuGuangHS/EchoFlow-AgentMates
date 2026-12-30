import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { renameSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { createServerTestSandbox, removeTestSandbox } from '../../../scripts/pr/test-environment.js'
import { parseStoredJson, preserveStoredNumber } from '../../utils/jsonRead.js'
import { getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import { commitProviderSettings, recoverProviderSettings } from './providerSettingsCommit.js'
import { publishJsonFile, readOptionalBytes, withJsonFileLease } from './recoverableJsonFile.js'

const original = Buffer.from('{"model":"before","future":9007199254740993}\n')
const selected = { model: 'selected' }
const published = Buffer.from(JSON.stringify(selected, null, 2) + '\n')
const indexContents = Buffer.from('{"providers":[],"activeId":null}\n')
const veto = new Error('fixture index veto')
let root: string
let settings: string
let target: string
let index: string
let pending: string

beforeEach(async () => {
  root = await createServerTestSandbox()
  settings = join(root, 'settings.json')
  target = join(root, 'shared.json')
  const directory = getEchoFlowInternalDir(root)
  await fs.mkdir(directory)
  index = join(directory, 'providers.json')
  pending = index + '.pending'
})

afterEach(() => removeTestSandbox(root, 'provider settings rollback'))

async function commit(beforePublish?: () => void, value: unknown = selected) {
  return withJsonFileLease(index, () => withJsonFileLease(settings, async () => {
    const previous = await readOptionalBytes(settings)
    await publishJsonFile(settings, previous, value, update => commitProviderSettings(root, {
      filePath: index, previous: undefined, contents: indexContents, beforePublish,
    }, undefined, update))
  }))
}

async function expectClean() {
  expect(await fs.exists(pending)).toBe(false)
  for (const folder of [root, getEchoFlowInternalDir(root)]) {
    expect((await fs.readdir(folder)).filter(name => name.endsWith('.lock') || name.includes('.tmp.'))).toEqual([])
  }
}

describe.skipIf(process.platform === 'win32')('provider rollback through a relative settings link', () => {
  beforeEach(async () => {
    await fs.symlink('shared.json', settings)
  })

  test.each(['missing', 'present'])('restores the original target and supports an explicit retry (%s)', async state => {
    const existing = state === 'present'
    if (existing) {
      await fs.writeFile(target, original)
      await fs.chmod(target, 0o640)
    }
    const alias = await fs.lstat(settings, { bigint: true })
    await expect(commit(() => { throw veto })).rejects.toBe(veto)
    expect(await fs.exists(index)).toBe(false)
    expect((await fs.lstat(settings, { bigint: true })).ino).toBe(alias.ino)
    expect(await fs.readlink(settings)).toBe('shared.json')
    expect(await readOptionalBytes(target)).toEqual(existing ? original : undefined)
    if (existing) expect((await fs.stat(target)).mode & 0o777).toBe(0o640)
    await expectClean()
    await commit()
    expect(await fs.readFile(index)).toEqual(indexContents)
    expect(await fs.readFile(target)).toEqual(published)
    expect(await fs.readlink(settings)).toBe('shared.json')
    expect((await fs.stat(target)).mode & 0o777).toBe(existing ? 0o640 : 0o600)
    await expectClean()
  })

  test('a byte-only legacy receipt cannot delete through a replacement link', async () => {
    await fs.writeFile(target, published)
    await fs.writeFile(pending, JSON.stringify({
      version: 1, beforeIndex: null, afterIndex: 'a'.repeat(64),
      user: { before: null, beforeHash: null, afterHash: createHash('sha256').update(published).digest('hex') },
    }))
    await expect(recoverProviderSettings(root)).rejects.toMatchObject({ statusCode: 409 })
    expect(await fs.readlink(settings)).toBe('shared.json')
    expect(await fs.readFile(target)).toEqual(published)
    expect(await fs.exists(pending)).toBe(true)
  })

  test('a redirected link with unrelated bytes stays untouched until the original link returns', async () => {
    const alternate = join(root, 'alternate.json')
    const originalLink = join(root, 'original-link')
    const replacement = join(root, 'replacement-link')
    const concurrent = '{"manual":"independent"}'
    await fs.writeFile(alternate, concurrent)
    await fs.symlink('alternate.json', replacement)
    await expect(commit(() => {
      renameSync(settings, originalLink)
      renameSync(replacement, settings)
      throw veto
    })).rejects.toMatchObject({ statusCode: 409 })
    expect(await fs.readlink(settings)).toBe('alternate.json')
    expect(await fs.readFile(alternate, 'utf8')).toBe(concurrent)
    expect(await fs.readFile(target)).toEqual(published)
    await expect(recoverProviderSettings(root)).rejects.toMatchObject({ statusCode: 409 })
    await fs.rename(settings, replacement)
    await fs.rename(originalLink, settings)
    await recoverProviderSettings(root)
    expect(await fs.exists(target)).toBe(false)
    expect(await fs.readlink(settings)).toBe('shared.json')
    expect(await fs.readFile(alternate, 'utf8')).toBe(concurrent)
    await expectClean()
  })

  for (const existing of [false, true]) {
    test.each(['target', 'redirect', 'same-destination link'])(
      'preserves a concurrent %s replacement before rollback and on cold retry (existing=' + existing + ')',
      async replacement => {
        if (existing) await fs.writeFile(target, original, { mode: 0o640 })
        const alternate = join(root, 'alternate.json')
        const displaced = join(root, 'displaced')
        const next = join(root, 'next')
        const file = replacement === 'target' ? target : settings
        if (replacement === 'target') {
          await fs.writeFile(next, published, { mode: existing ? 0o640 : 0o600 })
        } else {
          await fs.writeFile(alternate, published)
          await fs.symlink(replacement === 'redirect' ? 'alternate.json' : 'shared.json', next)
        }
        const replacementId = (await fs.lstat(next, { bigint: true })).ino
        await expect(commit(() => {
          renameSync(file, displaced)
          renameSync(next, file)
          throw veto
        })).rejects.toMatchObject({ statusCode: 409 })
        const receipt = await fs.readFile(pending)
        expect(receipt.toString()).not.toContain(root)
        expect(await fs.exists(index)).toBe(false)
        await expect(recoverProviderSettings(root)).rejects.toMatchObject({ statusCode: 409 })
        expect(await fs.readFile(pending)).toEqual(receipt)
        expect((await fs.lstat(file, { bigint: true })).ino).toBe(replacementId)
        expect(await fs.readlink(settings)).toBe(replacement === 'redirect' ? 'alternate.json' : 'shared.json')
        expect(await fs.readFile(settings)).toEqual(published)
        expect(await fs.readFile(displaced)).toEqual(published)

        await fs.rename(file, next)
        await fs.rename(displaced, file)
        await recoverProviderSettings(root)
        await recoverProviderSettings(root)
        expect(await fs.readlink(settings)).toBe('shared.json')
        expect(await readOptionalBytes(target)).toEqual(existing ? original : undefined)
        expect((await fs.lstat(next, { bigint: true })).ino).toBe(replacementId)
        if (replacement === 'target') expect(await fs.readFile(next)).toEqual(published)
        else expect(await fs.readFile(alternate)).toEqual(published)
        await expectClean()
      },
    )
  }

  test('a replaced intermediate link cannot authorize restoring the new target', async () => {
    const alias = join(root, 'middle')
    const saved = join(root, 'old-middle')
    const next = join(root, 'new-middle')
    await fs.rename(settings, alias)
    await fs.symlink('middle', settings)
    await fs.symlink('shared.json', next)
    await fs.writeFile(target, original)
    await expect(commit(() => {
      renameSync(alias, saved)
      renameSync(next, alias)
      throw veto
    })).rejects.toMatchObject({ statusCode: 409 })
    expect(await fs.readFile(target)).toEqual(published)
    expect(await fs.readlink(settings)).toBe('middle')
    expect(await fs.readlink(alias)).toBe('shared.json')
    await fs.rename(alias, next)
    await fs.rename(saved, alias)
    await recoverProviderSettings(root)
    expect(await fs.readFile(target)).toEqual(original)
    await expectClean()
  })

  test('checks ownership again after verifying the receipt and index for removal', async () => {
    const moved = join(root, 'moved')
    const next = join(root, 'new')
    await fs.writeFile(next, published)
    let rollingBack = false
    let swapped = false
    const readFile = fs.readFile
    const read = spyOn(fs, 'readFile').mockImplementation(new Proxy(readFile, {
      async apply(fn, receiver, args) {
        const bytes = await Reflect.apply(fn, receiver, args)
        if (rollingBack && !swapped && args[0] === pending) {
          await fs.rename(target, moved)
          await fs.rename(next, target)
          swapped = true
        }
        return bytes
      },
    }))
    try {
      await expect(commit(() => {
        rollingBack = true
        throw veto
      })).rejects.toMatchObject({ statusCode: 409 })
    } finally {
      read.mockRestore()
    }
    expect(swapped).toBe(true)
    expect(await fs.readFile(target)).toEqual(published)
    expect(await fs.readFile(moved)).toEqual(published)
    expect(await fs.readlink(settings)).toBe('shared.json')
    expect(await fs.exists(pending)).toBe(true)
  })
})

test('a published array change that rounds to the previous number stays pending until the original bytes return', async () => {
  const before = '{"rows":[{"extension":9007199254740992}]}'
  const next = parseStoredJson('{"rows":[{"extension":9007199254740993}]}', { reviver: preserveStoredNumber })
  const concurrent = '{"rows":[{"extension":9007199254740993,"external":true}]}'
  await fs.writeFile(settings, before)
  await expect(commit(() => {
    writeFileSync(settings, concurrent)
    throw veto
  }, next)).rejects.toBe(veto)
  expect(await fs.exists(pending)).toBe(true)
  await expect(recoverProviderSettings(root)).rejects.toMatchObject({ statusCode: 409 })
  expect(await fs.readFile(settings, 'utf8')).toBe(concurrent)
  await fs.rename(settings, target)
  await fs.writeFile(settings, before)
  await recoverProviderSettings(root)
  await expectClean()
  await commit(undefined, next)
  expect(await fs.readFile(index)).toEqual(indexContents)
  expect(await fs.readFile(settings, 'utf8')).toContain('9007199254740993')
  expect(await fs.readFile(target, 'utf8')).toBe(concurrent)
  await expectClean()
})

test('an independent reorder of an untouched array does not block a retry', async () => {
  const rows = ['one', 'two']
  const concurrent = '{"rows":["two","one"],"model":"before","external":true}'
  await fs.writeFile(settings, JSON.stringify({ rows, model: 'before' }))
  await expect(commit(() => {
    writeFileSync(settings, concurrent)
    throw veto
  }, { rows, ...selected })).rejects.toBe(veto)
  await expectClean()
  await recoverProviderSettings(root)
  expect(await fs.readFile(settings, 'utf8')).toBe(concurrent)
  await commit(undefined, { ...JSON.parse(concurrent), ...selected })
  expect(JSON.parse(await fs.readFile(settings, 'utf8'))).toEqual({ rows: ['two', 'one'], model: 'selected', external: true })
  await expectClean()
})

test('a crash before an identical settings rename needs no replacement on recovery', async () => {
  await fs.writeFile(settings, published)
  const initial = await fs.stat(settings, { bigint: true })
  const interruption = new Error('stop before settings rename')
  let receipt: Buffer | undefined
  const rename = fs.rename
  const stop = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (to === settings) {
      receipt = await fs.readFile(pending)
      throw interruption
    }
    await rename(from, to)
  })
  try {
    await expect(commit()).rejects.toBe(interruption)
  } finally {
    stop.mockRestore()
  }
  // Replay the exact receipt a stopped process would leave before its catch block.
  if (!receipt) throw new Error('No provider receipt was staged')
  const { user } = JSON.parse(receipt.toString())
  expect(user.beforeHash).toBe(user.afterHash)
  expect(user.afterIdentity).toMatch(/^[a-f0-9]{64}$/)
  await fs.writeFile(pending, receipt)
  await recoverProviderSettings(root)
  expect(await fs.exists(index)).toBe(false)
  expect((await fs.stat(settings, { bigint: true })).ino).toBe(initial.ino)
  expect(await fs.readFile(settings)).toEqual(published)
  await expectClean()
})

test('a committed index requires all selected bytes but never rolls back an identical replacement', async () => {
  await fs.writeFile(index, indexContents)
  await fs.writeFile(settings, original)
  const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
  await fs.writeFile(pending, JSON.stringify({
    version: 1, beforeIndex: null, afterIndex: hash(indexContents),
    user: { before: original.toString('base64'), beforeHash: hash(original), afterHash: hash(published), afterIdentity: 'c'.repeat(64) },
  }))
  await expect(recoverProviderSettings(root)).rejects.toMatchObject({ statusCode: 409 })
  expect(await fs.exists(pending)).toBe(true)
  expect(await fs.readFile(settings)).toEqual(original)
  await fs.writeFile(settings, published)
  const current = await fs.stat(settings, { bigint: true })
  await recoverProviderSettings(root)
  expect((await fs.stat(settings, { bigint: true })).ino).toBe(current.ino)
  expect(await fs.readFile(settings)).toEqual(published)
  expect(await fs.readFile(index)).toEqual(indexContents)
  await expectClean()
})

test('an older receipt still rolls back an ordinary settings file with matching bytes', async () => {
  await fs.writeFile(settings, published)
  await fs.writeFile(pending, JSON.stringify({
    version: 1, beforeIndex: null, afterIndex: 'a'.repeat(64),
    user: { before: null, beforeHash: null, afterHash: createHash('sha256').update(published).digest('hex') },
  }))
  await recoverProviderSettings(root)
  expect(await fs.exists(settings)).toBe(false)
  await expectClean()
})
