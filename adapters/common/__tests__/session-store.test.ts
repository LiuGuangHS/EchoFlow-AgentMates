import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { SessionStore, SessionStoreError, validateStoredSessionMap } from '../session-store.js'

describe('SessionStore', () => {
  let tmpDir: string
  let store: SessionStore

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-store-'))
    store = new SessionStore(path.join(tmpDir, 'sessions.json'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('returns null for unknown chatId', () => {
    expect(store.get('unknown')).toBeNull()
  })

  it('stores and retrieves a session', () => {
    store.set('chat-1', 'uuid-aaa', '/path/to/project')
    const entry = store.get('chat-1')
    expect(entry).not.toBeNull()
    expect(entry!.sessionId).toBe('uuid-aaa')
    expect(entry!.workDir).toBe('/path/to/project')
  })

  it('overwrites existing entry on set', () => {
    store.set('chat-1', 'uuid-aaa', '/old')
    store.set('chat-1', 'uuid-bbb', '/new')
    expect(store.get('chat-1')!.sessionId).toBe('uuid-bbb')
  })

  it('deletes an entry', () => {
    store.set('chat-1', 'uuid-aaa', '/path')
    store.delete('chat-1')
    expect(store.get('chat-1')).toBeNull()
  })

  it('honors an expected empty binding when a concurrent selection wins', () => {
    const before = store.get('chat')
    store.set('chat', 'selected', '/repo')
    expect(() => store.delete('chat', before)).toThrow('绑定已变更')
    expect(store.get('chat')?.sessionId).toBe('selected')
  })

  it('fences old writers after a same-millisecond rebind to the same session and directory', () => {
    const next = new SessionStore(path.join(tmpDir, 'sessions.json'))
    const clock = spyOn(Date, 'now').mockReturnValue(Date.now())
    try {
      store.set('chat', 'same', '/repo')
      const previous = store.get('chat')!
      next.set('chat', 'same', '/repo', previous)
      const current = next.get('chat')
      expect(() => store.set('chat', 'late', '/repo', previous)).toThrow('绑定已变更')
      expect(() => store.delete('chat', previous)).toThrow('绑定已变更')
      expect(store.get('chat')).toEqual(current)
    } finally {
      clock.mockRestore()
    }
  })

  it('deletes every chat entry bound to a sessionId', () => {
    store.set('chat-1', 'uuid-shared', '/project-a')
    store.set('chat-2', 'uuid-other', '/project-b')
    store.set('chat-3', 'uuid-shared', '/project-c')

    const removed = store.deleteBySessionId('uuid-shared')

    expect(removed.sort()).toEqual(['chat-1', 'chat-3'])
    expect(store.get('chat-1')).toBeNull()
    expect(store.get('chat-3')).toBeNull()
    expect(store.get('chat-2')!.sessionId).toBe('uuid-other')

    const reloaded = new SessionStore(path.join(tmpDir, 'sessions.json'))
    expect(reloaded.get('chat-1')).toBeNull()
    expect(reloaded.get('chat-3')).toBeNull()
    expect(reloaded.get('chat-2')!.sessionId).toBe('uuid-other')
  })

  it('refreshes from disk before reading so running adapters do not reuse deleted mappings', () => {
    store.set('chat-1', 'uuid-stale', '/project')
    const serverSideStore = new SessionStore(path.join(tmpDir, 'sessions.json'))

    expect(serverSideStore.deleteBySessionId('uuid-stale')).toEqual(['chat-1'])

    expect(store.get('chat-1')).toBeNull()
    expect(store.listAll()).toEqual([])
  })

  it('returns an empty list when deleting an unknown sessionId', () => {
    store.set('chat-1', 'uuid-aaa', '/project')

    expect(store.deleteBySessionId('uuid-missing')).toEqual([])
    expect(store.get('chat-1')!.sessionId).toBe('uuid-aaa')
  })

  it('persists to disk and reloads', () => {
    store.set('chat-1', 'uuid-aaa', '/path')

    const store2 = new SessionStore(path.join(tmpDir, 'sessions.json'))
    expect(store2.get('chat-1')!.sessionId).toBe('uuid-aaa')
  })

  it('isolates identical chat IDs by platform and account through restart and server deletion', () => {
    const file = path.join(tmpDir, 'sessions.json')
    const telegram = (accountId: string) => new SessionStore(file, { platform: 'telegram', accountId })
    const wecom = new SessionStore(file, { platform: 'wecom', accountId: '42' })
    const chat = '12345'
    wecom.set(chat, 'shared', '/wecom')
    expect(telegram('42').get(chat)).toBeNull()
    telegram('42').set(chat, 'other', '/telegram')
    expect(telegram('43').get(chat)).toBeNull()
    telegram('43').set(chat, 'shared', '/other-bot')
    expect(telegram('42').get(chat)?.workDir).toBe('/telegram')
    expect(telegram('43').listAll()).toEqual([expect.objectContaining({ chatId: chat, sessionId: 'shared' })])
    expect(wecom.get(chat)?.workDir).toBe('/wecom')
    telegram('42').delete(chat)
    expect(wecom.get(chat)?.sessionId).toBe('shared')
    telegram('42').set(chat, 'keep', '/telegram')
    store.set('old', 'shared', '/legacy')
    expect(new SessionStore(file).deleteBySessionId('shared').sort()).toEqual([chat, chat, 'old'])
    expect(wecom.get(chat)).toBeNull()
    expect(telegram('43').get(chat)).toBeNull()
    expect(store.get('old')).toBeNull()
    expect(telegram('42').get(chat)?.sessionId).toBe('keep')
  })

  it('does not fall back to an unscoped chat when the bot identity is unavailable', () => {
    const file = path.join(tmpDir, 'sessions.json')
    store.set('chat', 'original', '/repo')
    const unknown = new SessionStore(file, { platform: 'slack', accountId: undefined })
    expect(() => unknown.get('chat')).toThrow()
    expect(() => unknown.set('chat', 'other', '/next')).toThrow()
    expect(() => unknown.delete('chat')).toThrow()
    expect(store.get('chat')?.sessionId).toBe('original')
  })

  it('merges a concurrent adapter write instead of losing either binding', async () => {
    const file = path.join(tmpDir, 'sessions.json')
    const lockFile = new URL('../../../src/utils/lockfile.ts', import.meta.url).href
    const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', `
      import { lockSync } from ${JSON.stringify(lockFile)}
      import { writeFileSync } from 'node:fs'
      const file = ${JSON.stringify(file)}
      const release = lockSync(file, { realpath: false })
      try {
        console.log('locked')
        await Bun.sleep(80)
        writeFileSync(file, JSON.stringify({ first: { sessionId: 'saved', workDir: '/repo', updatedAt: 1 } }))
      } finally {
        release()
      }
    `], { cwd: tmpDir, stdout: 'pipe', stderr: 'pipe', timeout: 5000 })
    try {
      const ready = await child.stdout.getReader().read()
      expect(new TextDecoder().decode(ready.value)).toContain('locked')
      store.set('second', 'other', '/other')
      expect(await child.exited, await new Response(child.stderr).text()).toBe(0)
      expect(store.get('first')?.sessionId).toBe('saved')
      expect(store.get('second')?.sessionId).toBe('other')
    } finally {
      if (child.exitCode === null) child.kill()
      await child.exited
    }
  })

  it('handles missing file gracefully', () => {
    const store2 = new SessionStore(path.join(tmpDir, 'nonexistent.json'))
    expect(store2.get('anything')).toBeNull()
  })

  it.each(['create', 'replace', 'remove'])('preserves a legacy writer change after staging: %s', operation => {
    const file = path.join(tmpDir, 'sessions.json')
    if (operation !== 'create') store.set('original', 'old', '/previous')
    const legacy = JSON.stringify({ other: { sessionId: 'new', workDir: '/other', updatedAt: 2 } })
    const write = fs.writeFileSync
    const staged = spyOn(fs, 'writeFileSync').mockImplementationOnce((target, data, options) => {
      write(target, data, options)
      if (operation === 'remove') {
        fs.unlinkSync(file)
      } else {
        write(file + '.legacy', legacy)
        fs.renameSync(file + '.legacy', file)
      }
    })
    try {
      expect(() => store.set('mine', 'late', '/mine')).toThrow(SessionStoreError)
    } finally {
      staged.mockRestore()
    }
    expect(fs.readdirSync(tmpDir)).toEqual(operation === 'remove' ? [] : ['sessions.json'])
    if (operation !== 'remove') expect(fs.readFileSync(file, 'utf8')).toBe(legacy)
    store.set('retry', 'retry', '/mine')
    expect(store.get('mine')).toBeNull()
    if (operation !== 'remove') expect(store.get('other')?.sessionId).toBe('new')
  })

  it.each([false, true])('stops after losing the writer lock and leaves a successor intact: %s', successor => {
    const file = path.join(tmpDir, 'sessions.json')
    const lock = file + '.lock'
    store.set('chat', 'before', '/repo')
    const original = fs.readFileSync(file)
    const write = fs.writeFileSync
    const staged = spyOn(fs, 'writeFileSync').mockImplementationOnce((target, data, options) => {
      write(target, data, options)
      fs.renameSync(lock, lock + '.old')
      if (successor) fs.mkdirSync(lock)
    })
    try {
      expect(store.deleteBySessionId('before')).toEqual([])
    } finally {
      staged.mockRestore()
    }
    expect(fs.existsSync(lock)).toBe(successor)
    expect(fs.readFileSync(file)).toEqual(original)
    expect(fs.readdirSync(tmpDir).some(name => name.includes('.tmp.'))).toBe(false)
    if (successor) fs.rmdirSync(lock)
    expect(store.deleteBySessionId('before')).toEqual(['chat'])
  })

  it('does not release a successor when lock ownership cannot be read', () => {
    const lock = path.join(tmpDir, 'sessions.json.lock')
    const stat = fs.lstatSync
    const check = spyOn(fs, 'lstatSync').mockImplementationOnce(((...args: Parameters<typeof stat>) => {
      if (args[0] !== lock) return stat(...args)
      fs.renameSync(lock, lock + '.previous')
      fs.mkdirSync(lock)
      throw Object.assign(new Error('metadata unavailable'), { code: 'EIO' })
    }) as typeof stat)
    try {
      expect(() => store.set('chat', 'unexpected', '/repo')).toThrow(SessionStoreError)
      expect(fs.existsSync(lock)).toBe(true)
    } finally {
      check.mockRestore()
    }
  })

  it('bounds lock contention when the wall clock is frozen', () => {
    const file = path.join(tmpDir, 'sessions.json')
    fs.mkdirSync(file + '.lock')
    const frozen = Date.now()
    const deadline = performance.now() + 1500
    let watchdogFired = false
    const clock = spyOn(Date, 'now').mockImplementation(() => {
      // Thaw only to let a broken synchronous retry loop unwind.
      if (performance.now() < deadline) return frozen
      watchdogFired = true
      return frozen + 2000
    })
    try {
      expect(() => store.set('chat', 'unexpected', '/repo')).toThrow('无法锁定会话绑定')
      expect(watchdogFired).toBe(false)
    } finally {
      clock.mockRestore()
    }
    expect(fs.readdirSync(tmpDir)).toEqual(['sessions.json.lock'])
  })

  it.each(['EIO', 'ENOENT'])('preserves all bindings on a read error (%s) and recovers on the next read', code => {
    store.set('one', 'first', '/original')
    store.set('two', 'second', '/other')
    const file = path.join(tmpDir, 'sessions.json')
    const original = fs.readFileSync(file)
    const read = fs.readFileSync
    const unavailable = spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof read>) => {
      if (args[0] === file) throw Object.assign(new Error('fixture read failure'), { code })
      return read(...args)
    }) as typeof read)
    try {
      expect(() => store.set('new', 'replacement', '/next')).toThrow()
      expect(() => store.delete('one')).toThrow()
      expect(() => store.get('one')).toThrow()
      expect(store.deleteBySessionId('first')).toEqual([])
    } finally {
      unavailable.mockRestore()
    }
    expect(fs.readFileSync(file)).toEqual(original)
    expect(store.get('one')?.sessionId).toBe('first')
    expect(store.get('two')?.sessionId).toBe('second')
  })

  it.each(['{"one":', 'null', '[]', '{"schemaVersion":2}', '{"one":{"sessionId":"x"}}'])(
    'refuses to replace an unreadable or unsupported map: %s', raw => {
      const file = path.join(tmpDir, 'sessions.json')
      fs.writeFileSync(file, raw)
      expect(() => store.set('other', 'replacement', '/next')).toThrow()
      expect(() => store.delete('one')).toThrow()
      expect(fs.readFileSync(file, 'utf8')).toBe(raw)
    },
  )

  it('preserves extension fields in the original flat map across edits and restarts', () => {
    const file = path.join(tmpDir, 'sessions.json')
    const one = { sessionId: 'first', workDir: '/repo', updatedAt: 1, future: { keep: true } }
    const two = { sessionId: 'second', workDir: '/other', updatedAt: 2, extra: 'keep' }
    fs.writeFileSync(file, JSON.stringify({ one, two }))
    expect(store.get('one')).toEqual(one)
    store.set('one', 'changed', '/next')
    const restarted = new SessionStore(file)
    expect(restarted.get('one')).toMatchObject({ sessionId: 'changed', workDir: '/next', future: one.future })
    expect(restarted.get('two')).toEqual(two)
  })

  it('keeps exact extension numbers across rebinding, removal and reload of a flat map', () => {
    const file = path.join(tmpDir, 'sessions.json')
    fs.writeFileSync(file, `{
      "other": {"sessionId":"old","workDir":"/first","updatedAt":1,"futureId":9007199254740992},
      "keep": {"sessionId":"saved","workDir":"/repo","updatedAt":2.7500000000000001,
        "futureId":9007199254740993,"extension":{"weight":1.0000000000000001}}
    }`)
    store.set('other', 'retired', '/next')
    expect(fs.readFileSync(file, 'utf8')).toMatch(/"futureId":\s*9007199254740993\b/)

    const restarted = new SessionStore(file)
    expect(restarted.get('keep')?.updatedAt).toBe(2.75)
    expect(restarted.deleteBySessionId('retired', { strict: true })).toEqual(['other'])
    restarted.set('other', 'new', '/other')
    restarted.set('keep', 'changed', '/updated', restarted.get('keep'))
    expect(store.listAll().map(entry => entry.chatId)).toEqual(['keep', 'other'])
    const raw = fs.readFileSync(file, 'utf8')
    expect(raw).toMatch(/"futureId":\s*9007199254740993\b/)
    expect(raw).toMatch(/"weight":\s*1\.0000000000000001\b/)
    expect(raw).not.toContain('9007199254740992')
  })

  it('validates both legacy and scoped rows with the same rules for migration and restore', () => {
    const file = path.join(tmpDir, 'sessions.json')
    store.set('chat', 'old', '/repo')
    new SessionStore(file, { platform: 'wechat', accountId: 'bot' }).set('chat', 'new', '/next')
    const fixture = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(Object.fromEntries(validateStoredSessionMap(fixture))).toEqual(fixture)
    expect(() => validateStoredSessionMap({ ...fixture, ['\0im2:' + 'a'.repeat(64) + '\0chat']: fixture.chat })).toThrow()
    expect(() => validateStoredSessionMap({ ...fixture, ['\0im1:short\0chat']: fixture.chat })).toThrow()
    expect(() => validateStoredSessionMap({ ...fixture, broken: { ...fixture.chat, workDir: '' } })).toThrow()
  })

  it('leaves an unknown partition version untouched, including during server cleanup', () => {
    const file = path.join(tmpDir, 'sessions.json')
    const entry = { sessionId: 'saved', workDir: '/repo', updatedAt: 1 }
    const raw = JSON.stringify({ ['\0im2:' + 'a'.repeat(64) + '\0chat']: entry })
    fs.writeFileSync(file, raw)
    expect(() => store.set('other', 'new', '/next')).toThrow()
    expect(store.deleteBySessionId('saved')).toEqual([])
    expect(() => store.deleteBySessionId('saved', { strict: true })).toThrow(SessionStoreError)
    expect(fs.readFileSync(file, 'utf8')).toBe(raw)
  })

  it('does not write back replacement characters on invalid UTF-8', () => {
    const file = path.join(tmpDir, 'sessions.json')
    const bytes = Buffer.from('{"chat":{"sessionId":"saved","workDir":"/repo","updatedAt":1}}')
    bytes[bytes.indexOf('repo')] = 0xff
    fs.writeFileSync(file, bytes)
    expect(() => store.set('other', 'new', '/next')).toThrow()
    expect(fs.readFileSync(file)).toEqual(bytes)
  })

  it('does not report a completed server cleanup if publishing the removal fails', () => {
    const file = path.join(tmpDir, 'sessions.json')
    const bot = new SessionStore(file, { platform: 'wechat', accountId: 'fixture' })
    bot.set('chat', 'before', '/repo')
    const original = fs.readFileSync(file)
    const publish = spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('busy'), { code: 'EEXIST' })
    })
    try {
      expect(store.deleteBySessionId('before')).toEqual([])
    } finally {
      publish.mockRestore()
    }
    expect(fs.readdirSync(tmpDir)).toEqual(['sessions.json'])
    expect(fs.readFileSync(file)).toEqual(original)
    expect(store.deleteBySessionId('before')).toEqual(['chat'])
    expect(bot.get('chat')).toBeNull()
  })

  it('retains the original and releases the writer after a failed publication', () => {
    store.set('chat', 'before', '/repo')
    const publish = spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('busy') })
    try {
      expect(() => store.set('chat', 'failed', '/next')).toThrow()
    } finally {
      publish.mockRestore()
    }
    expect(fs.readdirSync(tmpDir)).toEqual(['sessions.json'])
    expect(store.get('chat')?.sessionId).toBe('before')
    store.set('chat', 'after', '/next')
    expect(store.get('chat')?.sessionId).toBe('after')
  })

  it('uses CLAUDE_CONFIG_DIR for the default session store path', () => {
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = tmpDir
    try {
      const defaultStore = new SessionStore()
      defaultStore.set('chat-default', 'uuid-default', '/default-project')

      const savedPath = path.join(tmpDir, 'adapter-sessions.json')
      expect(fs.existsSync(savedPath)).toBe(true)
      expect(JSON.parse(fs.readFileSync(savedPath, 'utf8'))['chat-default'].sessionId).toBe('uuid-default')
    } finally {
      if (previousConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR
      } else {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir
      }
    }
  })

  it('lists all entries', () => {
    store.set('chat-1', 'uuid-1', '/a')
    store.set('chat-2', 'uuid-2', '/b')
    const all = store.listAll()
    expect(all).toHaveLength(2)
  })
})
