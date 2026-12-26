import '../../../preload.ts'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveRemoteApiKey } from '../../services/connectors/remoteConnector.js'
import { getInternalStorageDir } from '../envUtils.js'
import * as secureStorage from '../secureStorage/index.js'
import { plainTextStorage } from '../secureStorage/plainTextStorage.js'
import * as internalWrites from '../settings/internalWrites.js'
import { resetSettingsCache } from '../settings/settingsCache.js'
import { loadMcpServerUserConfig, saveMcpServerUserConfig } from './mcpbHandler.js'
import {
  clearPluginOptionsCache, deletePluginOptions, loadPluginOptions, savePluginOptions,
} from './pluginOptionsStorage.js'

const pluginId = 'office-lifecycle-fixture@echoflow-connectors'
const schema = {
  apiKey: { type: 'string', title: 'Key', description: 'Fixture', sensitive: true },
} as const
let root: string
let settings: string
let credentials: string
let previous: string | undefined
let restore: (() => void) | undefined

beforeEach(() => {
  previous = process.env.CLAUDE_CONFIG_DIR
  root = mkdtempSync(join(tmpdir(), 'plugin-options-'))
  process.env.CLAUDE_CONFIG_DIR = root
  settings = join(root, 'settings.json')
  credentials = join(root, '.credentials.json')
  if (process.platform === 'darwin') {
    const storage = spyOn(secureStorage, 'getSecureStorage').mockReturnValue(plainTextStorage)
    restore = () => storage.mockRestore()
  }
  resetSettingsCache()
  clearPluginOptionsCache()
})

afterEach(() => {
  restore?.()
  restore = undefined
  clearPluginOptionsCache()
  resetSettingsCache()
  if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previous
  rmSync(root, { recursive: true, force: true })
})

test('connector API key rotation and rollback survive cold reads without plaintext', () => {
  const recipe = {
    id: 'lifecycle-fixture', pluginId, version: '1.0.0',
    endpoint: 'https://fixture.invalid/mcp', transport: 'http',
    auth: { type: 'api-key', in: 'header', name: 'X-Key' },
  } as const
  saveRemoteApiKey(recipe, 'fixture-original')
  const rollback = saveRemoteApiKey(recipe, 'fixture-new')
  clearPluginOptionsCache()
  expect(loadPluginOptions(pluginId).apiKey).toBe('fixture-new')
  expect(readFileSync(credentials, 'utf8')).not.toContain('fixture-new')
  if (process.platform !== 'win32') {
    expect(statSync(credentials).mode & 0o777).toBe(0o600)
    expect(statSync(join(getInternalStorageDir(), 'plugin-secrets.key')).mode & 0o777).toBe(0o600)
  }
  if (!rollback) throw new Error('Missing rollback')
  rollback()
  expect(loadPluginOptions(pluginId).apiKey).toBe('fixture-original')
  expect(readFileSync(credentials, 'utf8')).not.toContain('fixture-original')
})

test('partial saves migrate legacy plugin and MCP slots and retain unknown fields', () => {
  writeFileSync(settings, JSON.stringify({
    future: true, pluginConfigs: { [pluginId]: {
      futureField: 42, options: { apiKey: 'fixture-stale', count: 2 },
      mcpServers: { service: { apiKey: 'fixture-server' } },
    } },
  }))
  writeFileSync(credentials, JSON.stringify({
    future: 7, pluginSecrets: { [pluginId]: { apiKey: 'fixture-current' }, other: { token: 'other' } },
  }))
  savePluginOptions(pluginId, { label: 'new' }, schema)
  saveMcpServerUserConfig(pluginId, 'service', { enabled: true }, schema)
  expect(loadPluginOptions(pluginId)).toEqual({ label: 'new', count: 2, apiKey: 'fixture-current' })
  expect(loadMcpServerUserConfig(pluginId, 'service')).toEqual({ enabled: true, apiKey: 'fixture-server' })
  expect(readFileSync(settings, 'utf8')).not.toContain('apiKey')
  expect(JSON.parse(readFileSync(settings, 'utf8')).pluginConfigs[pluginId].futureField).toBe(42)
  expect(readFileSync(credentials, 'utf8')).not.toContain('fixture-current')
  expect(readFileSync(credentials, 'utf8')).not.toContain('fixture-server')
  deletePluginOptions(pluginId)
  expect(loadPluginOptions(pluginId)).toEqual({})
  expect(loadMcpServerUserConfig(pluginId, 'service')).toBeNull()
  expect(JSON.parse(readFileSync(credentials, 'utf8'))).toEqual({
    future: 7, pluginSecrets: { other: { token: 'other' } },
  })
})

