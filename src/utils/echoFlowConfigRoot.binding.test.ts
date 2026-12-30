import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import type { NonSharedBuffer } from 'node:buffer'
import * as fs from 'node:fs/promises'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PRODUCT_IDENTITY } from './productIdentity.generated'

type RootModule = typeof import('./echoFlowConfigRoot.js')

let directory: string
let savedRoot: string | undefined
let instance = 0

// The bound root is process-wide and cannot be released, so each test loads a fresh module copy.
const freshModule = (): Promise<RootModule> => import(`./echoFlowConfigRoot.js?binding-${++instance}`)

beforeEach(async () => {
  savedRoot = process.env.CLAUDE_CONFIG_DIR
  delete process.env.CLAUDE_CONFIG_DIR
  directory = await realpath(await mkdtemp(join(tmpdir(), 'echoflow-root-binding-')))
})

afterEach(async () => {
  if (savedRoot === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = savedRoot
  await rm(directory, { recursive: true, force: true })
})

test('binding publishes the root and makes later lookups independent of caller options', async () => {
  const root = await freshModule()
  const binding = root.resolveStorageBinding({ roots: [directory] })
  root.bindStorageRoot(binding)
  expect(process.env.CLAUDE_CONFIG_DIR).toBe(directory)
  expect(root.getEchoFlowConfigDir()).toBe(directory)
  // An explicit resolution request still bypasses the bound root.
  const other = join(directory, 'other')
  expect(root.getEchoFlowConfigDir({ env: { CLAUDE_CONFIG_DIR: other } })).toBe(other)
  root.bindStorageRoot(binding)
})

test('binding rejects a forged internal directory, a second root and a conflicting launch environment', async () => {
  const root = await freshModule()
  const binding = root.resolveStorageBinding({ roots: [directory] })
  expect(() => root.bindStorageRoot({ ...binding, internalDir: join(directory, 'forged') })).toThrow('Invalid storage binding')

  process.env.CLAUDE_CONFIG_DIR = join(directory, 'launch-selected')
  expect(() => root.bindStorageRoot(binding)).toThrow('conflicts with launch environment')
  delete process.env.CLAUDE_CONFIG_DIR

  root.bindStorageRoot(binding)
  expect(() => root.bindStorageRoot(root.resolveStorageBinding({ env: {}, roots: [join(directory, 'second')] }))).toThrow('already bound')
  expect(root.getEchoFlowConfigDir()).toBe(directory)
})

test('lookups fail closed when the environment root changes after binding', async () => {
  const root = await freshModule()
  root.bindStorageRoot(root.resolveStorageBinding({ roots: [directory] }))
  process.env.CLAUDE_CONFIG_DIR = join(directory, 'changed')
  expect(() => root.getEchoFlowConfigDir()).toThrow('Storage root changed after binding')
})

test('ownership marker creation is idempotent and foreign or future markers are never overwritten', async () => {
  const root = await freshModule()
  await root.ensureEchoFlowConfigRoot(directory)
  const marker = join(directory, root.ECHOFLOW_MARKER_FILE)
  const created = await readFile(marker, 'utf8')
  expect(JSON.parse(created)).toEqual(root.buildEchoFlowOwnershipMarker())
  await root.ensureEchoFlowConfigRoot(directory)
  expect(await readFile(marker, 'utf8')).toBe(created)

  for (const foreign of [{ owner: 'other-app', appId: 'x', schemaVersion: 1 }, { ...root.buildEchoFlowOwnershipMarker(), schemaVersion: 2 }]) {
    const text = JSON.stringify(foreign)
    await writeFile(marker, text)
    await expect(root.ensureEchoFlowConfigRoot(directory)).rejects.toThrow('foreign, invalid, or from a future version')
    expect(await readFile(marker, 'utf8')).toBe(text)
  }
})

// A lossy UTF-8 reader cannot distinguish this byte from a genuine U+FFFD.
function damageExtension(text: string): NonSharedBuffer {
  const [prefix, suffix] = text.split('\uFFFD')
  const bytes = Buffer.concat([Buffer.from(prefix!), Buffer.from([0xff]), Buffer.from(suffix!)])
  expect(bytes.toString('utf8')).toBe(text)
  return bytes
}

test.each(['current', 'legacy'])('app.json rejects damaged %s extensions at the bound runtime root', async kind => {
  const root = await freshModule()
  await root.ensureEchoFlowConfigRoot(directory)
  root.bindStorageRoot(root.resolveStorageBinding({ roots: [directory] }))
  const marker = root.getEchoFlowMarkerPath()
  const current = root.buildEchoFlowOwnershipMarker()
  const owner = kind === 'legacy' ? PRODUCT_IDENTITY.storageName : current.owner
  const original = damageExtension(JSON.stringify({ ...current, owner, extra: '\uFFFD' }))
  await writeFile(marker, original)

  const rejected = await root.ensureEchoFlowConfigRoot().then(() => false, () => true)
  expect({ rejected, preserved: (await readFile(marker)).equals(original) }).toEqual({ rejected: true, preserved: true })
})

test('app.json preserves precise extensions and rejects hidden future versions before rebinding', async () => {
  const root = await freshModule()
  const marker = root.getEchoFlowMarkerPath(directory)
  const legacy = JSON.stringify({ ...root.buildEchoFlowOwnershipMarker(), owner: PRODUCT_IDENTITY.storageName })
  await writeFile(marker, legacy.replace('{', '{"futureId":9007199254740993,'))
  await root.ensureEchoFlowConfigRoot(directory)
  const migrated = await readFile(marker, 'utf8')
  expect(migrated).toContain('9007199254740993')
  expect(JSON.parse(migrated).owner).toBe(root.buildEchoFlowOwnershipMarker().owner)
  const hidden = legacy.replace('{', '{"schemaVersion":2,')
  await writeFile(marker, hidden)
  await expect(root.ensureEchoFlowConfigRoot(directory)).rejects.toThrow()
  expect(await readFile(marker, 'utf8')).toBe(hidden)
})

test.each(['new', 'legacy'])('app.json publishes a %s marker once for concurrent startup callers', async kind => {
  const root = await freshModule()
  const marker = root.getEchoFlowMarkerPath(directory)
  const current = root.buildEchoFlowOwnershipMarker()
  const extra = kind === 'legacy' ? { unknown: { keep: true } } : {}
  if (kind === 'legacy') {
    await writeFile(marker, JSON.stringify({ ...current, ...extra, owner: PRODUCT_IDENTITY.storageName }))
  }
  const write = spyOn(fs, 'writeFile')
  try {
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => root.ensureEchoFlowConfigRoot(directory)))
    expect(results.filter(result => result.status === 'rejected')).toEqual([])
    expect(write).toHaveBeenCalledTimes(1)
    expect(JSON.parse(await readFile(marker, 'utf8'))).toEqual({ ...current, ...extra })
    expect(await fs.readdir(directory)).toEqual([root.ECHOFLOW_MARKER_FILE])
  } finally {
    write.mockRestore()
  }

  // A later startup must inspect the current file even if a previous one succeeded.
  await writeFile(marker, JSON.stringify({ ...current, schemaVersion: 999 }))
  await expect(root.ensureEchoFlowConfigRoot(directory)).rejects.toThrow('future version')
  await writeFile(marker, JSON.stringify(current))
  await root.ensureEchoFlowConfigRoot(directory)
})

