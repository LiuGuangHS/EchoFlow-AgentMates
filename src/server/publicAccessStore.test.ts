import { describe, expect, test } from 'bun:test'
import { parseStoredJson, preserveStoredNumber } from '../utils/jsonRead.js'
import { migratePublicAccessStore } from './publicAccessStore.js'

const device = {
  id: 'paired-phone', name: 'Fixture', createdAt: 1, expiresAt: 2,
  tokenHash: 'a'.repeat(64), extension: { retained: true },
}

describe('remote device store migration', () => {
  test('keeps legacy fields without granting a session for a LAN token', () => {
    for (const legacy of [{}, { version: 0, legacyToken: 'fixture', extension: 42 }]) {
      expect(migratePublicAccessStore(legacy)).toEqual({ ...legacy, version: 1, devices: [] })
    }
  })

  test('preserves existing devices and extensions across repeated migration', () => {
    const legacy = { devices: [device], extension: { keep: false } }
    const upgraded = migratePublicAccessStore(legacy)
    expect(upgraded).toEqual({ ...legacy, version: 1 })
    expect(migratePublicAccessStore(upgraded)).toEqual(upgraded)
  })

  test('refuses unsupported versions and missing or malformed device lists', () => {
    const scalar = parseStoredJson('9007199254740993', { reviver: preserveStoredNumber })
    expect(() => migratePublicAccessStore(scalar)).toThrow('Invalid remote device store')
    for (const raw of [null, [], { schemaVersion: 1 }, { version: '1' }, { version: 2 },
      { version: 1 }, { devices: null }, { version: 0, devices: {} }]) {
      expect(() => migratePublicAccessStore(raw)).toThrow()
    }
  })

  test('rejects a whole store with a malformed record instead of dropping a device', () => {
    for (const invalid of [null, { id: 4 }, { name: false }, { createdAt: NaN }, { expiresAt: Infinity },
      { tokenHash: 'a'.repeat(63) }, { tokenHash: [device.tokenHash] }]) {
      const devices = [device, invalid && { ...device, ...invalid }]
      expect(() => migratePublicAccessStore({ version: 1, devices })).toThrow('Invalid remote device records')
      expect(devices).toHaveLength(2)
    }
  })
})
