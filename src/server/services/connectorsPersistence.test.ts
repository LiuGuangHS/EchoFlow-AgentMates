import { describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConnectorsPersistence } from './connectorsPersistence.js'

describe('connector persistence upgrades', () => {
  test('does not overwrite invalid UTF-8 embedded in a connector extension', () => {
    const root = mkdtempSync(join(tmpdir(), 'connectors-'))
    try {
      const store = new ConnectorsPersistence(root)
      const raw = Buffer.concat([Buffer.from('{"schemaVersion":1,"connectors":{},"extra":"'), Buffer.from([0xff]), Buffer.from('"}')])
      writeFileSync(store.path, raw)
      expect(() => store.set('first', { enabled: true })).toThrow(/Cannot read/)
      expect(readFileSync(store.path)).toEqual(raw)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  test('connector ownership is rechecked after staging even if a writer does not use the lock', () => {
    const root = mkdtempSync(join(tmpdir(), 'connectors-'))
    try {
      const store = new ConnectorsPersistence(root)
      store.set('first', { enabled: false })
      const replacement = JSON.stringify({ schemaVersion: 2, connectors: {}, extra: true })
      const write = fs.writeFileSync
      const staged = spyOn(fs, 'writeFileSync').mockImplementationOnce((target, data, options) => {
        write(target, data, options)
        write(store.path, replacement)
      })
      try {
        expect(() => store.set('first', { enabled: true })).toThrow()
      } finally { staged.mockRestore() }
      expect(readFileSync(store.path, 'utf8')).toBe(replacement)
      expect(fs.readdirSync(root)).toEqual(['state.json'])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  test('a previous interrupted staging file cannot block a retry or be silently consumed', () => {
    const root = mkdtempSync(join(tmpdir(), 'connectors-'))
    try {
      const store = new ConnectorsPersistence(root)
      const leftover = store.path + '.tmp'
      writeFileSync(leftover, 'previous incomplete data')
      store.set('first', { enabled: false })
      expect(new ConnectorsPersistence(root).get('first').enabled).toBe(false)
      expect(readFileSync(leftover, 'utf8')).toBe('previous incomplete data')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  test('independent writers keep other connectors and their extensions', () => {
    const root = mkdtempSync(join(tmpdir(), 'connectors-'))
    try {
      const first = new ConnectorsPersistence(root)
      const second = new ConnectorsPersistence(root)
      first.set('first', { enabled: false })
      const file = JSON.parse(readFileSync(first.path, 'utf8'))
      file.future = true
      file.connectors.first.extra = 'untouched'
      writeFileSync(first.path, JSON.stringify(file))
      second.set('second', { enabled: true })
      expect(JSON.parse(readFileSync(second.path, 'utf8'))).toMatchObject({
        future: true, connectors: { first: { enabled: false, extra: 'untouched' }, second: { enabled: true } },
      })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  test('keeps exact extension numbers when migrating, refreshing and editing connectors by ID', () => {
    const root = mkdtempSync(join(tmpdir(), 'connectors-'))
    try {
      const file = join(root, 'state.json')
      const kept = '{"enabled":false,"extension":{"futureId":9007199254740993,"weight":1.0000000000000001}}'
      writeFileSync(file, `{"counter":9007199254740995,"connectors":{"old":{},"keep":${kept}}}`)
      const store = new ConnectorsPersistence(root)
      store.set('other', { installed: true })
      const migrated = readFileSync(file, 'utf8')
      expect(migrated).toMatch(/"counter":\s*9007199254740995\b/)
      expect(migrated).toMatch(/"futureId":\s*9007199254740993\b/)
      expect(migrated).toMatch(/"weight":\s*1\.0000000000000001\b/)

      // Another writer drops the old record and moves the retained one.
      writeFileSync(file, `{"schemaVersion":1,"connectors":{"keep":${kept},"other":{"installed":true}}}`)
      expect(store.refresh('old')).toBe(true)
      store.set('keep', { enabled: true })
      const restarted = new ConnectorsPersistence(root)
      expect(restarted.get('keep').enabled).toBe(true)
      restarted.set('other', { enabled: false })
      const raw = readFileSync(file, 'utf8')
      expect(Object.keys(JSON.parse(raw).connectors)).toEqual(['keep', 'other'])
      expect(raw).toMatch(/"futureId":\s*9007199254740993\b/)
      expect(raw).toMatch(/"weight":\s*1\.0000000000000001\b/)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  test('a stale writer cannot restore a changed connector, a future version or a broken file', () => {
    const root = mkdtempSync(join(tmpdir(), 'connectors-'))
    try {
      const first = new ConnectorsPersistence(root)
      first.set('first', { enabled: false })
      const second = new ConnectorsPersistence(root)
      second.set('first', { enabled: true })
      expect(() => first.set('first', { enabled: false })).toThrow()
      expect(new ConnectorsPersistence(root).get('first').enabled).toBe(true)
      for (const raw of ['{', JSON.stringify({ schemaVersion: 2, connectors: {} })]) {
        writeFileSync(first.path, raw)
        expect(() => first.set('other', { enabled: false })).toThrow()
        expect(readFileSync(first.path, 'utf8')).toBe(raw)
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  test('authorization URLs live only for the in-memory operation, including during another connector write', () => {
    const root = mkdtempSync(join(tmpdir(), 'connectors-'))
    try {
      const store = new ConnectorsPersistence(root)
      const authUrl = 'https://fixture.invalid/authorize?state=temporary'
      store.set('first', { operation: { id: 'first-op', kind: 'authenticate', startedAt: '', phase: 'awaiting-authorization', authUrl } })
      store.set('second', { enabled: false })
      expect(store.get('first').operation?.authUrl).toBe(authUrl)
      expect(readFileSync(store.path, 'utf8')).not.toContain('temporary')
      expect(new ConnectorsPersistence(root).get('first').operation).toBeUndefined()
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  test('migrates an old fixture, preserves unknown fields and invalidates interrupted readiness', () => {
    const root = mkdtempSync(join(tmpdir(), 'connectors-'))
    try {
      writeFileSync(join(root, 'state.json'), JSON.stringify({ custom: 'keep', connectors: { feishu: { custom: 42, installed: true, enabled: true, status: 'ready', runtime: 'ready', operation: { id: 'old' } } } }))
      const store = new ConnectorsPersistence(root)
      expect(store.get('feishu').runtime).toBe('missing')
      expect(store.get('feishu').operation).toBeUndefined()
      expect(store.get('feishu').status).toBe('needs-auth')
      store.set('feishu', { status: 'disabled' })
      const saved = JSON.parse(readFileSync(store.path, 'utf8'))
      expect(saved.schemaVersion).toBe(1)
      expect(saved.custom).toBe('keep')
      expect(saved.connectors.feishu.custom).toBe(42)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  test('does not round a newer schema into the supported connector version', () => {
    const root = mkdtempSync(join(tmpdir(), 'connectors-'))
    try {
      const store = new ConnectorsPersistence(root)
      const raw = '{"schemaVersion":1.0000000000000001,"connectors":{}}'
      writeFileSync(store.path, raw)
      expect(() => store.set('other', { enabled: false })).toThrow()
      expect(readFileSync(store.path, 'utf8')).toBe(raw)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  test('refuses future schemas without overwriting them', () => {
    const root = mkdtempSync(join(tmpdir(), 'connectors-'))
    try {
      const fixture = JSON.stringify({ schemaVersion: 999, connectors: {} })
      writeFileSync(join(root, 'state.json'), fixture)
      expect(() => new ConnectorsPersistence(root)).toThrow('Unsupported')
      expect(readFileSync(join(root, 'state.json'), 'utf8')).toBe(fixture)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