test('app.json accepts a BOM on old and current markers and rejects unsupported versions', async () => {
  const root = await freshModule()
  const marker = root.getEchoFlowMarkerPath(directory)
  const current = { ...root.buildEchoFlowOwnershipMarker(), extra: { label: '保留\uFFFD' } }
  const legacy = { ...current, owner: PRODUCT_IDENTITY.storageName }
  const original = Buffer.from('\uFEFF' + JSON.stringify(current) + '\r\n')
  await writeFile(marker, original)
  await root.ensureEchoFlowConfigRoot(directory)
  expect(await readFile(marker)).toEqual(original)

  await writeFile(marker, '\uFEFF' + JSON.stringify(legacy))
  await root.ensureEchoFlowConfigRoot(directory)
  expect(JSON.parse(await readFile(marker, 'utf8'))).toEqual(current)
  for (const schemaVersion of [0, '1', null, 2]) {
    const bytes = Buffer.from('\uFEFF' + JSON.stringify({ ...legacy, schemaVersion }))
    await writeFile(marker, bytes)
    await expect(root.ensureEchoFlowConfigRoot(directory)).rejects.toThrow('foreign, invalid, or from a future version')
    expect(await readFile(marker)).toEqual(bytes)
  }
})

test.each(['source', 'target', 'BOM', 'same bytes'])('app.json protects a concurrent change resembling the %s', async kind => {
  const root = await freshModule()
  const marker = root.getEchoFlowMarkerPath(directory)
  const current = { ...root.buildEchoFlowOwnershipMarker(), extra: '\uFFFD' }
  const source = JSON.stringify({ ...current, owner: PRODUCT_IDENTITY.storageName })
  const target = JSON.stringify(current, null, 2) + '\n'
  const replacement = kind === 'same bytes' ? Buffer.from(source)
    : kind === 'BOM' ? Buffer.from('\uFEFF' + source)
    : damageExtension(kind === 'source' ? source : target)
  await writeFile(marker, source)

  const write = fs.writeFile
  const staging = spyOn(fs, 'writeFile').mockImplementationOnce(async (file, data, options) => {
    await write(file, data, options)
    if (kind === 'same bytes') {
      await write(marker + '.other', replacement)
      await fs.rename(marker + '.other', marker)
    } else await write(marker, replacement)
  })
  try {
    const error = await root.ensureEchoFlowConfigRoot(directory).catch(reason => reason)
    expect({ error: error?.message, preserved: (await readFile(marker)).equals(replacement) }).toEqual({
      error: 'Storage ownership marker changed during upgrade', preserved: true,
    })
    expect(await fs.readdir(directory)).toEqual([root.ECHOFLOW_MARKER_FILE])
  } finally {
    staging.mockRestore()
  }
})