test('a failed secure backend leaves its cached object and legacy settings intact', () => {
  const original = { pluginSecrets: { [pluginId]: { apiKey: 'fixture-old' } } }
  const storage = spyOn(secureStorage, 'getSecureStorage').mockReturnValue({
    name: 'fixture', read: () => original, readAsync: async () => original,
    update: () => ({ success: false }), delete: () => false,
  })
  try {
    const legacy = JSON.stringify({ pluginConfigs: { [pluginId]: { options: { apiKey: 'fixture-old' } } } })
    writeFileSync(settings, legacy)
    expect(() => savePluginOptions(pluginId, { apiKey: 'fixture-new' }, schema)).toThrow()
    expect(original.pluginSecrets[pluginId].apiKey).toBe('fixture-old')
    expect(readFileSync(settings, 'utf8')).toBe(legacy)
  } finally {
    storage.mockRestore()
  }
})

test('damaged credentials prevent both writes', () => {
  writeFileSync(credentials, '{"broken":')
  writeFileSync(settings, '{"future":true}')
  expect(() => savePluginOptions(pluginId, { apiKey: 'fixture-key', count: 3 }, schema)).toThrow()
  expect(readFileSync(credentials, 'utf8')).toBe('{"broken":')
  expect(readFileSync(settings, 'utf8')).toBe('{"future":true}')
})

test('settings failure restores the previous ciphertext and clears cached values', () => {
  savePluginOptions(pluginId, { apiKey: 'fixture-old', count: 1 }, schema)
  const original = readFileSync(credentials, 'utf8')
  const fail = spyOn(internalWrites, 'markInternalWrite').mockImplementationOnce(() => {
    throw new Error('fixture-error-detail')
  })
  try {
    expect(() => savePluginOptions(pluginId, { apiKey: 'fixture-new', count: 2 }, schema))
      .toThrow('Failed to update plugin configuration')
  } finally {
    fail.mockRestore()
  }
  expect(readFileSync(credentials, 'utf8')).toBe(original)
  expect(loadPluginOptions(pluginId)).toEqual({ apiKey: 'fixture-old', count: 1 })
  savePluginOptions(pluginId, { count: 3 }, schema)
  expect(loadPluginOptions(pluginId).count).toBe(3)
})

test('another settings writer cannot lose its update during plugin publication', () => {
  const external = JSON.stringify({ unrelated: 'new' })
  const hook = spyOn(internalWrites, 'markInternalWrite').mockImplementationOnce(() => {
    writeFileSync(settings, external)
  })
  try {
    expect(() => savePluginOptions(pluginId, { apiKey: 'fixture-new', count: 2 }, schema)).toThrow()
  } finally {
    hook.mockRestore()
  }
  expect(readFileSync(settings, 'utf8')).toBe(external)
  expect(loadPluginOptions(pluginId)).toEqual({})
})

test('missing key cannot replace existing protected values even in another slot', () => {
  savePluginOptions(pluginId, { apiKey: 'fixture-value' }, schema)
  const original = readFileSync(credentials, 'utf8')
  rmSync(join(getInternalStorageDir(), 'plugin-secrets.key'))
  expect(() => loadPluginOptions(pluginId)).toThrow()
  expect(() => saveMcpServerUserConfig(pluginId, 'service', { apiKey: 'fixture-new' }, schema)).toThrow()
  expect(readFileSync(credentials, 'utf8')).toBe(original)
})

test('future encryption versions and ciphertext moved across fields fail closed', () => {
  savePluginOptions(pluginId, { apiKey: 'fixture-value' }, schema)
  const saved = JSON.parse(readFileSync(credentials, 'utf8'))
  for (const value of [saved.pluginSecrets[pluginId].apiKey, 'echoflow:plugin-secret:v2:unknown']) {
    saved.pluginSecrets[pluginId] = { another: value }
    const original = JSON.stringify(saved)
    writeFileSync(credentials, original)
    expect(() => loadPluginOptions(pluginId)).toThrow()
    expect(() => savePluginOptions(pluginId, { count: 4 }, schema)).toThrow()
    expect(readFileSync(credentials, 'utf8')).toBe(original)
  }
})

test.skipIf(process.platform === 'darwin')('independent writers preserve each other’s public and protected fields', async () => {
  const workers = ['first', 'second', 'third'].map(name => Bun.spawn({
    cmd: [process.execPath, '--no-env-file', '-e', `
      import './preload.ts'
      import { savePluginOptions } from './src/utils/plugins/pluginOptionsStorage.ts'
      const name = process.env.FIXTURE_FIELD
      for (let count = 0; count < 4; count++) {
        savePluginOptions('${pluginId}', { [name]: count, [name + 'Key']: name }, {
          [name + 'Key']: { sensitive: true },
        })
      }
    `],
    cwd: join(import.meta.dir, '../../..'),
    env: { ...process.env, HOME: root, CLAUDE_CONFIG_DIR: root, FIXTURE_FIELD: name, ANTHROPIC_API_KEY: 'fixture' },
    stderr: 'inherit',
  }))
  expect(await Promise.all(workers.map(worker => worker.exited))).toEqual([0, 0, 0])
  expect(loadPluginOptions(pluginId)).toEqual({
    first: 3, firstKey: 'first', second: 3, secondKey: 'second', third: 3, thirdKey: 'third',
  })
}, 15000)
