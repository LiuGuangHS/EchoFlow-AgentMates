import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as fs from 'node:fs'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lockSync } from '../../../src/utils/lockfile.js'
import { isAllowedUser, isPaired, tryPair } from '../pairing.js'

describe('adapters.json pairing writeback', () => {
  let previous: string | undefined
  let root: string
  let file: string
  const user = { userId: 'new', displayName: 'fixture' }
  const pair = () => tryPair('ABC234', user, 'qq')
  const config = () => ({
    pairing: { code: 'ABC234', expiresAt: Date.now() + 60_000, extension: true },
    qq: { pairedUsers: [{ userId: 'legacy', extra: true }], allowedUsers: ['allowed'] },
    extra: { version: 99 },
  })

  beforeEach(() => {
    previous = process.env.CLAUDE_CONFIG_DIR
    root = mkdtempSync(join(tmpdir(), 'pairing-write-'))
    process.env.CLAUDE_CONFIG_DIR = root
    file = join(root, 'adapters.json')
  })
  afterEach(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    rmSync(root, { recursive: true, force: true })
  })

  it.each([
    ['damaged UTF-8', { extra: '\xff' }],
    ['invalid platform', { wechat: [] }],
    ['unknown schema', { schemaVersion: 99 }],
    ['unknown version', { version: 99 }],
  ] as const)('never consumes a code or rewrites %s', (_, patch) => {
    const raw = Buffer.from(JSON.stringify({ ...config(), ...patch }), 'latin1')
    writeFileSync(file, raw)
    expect(pair()).toBe(false)
    expect(readFileSync(file)).toEqual(raw)
    expect(fs.readdirSync(root)).toEqual(['adapters.json'])
  })

  it('declines malformed allowedUsers instead of authorizing a substring', () => {
    writeFileSync(file, JSON.stringify({ qq: { allowedUsers: 'someone' } }))
    expect(isAllowedUser('qq', 'one')).toBe(false)
  })

  it('refuses ambiguous binding keys before authorizing or consuming a pairing code', () => {
    const original = JSON.stringify(config()).replace('"extra":true', '"extra":true,"extra":false')
    writeFileSync(file, original)
    expect(isAllowedUser('qq', 'legacy')).toBe(false)
    expect(pair()).toBe(false)
    expect(readFileSync(file, 'utf8')).toBe(original)
  })

  it('preserves unknown numeric tokens when appending a new pairing', () => {
    const original = JSON.stringify(config()).replace('"extra":true', '"extra":9007199254740993')
    writeFileSync(file, original)
    expect(pair()).toBe(true)
    expect(readFileSync(file, 'utf8')).toContain('9007199254740993')
    expect(isAllowedUser('qq', user.userId)).toBe(true)
  })

  it('keeps the code when the incoming pairing cannot pass stored validation', () => {
    const original = JSON.stringify(config())
    writeFileSync(file, original)
    expect(tryPair('ABC234', { ...user, displayName: 'bad\0name' }, 'qq')).toBe(false)
    expect(readFileSync(file, 'utf8')).toBe(original)
  })

  it('preserves legacy pairings and extensions on a BOM-prefixed file', () => {
    const before = config()
    writeFileSync(file, '\uFEFF' + JSON.stringify(before))
    expect(isAllowedUser('qq', 'legacy')).toBe(true)
    expect(pair()).toBe(true)
    expect(pair()).toBe(false)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      extra: before.extra,
      pairing: { code: null, expiresAt: null, createdAt: null, extension: true },
      qq: { ...before.qq, pairedUsers: [...before.qq.pairedUsers, { ...user, pairedAt: expect.any(Number) }] },
    })
  })

  it.each(['file', 'lease'])('declines the pairing when the %s changes during staging', change => {
    const original = JSON.stringify(config())
    const newer = JSON.stringify({ ...config(), pairing: { code: null }, extra: 'changed' })
    writeFileSync(file, original)
    const write = fs.writeFileSync
    const stage = spyOn(fs, 'writeFileSync').mockImplementationOnce((target, data, options) => {
      write(target, data, options)
      if (change === 'file') write(file, newer)
      else {
        fs.renameSync(file + '.lock', file + '.retired')
        fs.mkdirSync(file + '.lock')
      }
    })
    try {
      expect(pair()).toBe(false)
      expect(stage).toHaveBeenCalledTimes(1)
    } finally { stage.mockRestore() }
    expect(readFileSync(file, 'utf8')).toBe(change === 'file' ? newer : original)
    expect(fs.existsSync(file + '.lock')).toBe(change === 'lease')
    expect(fs.readdirSync(root).filter(name => name.includes('.tmp'))).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('preserves a symlink and its original on pairing', () => {
    const raw = JSON.stringify(config())
    const target = join(root, 'linked.json')
    writeFileSync(target, raw)
    fs.symlinkSync('linked.json', file)
    expect(pair()).toBe(false)
    expect(fs.readlinkSync(file)).toBe('linked.json')
    expect(readFileSync(target, 'utf8')).toBe(raw)
  })
})

describe('pairing platform support', () => {
  it('leaves a legacy issuance untouched on contention and consumes it once across platforms', () => {
    const previous = process.env.CLAUDE_CONFIG_DIR
    const root = mkdtempSync(join(tmpdir(), 'pairing-'))
    try {
      process.env.CLAUDE_CONFIG_DIR = root
      const path = join(root, 'adapters.json')
      const user = { userId: 'fixture', displayName: 'user' }
      const original = JSON.stringify({ pairing: { code: 'XYZ234', expiresAt: Date.now() + 60_000, extra: 'keep' } })
      writeFileSync(path, original)
      const release = lockSync(path, { realpath: false })
      try {
        expect(tryPair('XYZ234', user, 'qq')).toBe(false)
        expect(readFileSync(path, 'utf8')).toBe(original)
      } finally {
        release()
      }
      expect(tryPair(' xyz234 ', user, 'slack')).toBe(true)
      expect(tryPair('XYZ234', user, 'qq')).toBe(false)
      expect(isAllowedUser('slack', user.userId)).toBe(true)
      expect(isAllowedUser('qq', user.userId)).toBe(false)
      expect(JSON.parse(readFileSync(path, 'utf8')).pairing).toMatchObject({ code: null, extra: 'keep' })
      writeFileSync(path, JSON.stringify({ slack: { pairedUsers: [] } }))
      expect(isAllowedUser('slack', user.userId)).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previous
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('checks DingTalk paired users with the same shared access rule', () => {
    expect(isPaired('dingtalk', 'staff-1', {
      dingtalk: {
        pairedUsers: [{ userId: 'staff-1', displayName: 'DingTalk User', pairedAt: Date.now() }],
        allowedUsers: [],
      },
    })).toBe(true)
  })

  it('keeps empty DingTalk allow and pair lists closed by default', () => {
    expect(isPaired('dingtalk', 'staff-1', {
      dingtalk: {
        pairedUsers: [],
        allowedUsers: [],
      },
    })).toBe(false)
  })

  it('checks WhatsApp paired users with the same shared access rule', () => {
    expect(isPaired('whatsapp', '15551234567@s.whatsapp.net', {
      whatsapp: {
        pairedUsers: [{ userId: '15551234567@s.whatsapp.net', displayName: 'WhatsApp User', pairedAt: Date.now() }],
        allowedUsers: [],
      },
    })).toBe(true)
  })
})