test.each(['BOM', 'damage'])('app.json checks UTF-8 during Windows Local and Roaming discovery (%s)', async kind => {
  const root = await freshModule()
  const env = { LOCALAPPDATA: join(directory, 'Local'), APPDATA: join(directory, 'Roaming') }
  const options = { platform: 'win32' as const, homeDir: directory, env }
  const local = join(env.LOCALAPPDATA, PRODUCT_IDENTITY.storageName)
  const roaming = join(env.APPDATA, PRODUCT_IDENTITY.legacyDesktopPackageNames[0])
  const text = JSON.stringify({
    owner: PRODUCT_IDENTITY.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1, extra: '\uFFFD',
  })
  const bytes = kind === 'BOM' ? Buffer.from('\uFEFF' + text) : damageExtension(text)
  for (const folder of [local, roaming]) {
    await fs.mkdir(folder, { recursive: true })
    await writeFile(root.getEchoFlowMarkerPath(folder), bytes)
  }
  if (kind === 'BOM') {
    expect(root.getDefaultEchoFlowConfigDir(options)).toBe(local)
    expect(root.retainedWindowsProfile(local, options)?.roaming).toBe(roaming)
  } else {
    expect(() => root.getDefaultEchoFlowConfigDir(options)).toThrow()
    expect(() => root.retainedWindowsProfile(local, options)).toThrow()
  }
  for (const folder of [local, roaming]) expect(await readFile(root.getEchoFlowMarkerPath(folder))).toEqual(bytes)
})
