import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lockSync } from '../../../src/utils/lockfile.js'
import { isAllowedUser, isPaired, tryPair } from '../pairing.js'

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
