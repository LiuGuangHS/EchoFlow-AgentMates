import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import { handleAdaptersApi, cleanupStaleWhatsAppLoginDirectories } from '../api/adapters.js'
import { diagnosticsService } from '../services/diagnosticsService.js'
import * as feishuRegistration from '../../../adapters/feishu/registration.js'
import { ApiError } from '../middleware/errorHandler.js'
import * as whatsappProtocol from '../../../adapters/whatsapp/protocol.js'
import { createWhatsAppSocket } from '../../../adapters/whatsapp/session.js'
import { resetFeishuRegistrationsForTest } from '../../../adapters/feishu/registration.js'
import { resetWecomQrLoginsForTest } from '../../../adapters/wecom/qr-auth.js'
import { resetQqQrLoginsForTest, setQqQrConnector, type StartQrConnect } from '../../../adapters/qq/qr-auth.js'
import { adapterService } from '../services/adapterService.js'
import { tryPair } from '../../../adapters/common/pairing.js'
import { offlineFetch } from './helpers/offlineFetch.js'

let tmpDir: string
let originalConfigDir: string | undefined

it('does not report WeChat as connected when there is no desktop owner', async () => {
  const { req, url, segments } = makeRequest('GET', '/api/adapters/wechat/status')
  const response = await handleAdaptersApi(req, url, segments)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toEqual({ state: 'unavailable' })
})

async function setup() {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-adapters-test-'))
  originalConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = tmpDir
}

async function teardown() {
  if (originalConfigDir !== undefined) {
    process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  } else {
    delete process.env.CLAUDE_CONFIG_DIR
  }
  await fs.rm(tmpDir, { recursive: true, force: true })
}

function makeRequest(method: string, pathName: string, body?: Record<string, unknown>) {
  const url = new URL(pathName, 'http://localhost:3456')
  const req = new Request(url.toString(), {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const segments = url.pathname.split('/').filter(Boolean)
  return { req, url, segments }
}

function makeRawRequest(method: string, pathName: string, body: string) {
  const url = new URL(pathName, 'http://localhost:3456')
  const req = new Request(url.toString(), {
    method,
    headers: { 'Content-Type': 'application/json' },
    body,
  })
  return { req, url, segments: url.pathname.split('/').filter(Boolean) }
}

async function writeRawConfig(config: Record<string, unknown>) {
  await fs.writeFile(
    path.join(tmpDir, 'adapters.json'),
    JSON.stringify(config, null, 2),
    { mode: 0o600 },
  )
}

const requireAdapter = createRequire(new URL('../../../adapters/package.json', import.meta.url))

async function writeLinkedWhatsAppCredentials(directory: string, accountJid: string, preLink = false) {
  const { useMultiFileAuthState } = await import(requireAdapter.resolve('@whiskeysockets/baileys'))
  const auth = await useMultiFileAuthState(directory)
  if (preLink) await auth.saveCreds()
  auth.state.creds.me = { id: accountJid }
  await auth.saveCreds()
  return fs.readFile(path.join(directory, 'creds.json'), 'utf8')
}

async function writeRelocation(retiredRoot: string) {
  const internalDir = path.join(tmpDir, 'echoflow-code')
  await fs.mkdir(internalDir)
  await fs.writeFile(path.join(internalDir, 'storage-relocations.json'), JSON.stringify({
    version: 2, previousRoots: [retiredRoot], mappings: [{ from: retiredRoot, to: '.' }],
  }))
}

describe('Adapters API', () => {
  beforeEach(setup)
  afterEach(teardown)

  describe('adapters.json writeback', () => {
    const file = () => path.join(tmpDir, 'adapters.json')

    it.each([
      ['damaged UTF-8 inside a string', Buffer.from('{"unknown":"\xff"}', 'latin1')],
      ['array root', Buffer.from('[{"other":true}]')],
      ['malformed pairing list', Buffer.from('{"qq":{"pairedUsers":[{}]}}')],
      ['unknown schema', Buffer.from('{"schemaVersion":99,"future":true}')],
      ['unknown version', Buffer.from('{"version":99,"future":true}')],
      ['duplicate platform', Buffer.from('{"qq":{"appId":"previous"},"qq":{}}')],
      ['truncated JSON', Buffer.from('{"telegram":')],
    ] as const)('preserves the original on a settings PUT with %s', async (_, original) => {
      await fs.writeFile(file(), original)
      const put = makeRequest('PUT', '/api/adapters', { defaultProjectDir: '/fixture' })
      const response = await handleAdaptersApi(put.req, put.url, put.segments)
      expect(response.ok).toBe(false)
      expect(await fs.readFile(file())).toEqual(original)
      expect(await fs.readdir(tmpDir)).toEqual(['adapters.json'])
    })

    it('isolates notification recipients without relaxing configuration edits', async () => {
      await writeRawConfig({
        feishu: { appId: 'fixture', appSecret: 'secret', domain: 'invalid', allowedUsers: ['alice'] },
        telegram: {
          botToken: 'fixture-only', allowedUsers: [null, 702, {}], defaultWorkDir: '/private',
          pairedUsers: [null, { userId: '701' }, { userId: 703, pairedAt: 'invalid' }],
        },
        slack: { botToken: 'other-secret' },
      })
      const before = await fs.readFile(file())
      expect(await adapterService.getRawConfig('notifications')).toEqual({
        telegram: { botToken: 'fixture-only', allowedUsers: [702], pairedUsers: [{ userId: '701' }] },
      })
      await expect(adapterService.getConfig()).rejects.toThrow('Failed to read adapter config')
      await expect(adapterService.updateSettings({ defaultProjectDir: '/new' })).rejects.toThrow()
      expect(await fs.readFile(file())).toEqual(before)
    })

    it.each([
      '{"version":1,"telegram":{"botToken":"fixture"}}',
      '{"schemaVersion":2,"telegram":{"botToken":"fixture"}}',
      '{"telegram":{"allowedUsers":[1],"allowedUsers":[2]}}',
      '[{}]',
    ])('refuses ambiguous or unsupported notification configuration %s', async raw => {
      await fs.writeFile(file(), raw)
      await expect(adapterService.getRawConfig('notifications')).rejects.toThrow('Failed to read adapter config')
      expect(await fs.readFile(file(), 'utf8')).toBe(raw)
    })

    it('reads a BOM and carries legacy IDs and unknown fields through a masked save', async () => {
      const telegram = { botToken: 'fixture-secret', allowedUsers: [7, '8'], pairedUsers: [{ userId: '9', extra: 1 }] }
      const original = { telegram, future: { version: 99, label: '保留�' } }
      await fs.writeFile(file(), '\uFEFF' + JSON.stringify(original))
      const config = await adapterService.getConfig()
      expect(config.telegram?.botToken).toBe('****cret')
      await adapterService.updateSettings({ telegram: { botToken: config.telegram?.botToken, defaultWorkDir: '/fixture' } })
      const expected = { ...original, telegram: { ...telegram, defaultWorkDir: '/fixture' } }
      expect(await adapterService.getRawConfig()).toStrictEqual<typeof expected>(expected)
      expect(JSON.parse(await fs.readFile(file(), 'utf8'))).toStrictEqual(expected)
    })

    it('rejects a settings change that would make the stored configuration unreadable', async () => {
      await writeRawConfig({ keep: true })
      const original = await fs.readFile(file())
      const put = makeRequest('PUT', '/api/adapters', { defaultProjectDir: 'bad\0path' })
      expect((await handleAdaptersApi(put.req, put.url, put.segments)).status).toBe(400)
      expect(await fs.readFile(file())).toEqual(original)
    })

    it('preserves unknown numeric identifiers through a settings update', async () => {
      await fs.writeFile(file(), '{"extension":{"id":9007199254740993}}')
      const put = makeRequest('PUT', '/api/adapters', { defaultProjectDir: '/fixture' })
      expect((await handleAdaptersApi(put.req, put.url, put.segments)).status).toBe(200)
      expect(await fs.readFile(file(), 'utf8')).toContain('9007199254740993')
    })

    it('keeps a newer WhatsApp identity written between confirmation and persist', async () => {
      const whatsapp = { accountJid: 'fixture@s.whatsapp.net', bindingId: 'confirmed' }
      const newer = { whatsapp: { ...whatsapp, bindingId: 'new-login' }, extra: 'newer' }
      await writeRawConfig({ whatsapp })
      let confirmations = 0
      await expect(adapterService.updateConfig({ whatsapp: { bindingId: undefined } }, async (current, persist) => {
        confirmations++
        expect(current).toEqual(whatsapp)
        await writeRawConfig(newer)
        await persist()
      })).rejects.toMatchObject({ statusCode: 409 })
      expect(confirmations).toBe(1)
      expect(await adapterService.getRawConfig()).toEqual(newer)
    })

    it.each(['create', 'replace', 'remove', 'lease'])('fences a late %s after staging', async change => {
      const original = JSON.stringify({ telegram: { pairedUsers: [{ userId: 7 }] } })
      const newer = JSON.stringify({ telegram: { pairedUsers: [{ userId: 8 }] }, extra: true })
      if (change !== 'create') await fs.writeFile(file(), original)
      const write = fs.writeFile
      const staged = spyOn(fs, 'writeFile').mockImplementationOnce(async (...args) => {
        await write(...args)
        if (change === 'lease') {
          await fs.rename(file() + '.lock', file() + '.retired')
          await fs.mkdir(file() + '.lock')
        } else if (change === 'remove') await fs.unlink(file())
        else await write(file(), newer)
      })
      try {
        const update = change === 'create' ? adapterService.updateSettings({ defaultProjectDir: '/fixture' })
          : adapterService.removePairedUser('telegram', 7, null)
        await expect(update).rejects.toThrow()
        expect(staged).toHaveBeenCalledTimes(1)
      } finally { staged.mockRestore() }
      if (change === 'remove') await expect(fs.lstat(file())).rejects.toMatchObject({ code: 'ENOENT' })
      else expect(await fs.readFile(file(), 'utf8')).toBe(change === 'lease' ? original : newer)
      if (change === 'lease') expect((await fs.stat(file() + '.lock')).isDirectory()).toBe(true)
      expect((await fs.readdir(tmpDir)).filter(name => name.includes('.tmp'))).toEqual([])
    })

    it.skipIf(process.platform === 'win32')('preserves a byte-identical symlink substituted after staging', async () => {
      const original = '{"keep":1}'
      await fs.writeFile(file(), original)
      const write = fs.writeFile
      const stage = spyOn(fs, 'writeFile').mockImplementationOnce(async (...args) => {
        await write(...args)
        await fs.rename(file(), path.join(tmpDir, 'other.json'))
        await fs.symlink('other.json', file())
      })
      try {
        await expect(adapterService.updateConfig({ defaultProjectDir: '/fixture' })).rejects.toMatchObject({ statusCode: 409 })
      } finally { stage.mockRestore() }
      expect(await fs.readlink(file())).toBe('other.json')
      expect(await fs.readFile(file(), 'utf8')).toBe(original)
    })

    it.skipIf(process.platform === 'win32')('preserves live and dangling config symlinks and their targets', async () => {
      const target = path.join(tmpDir, 'other.json')
      await fs.symlink('other.json', file())
      for (const linked of [false, true]) {
        if (linked) await fs.writeFile(target, '{"keep":1}')
        await expect(adapterService.updateConfig({ defaultProjectDir: '/fixture' })).rejects.toThrow()
        expect(await fs.readlink(file())).toBe('other.json')
        if (linked) expect(await fs.readFile(target, 'utf8')).toBe('{"keep":1}')
        else await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' })
      }
    })
  })

  it('rejects incomplete credential changes and preserves the previous complete identity', async () => {
    const before = { feishu: { appId: 'old', appSecret: 'fixture-secret' }, other: { keep: true } }
    await writeRawConfig(before)
    for (const patch of [
      { feishu: { appId: 'new', appSecret: '****cret' } },
      { dingtalk: { clientId: 'id' } },
      { slack: { botToken: 'token', appToken: '  ' } },
      { wecom: { botId: 'id', secret: '****' } },
      { qq: { appSecret: 'fixture' } },
    ]) {
      const { req, url, segments } = makeRequest('PUT', '/api/adapters', patch)
      expect((await handleAdaptersApi(req, url, segments)).status).toBe(400)
      expect(JSON.parse(await fs.readFile(path.join(tmpDir, 'adapters.json'), 'utf8'))).toEqual(before)
    }
  })

  it('masks WeChat bot tokens in GET responses', async () => {
    await writeRawConfig({
      wechat: {
        accountId: 'bot-1',
        botToken: 'wechat-secret-token',
        baseUrl: 'https://ilinkai.weixin.qq.com',
        userId: 'wx-user',
        pairedUsers: [{ userId: 'wx-user', displayName: 'WeChat User', pairedAt: 1 }],
      },
    })

    const get = makeRequest('GET', '/api/adapters')
    const res = await handleAdaptersApi(get.req, get.url, get.segments)
    expect(res.status).toBe(200)
    const json = await res.json() as any
    expect(json.wechat.botToken).toBe('****oken')
    expect(json.wechat.accountId).toBe('bot-1')
  })

  it('writes adapter credentials with owner-only permissions', async () => {
    const put = makeRequest('PUT', '/api/adapters', {
      telegram: {
        botToken: 'telegram-secret-token',
      },
    })
    expect((await handleAdaptersApi(put.req, put.url, put.segments)).status).toBe(200)

    const configPath = path.join(tmpDir, 'adapters.json')
    const stat = await fs.stat(configPath)
    if (process.platform === 'win32') {
      expect(stat.isFile()).toBe(true)
      return
    }
    expect(stat.mode & 0o777).toBe(0o600)
  })

  it('masks and preserves DingTalk client secrets', async () => {
    const pairedUsers = [{ userId: 'ding-user', displayName: 'DingTalk User', pairedAt: 1 }]
    await writeRawConfig({ dingtalk: { pairedUsers } })
    const put = makeRequest('PUT', '/api/adapters', {
      dingtalk: {
        clientId: 'ding-client-1',
        clientSecret: 'dingtalk-client-secret',
        permissionCardTemplateId: 'permission-template',
        pairedUsers,
      },
    })
    expect((await handleAdaptersApi(put.req, put.url, put.segments)).status).toBe(200)

    const get = makeRequest('GET', '/api/adapters')
    const res = await handleAdaptersApi(get.req, get.url, get.segments)
    expect(res.status).toBe(200)
    const json = await res.json() as any
    expect(json.dingtalk.clientSecret).toBe('****cret')
    expect(json.dingtalk.clientId).toBe('ding-client-1')
    expect(json.dingtalk.permissionCardTemplateId).toBe('permission-template')

    const maskedPut = makeRequest('PUT', '/api/adapters', {
      dingtalk: {
        clientSecret: json.dingtalk.clientSecret,
        allowedUsers: ['ding-user'],
      },
    })
    expect((await handleAdaptersApi(maskedPut.req, maskedPut.url, maskedPut.segments)).status).toBe(200)

    const raw = JSON.parse(await fs.readFile(path.join(tmpDir, 'adapters.json'), 'utf-8')) as any
    expect(raw.dingtalk.clientSecret).toBe('dingtalk-client-secret')
    expect(raw.dingtalk.allowedUsers).toEqual(['ding-user'])
    expect(raw.dingtalk.permissionCardTemplateId).toBe('permission-template')
  })

  it('revokes a WeChat QR start before the session key reaches the client', async () => {
    const delayed = Promise.withResolvers<Response>()
    const vendor = spyOn(globalThis, 'fetch').mockReturnValueOnce(delayed.promise)
    const start = makeRequest('POST', '/api/adapters/wechat/login/start')
    const unbind = makeRequest('POST', '/api/adapters/wechat/unbind')
    const pending = handleAdaptersApi(start.req, start.url, start.segments)
    try {
      expect(vendor).toHaveBeenCalledTimes(1)
      expect((await handleAdaptersApi(unbind.req, unbind.url, unbind.segments)).status).toBe(200)
      delayed.resolve(Response.json({ qrcode: 'fixture', qrcode_img_content: 'obsolete' }))
      const response = await pending
      expect(response.status).toBe(499)
      expect(await response.text()).not.toContain('obsolete')
      expect(vendor.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    } finally {
      delayed.resolve(Response.json({}))
      await pending
      vendor.mockRestore()
    }
  })

  it('revokes an outstanding WeChat poll on unbind and keeps the next gateway binding', async () => {
    const code = { qrcode: 'fixture', qrcode_img_content: 'fixture-url' }
    const pending = Promise.withResolvers<Response>()
    const polling = Promise.withResolvers<AbortSignal | null | undefined>()
    const vendor = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected QR request'))
      .mockResolvedValueOnce(Response.json(code))
      .mockImplementationOnce(offlineFetch(async (_input, init) => {
        polling.resolve(init?.signal)
        return pending.promise
      }))
      .mockResolvedValueOnce(Response.json(code))
      .mockResolvedValueOnce(Response.json({ status: 'scaned_but_redirect', redirect_host: 'gateway.fixture.invalid' }))
      .mockRejectedValueOnce(new Error('temporary outage'))
      .mockResolvedValueOnce(Response.json({ status: 'scaned' }))
      .mockResolvedValueOnce(Response.json({ status: 'confirmed', ilink_bot_id: 'new', bot_token: 'fixture-token' }))
    async function post(action: string, sessionKey?: string) {
      const { req, url, segments } = makeRequest('POST', '/api/adapters/wechat/' + action, { sessionKey })
      const response = await handleAdaptersApi(req, url, segments)
      expect(response.status).toBe(200)
      return await response.json() as { sessionKey?: string; status?: string }
    }
    let late: ReturnType<typeof post> | undefined
    try {
      await writeRawConfig({ wechat: { defaultWorkDir: 'keep' }, other: { keep: true } })
      const old = await post('login/start')
      late = post('login/poll', old.sessionKey)
      const signal = await polling.promise
      const concurrent = await post('login/poll', old.sessionKey)
      expect(concurrent).toMatchObject({ connected: false, status: 'wait' })
      expect(vendor).toHaveBeenCalledTimes(2)
      await post('unbind')
      const next = await post('login/start')
      const poll = () => post('login/poll', next.sessionKey)
      expect((await poll()).status).toBe('scaned_but_redirect')
      expect((await poll()).status).toBe('wait')
      expect((await poll()).status).toBe('scaned')
      expect(await poll()).toMatchObject({
        wechat: { accountId: 'new', botToken: '****oken', baseUrl: 'https://gateway.fixture.invalid', defaultWorkDir: 'keep' },
      })
      expect(new URL(String(vendor.mock.calls.at(-1)?.[0])).hostname).toBe('gateway.fixture.invalid')
      pending.resolve(Response.json({ status: 'confirmed', ilink_bot_id: 'old', bot_token: 'fixture-old' }))
      expect(await late).toMatchObject({ connected: false, status: 'not_started' })
      expect(signal?.aborted).toBe(true)
      expect((await post('login/poll', old.sessionKey)).status).toBe('not_started')
      expect(await adapterService.getRawConfig()).toMatchObject({ wechat: { accountId: 'new' }, other: { keep: true } })
    } finally {
      pending.resolve(Response.json({ status: 'expired' }))
      await late?.catch(() => {})
      vendor.mockRestore()
    }
  })

  it('clears WeChat credentials on unbind', async () => {
    await writeRawConfig({
      wechat: {
        accountId: 'bot-1',
        botToken: 'wechat-secret-token',
        userId: 'wx-user',
        allowedUsers: ['wx-allowed-user'],
        pairedUsers: [{ userId: 'wx-user', displayName: 'WeChat User', pairedAt: 1 }],
      },
    })

    const unbind = makeRequest('POST', '/api/adapters/wechat/unbind')
    const res = await handleAdaptersApi(unbind.req, unbind.url, unbind.segments)
    expect(res.status).toBe(200)
    const json = await res.json() as any
    expect(json.wechat.botToken).toBeUndefined()
    expect(json.wechat.accountId).toBeUndefined()
    expect(json.wechat.userId).toBeUndefined()
    expect(json.wechat.allowedUsers).toEqual([])
    expect(json.wechat.pairedUsers).toEqual([])
  })

  it('clears DingTalk credentials on unbind', async () => {
    const pairedUsers = [{ userId: 'ding-user', displayName: 'DingTalk User', pairedAt: 1 }]
    await writeRawConfig({ dingtalk: { pairedUsers } })
    const put = makeRequest('PUT', '/api/adapters', {
      dingtalk: {
        clientId: 'ding-client-1',
        clientSecret: 'dingtalk-client-secret',
        allowedUsers: ['ding-allowed-user'],
        permissionCardTemplateId: 'permission-template',
        pairedUsers,
      },
    })
    await handleAdaptersApi(put.req, put.url, put.segments)

    const unbind = makeRequest('POST', '/api/adapters/dingtalk/unbind')
    const res = await handleAdaptersApi(unbind.req, unbind.url, unbind.segments)
    expect(res.status).toBe(200)
    const json = await res.json() as any
    expect(json.dingtalk.clientId).toBeUndefined()
    expect(json.dingtalk.clientSecret).toBeUndefined()
    expect(json.dingtalk.allowedUsers).toEqual([])
    expect(json.dingtalk.permissionCardTemplateId).toBeUndefined()
    expect(json.dingtalk.pairedUsers).toEqual([])
  })

  it('stores and clears WhatsApp account binding', async () => {
    const authDir = path.join(tmpDir, 'whatsapp-auth', 'default')
    await fs.mkdir(authDir, { recursive: true })
    await fs.writeFile(path.join(authDir, 'creds.json'), '{}')
    await writeRawConfig({
      whatsapp: {
        accountJid: '15551234567@s.whatsapp.net',
        authDir,
        allowedUsers: ['15550000000@s.whatsapp.net'],
        pairedUsers: [{ userId: '15551234567@s.whatsapp.net', displayName: 'WhatsApp User', pairedAt: 1 }],
      },
    })

    const get = makeRequest('GET', '/api/adapters')
    const getRes = await handleAdaptersApi(get.req, get.url, get.segments)
    const before = await getRes.json() as any
    expect(before.whatsapp.accountJid).toBe('15551234567@s.whatsapp.net')
    expect(before.whatsapp.authDir).toBe(authDir)

    const unbind = makeRequest('POST', '/api/adapters/whatsapp/unbind', { accountJid: before.whatsapp.accountJid, bindingId: null })
    const res = await handleAdaptersApi(unbind.req, unbind.url, unbind.segments)
    expect(res.status).toBe(200)
    const json = await res.json() as any
    expect(json.whatsapp.accountJid).toBeUndefined()
    expect(json.whatsapp.allowedUsers).toEqual([])
    expect(json.whatsapp.pairedUsers).toEqual([])
    await expect(fs.stat(path.join(authDir, 'creds.json'))).rejects.toThrow()
  })

  it('clears migrated WhatsApp credentials when the binding still refers to the retired root', async () => {
    const retiredRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'whatsapp-retired-'))
    try {
      const retiredAuthDir = path.join(retiredRoot, 'whatsapp-auth', 'paired')
      const migratedAuthDir = path.join(tmpDir, 'whatsapp-auth', 'paired')
      for (const directory of [retiredAuthDir, migratedAuthDir]) {
        await fs.mkdir(directory, { recursive: true })
        await fs.writeFile(path.join(directory, 'creds.json'), '{}')
      }
      await writeRelocation(retiredRoot)
      await writeRawConfig({ whatsapp: { accountJid: 'fixture@s.whatsapp.net', authDir: retiredAuthDir } })

      const unbind = makeRequest('POST', '/api/adapters/whatsapp/unbind', { accountJid: 'fixture@s.whatsapp.net', bindingId: null })
      const response = await handleAdaptersApi(unbind.req, unbind.url, unbind.segments)
      expect(response.status).toBe(200)
      const whatsapp = (await response.json() as any).whatsapp
      expect(whatsapp.accountJid).toBeUndefined()
      expect(whatsapp.authDir).toBe(path.join(tmpDir, 'whatsapp-auth', 'default'))
      await expect(fs.stat(migratedAuthDir)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await fs.readFile(path.join(retiredAuthDir, 'creds.json'), 'utf8')).toBe('{}')
    } finally {
      await fs.rm(retiredRoot, { recursive: true, force: true })
    }
  })

  it('rejects malformed and binding-owned config fields', async () => {
    for (const request of [
      makeRawRequest('PUT', '/api/adapters', 'null'),
      makeRawRequest('PUT', '/api/adapters', '[]'),
      makeRawRequest('PUT', '/api/adapters', '{broken'),
      makeRequest('PUT', '/api/adapters', { feishu: { streamingCard: 'yes' } }),
      makeRequest('PUT', '/api/adapters', { telegram: { allowedUsers: [-1] } }),
      makeRequest('PUT', '/api/adapters', { wechat: { botToken: 'not-allowed' } }),
      makeRequest('PUT', '/api/adapters', { whatsapp: { authDir: '/tmp/not-allowed' } }),
      makeRequest('PUT', '/api/adapters', { whatsapp: { bindingId: 'not-allowed' } }),
    ]) {
      const response = await handleAdaptersApi(request.req, request.url, request.segments)
      expect(response.status).toBe(400)
    }
    await expect(fs.stat(path.join(tmpDir, 'adapters.json'))).rejects.toThrow()
  })

  // #1191: the IM path boundary is configured separately from the default project,
  // globally and per platform.
  it('persists allowed project roots globally and per platform', async () => {
    const request = makeRequest('PUT', '/api/adapters', {
      allowedProjectRoots: ['~/work', '/srv/projects'],
      feishu: { allowedProjectRoots: ['~/work/only-this'] },
    })
    const response = await handleAdaptersApi(request.req, request.url, request.segments)
    expect(response.status).toBe(200)

    const saved = JSON.parse(await fs.readFile(path.join(tmpDir, 'adapters.json'), 'utf-8'))
    expect(saved.allowedProjectRoots).toEqual(['~/work', '/srv/projects'])
    expect(saved.feishu.allowedProjectRoots).toEqual(['~/work/only-this'])

    // The settings UI reads these back from GET; masking must not drop them.
    const read = makeRequest('GET', '/api/adapters')
    const config = await (await handleAdaptersApi(read.req, read.url, read.segments)).json() as Record<string, any>
    expect(config.allowedProjectRoots).toEqual(['~/work', '/srv/projects'])
    expect(config.feishu.allowedProjectRoots).toEqual(['~/work/only-this'])
  })

  it('rejects malformed allowed project roots', async () => {
    for (const request of [
      makeRequest('PUT', '/api/adapters', { allowedProjectRoots: '/not-an-array' }),
      makeRequest('PUT', '/api/adapters', { allowedProjectRoots: [''] }),
      makeRequest('PUT', '/api/adapters', { allowedProjectRoots: [123] }),
      makeRequest('PUT', '/api/adapters', { telegram: { allowedProjectRoots: [null] } }),
    ]) {
      const response = await handleAdaptersApi(request.req, request.url, request.segments)
      expect(response.status).toBe(400)
    }
    await expect(fs.stat(path.join(tmpDir, 'adapters.json'))).rejects.toThrow()
  })

  it('rejects malformed QR polling payloads before invoking platform protocols', async () => {
    for (const request of [
      makeRawRequest('POST', '/api/adapters/wechat/login/poll', 'null'),
      makeRawRequest('POST', '/api/adapters/wechat/login/poll', '{broken'),
      makeRawRequest('POST', '/api/adapters/whatsapp/login/poll', '[]'),
      makeRequest('POST', '/api/adapters/dingtalk/registration/poll', { deviceCode: '' }),
    ]) {
      const response = await handleAdaptersApi(request.req, request.url, request.segments)
      expect(response.status).toBe(400)
    }
  })

  it('never substitutes the default WhatsApp account for an unsupported explicit directory', async () => {
    await writeRawConfig({ whatsapp: { authDir: path.join(tmpDir, 'custom') } })
    const start = spyOn(whatsappProtocol, 'startWhatsAppLoginWithQr').mockRejectedValue(new Error('Unexpected login'))
    try {
      const { req, url, segments } = makeRequest('POST', '/api/adapters/whatsapp/login/start')
      expect((await handleAdaptersApi(req, url, segments)).status).toBe(400)
      expect(start).not.toHaveBeenCalled()
    } finally { start.mockRestore() }
  })

  describe('WhatsApp staging lifetime', () => {
    const root = () => path.join(tmpDir, 'whatsapp-auth')
    const target = () => path.join(root(), 'default')
    const stages = new Map<string, string>()
    const credentials = new Map<string, string>()
    const jid = (key: string) => key.replace('fixture-', '1555010000') + '@s.whatsapp.net'

    function fixtureCredentials(sessionKey: string) {
      const expected = credentials.get(sessionKey)
      if (expected === undefined) throw new Error(`Missing credentials for ${sessionKey}`)
      return expected
    }

    function post(action: string, sessionKey?: string, bindingId: string | null = null) {
      const body = action === 'unbind' ? { accountJid: sessionKey, bindingId } : { sessionKey }
      const { req, url, segments } = makeRequest('POST', '/api/adapters/whatsapp/' + action, body)
      return handleAdaptersApi(req, url, segments)
    }

    function success(sessionKey: string) {
      return { connected: true as const, accountJid: jid(sessionKey), authDir: stages.get(sessionKey)!, message: 'ok' }
    }

    async function startFixture({ authDir }: { authDir: string }) {
      const sessionKey = 'fixture-' + stages.size
      stages.set(sessionKey, authDir)
      await fs.mkdir(authDir, { recursive: true })
      credentials.set(sessionKey, await writeLinkedWhatsAppCredentials(authDir, jid(sessionKey), true))
      return { sessionKey, message: 'waiting' }
    }

    beforeEach(async () => {
      stages.clear()
      credentials.clear()
      await writeRawConfig({ whatsapp: { authDir: target(), defaultWorkDir: 'keep' }, other: { keep: true } })
      spyOn(whatsappProtocol, 'startWhatsAppLoginWithQr').mockImplementation(startFixture)
      spyOn(whatsappProtocol, 'pollWhatsAppLoginWithQr').mockImplementation(async ({ sessionKey }) => success(sessionKey))
    })

    afterEach(() => {
      spyOn(whatsappProtocol, 'startWhatsAppLoginWithQr').mockRestore()
      spyOn(whatsappProtocol, 'pollWhatsAppLoginWithQr').mockRestore()
    })

    it.each(['torn', 'invalid UTF-8', 'other account', 'missing sync key'])('preserves live WhatsApp credentials on an invalid staging file (%s)', async fault => {
      const config = { whatsapp: { authDir: target(), accountJid: jid('fixture-9') } }
      await writeRawConfig(config)
      const original = await writeLinkedWhatsAppCredentials(target(), config.whatsapp.accountJid)
      expect((await post('login/start')).status).toBe(200)
      const file = path.join(stages.get('fixture-0')!, 'creds.json')
      const creds = JSON.parse(await fs.readFile(file, 'utf8'))
      if (fault === 'other account') creds.me.id = jid('fixture-8')
      if (fault === 'missing sync key') creds.myAppStateKeyId = 'missing'
      const bytes = Buffer.from(fault === 'torn' ? '{"me":' : JSON.stringify({ ...creds, note: 'fixture' }))
      if (fault === 'invalid UTF-8') bytes[bytes.lastIndexOf('fixture')] = 0xff
      await fs.writeFile(file, bytes)
      const result = await post('login/poll', 'fixture-0')
      expect(await adapterService.getRawConfig()).toEqual(config)
      expect(await fs.readFile(path.join(target(), 'creds.json'), 'utf8') === original).toBe(true)
      expect(result.status).toBe(409)
      expect(await (await post('login/poll', 'fixture-0')).json()).toMatchObject({ status: 'expired' })
    })

    it('retains the previous WhatsApp account after activating a verified login', async () => {
      const original = await writeLinkedWhatsAppCredentials(target(), jid('fixture-9'))
      await writeRawConfig({ whatsapp: { authDir: target(), accountJid: jid('fixture-9') } })
      expect((await post('login/start')).status).toBe(200)
      expect((await post('login/poll', 'fixture-0')).status).toBe(200)
      expect((await adapterService.getRawConfig()).whatsapp?.accountJid).toBe(jid('fixture-0'))
      const { useMultiFileAuthState } = await import(requireAdapter.resolve('@whiskeysockets/baileys'))
      expect((await useMultiFileAuthState(target())).state.creds.me.id).toBe(jid('fixture-0'))
      const retained = (await fs.readdir(root())).filter(name => name.startsWith('.backup-'))
      expect(retained).toHaveLength(1)
      expect(await fs.readFile(path.join(root(), retained[0]!, 'creds.json'), 'utf8') === original).toBe(true)
    })

    it('keeps an in-flight SDK key write in the previous WhatsApp account during activation', async () => {
      const accountJid = jid('fixture-9')
      await writeLinkedWhatsAppCredentials(target(), accountJid)
      await writeRawConfig({ whatsapp: { authDir: target(), accountJid } })
      expect((await post('login/start')).status).toBe(200)
      const sdk = await import(requireAdapter.resolve('@whiskeysockets/baileys'))
      const disk = await sdk.useMultiFileAuthState(target())
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const set = disk.state.keys.set
      disk.state.keys.set = async (data: unknown) => {
        entered.resolve()
        await release.promise
        await set(data)
      }
      const load = spyOn(sdk, 'useMultiFileAuthState').mockResolvedValue(disk)
      const version = spyOn(sdk, 'fetchLatestBaileysVersion').mockResolvedValue({ version: [2, 3, 4], isLatest: true })
      let keys!: typeof disk.state.keys
      const socket = spyOn(sdk, 'makeWASocket').mockImplementation((options: typeof disk.state) => {
        keys = options.auth.keys
        return { ev: { on() {} }, ws: {} }
      })
      const network = spyOn(globalThis, 'fetch').mockImplementation(offlineFetch(async () => { throw Error('Unexpected network') }))
      try {
        await createWhatsAppSocket({ authDir: target(), expectedAccountJid: accountJid })
        const writing = keys.set({ session: { fixture: Buffer.from('old') } })
        await entered.promise
        const switching = post('login/poll', 'fixture-0')
        await Promise.race([switching, Bun.sleep(50)])
        release.resolve()
        await writing
        expect((await switching).status).toBe(200)
        const previous = (await fs.readdir(root())).find(name => name.startsWith('.backup-'))!
        await expect(fs.stat(path.join(target(), 'session-fixture.json'))).rejects.toMatchObject({ code: 'ENOENT' })
        expect((await fs.stat(path.join(root(), previous, 'session-fixture.json'))).isFile()).toBe(true)
        expect(network).not.toHaveBeenCalled()
      } finally {
        release.resolve()
        network.mockRestore()
        socket.mockRestore()
        version.mockRestore()
        load.mockRestore()
      }
    })

    it('detects an updated backup-only WhatsApp account while scanning', async () => {
      await writeRawConfig({ whatsapp: { authDir: target(), accountJid: jid('fixture-9') } })
      const file = path.join(target(), 'creds.json')
      const backup = file + '.bak'
      await writeLinkedWhatsAppCredentials(target(), jid('fixture-9'))
      await fs.rename(file, backup)
      expect((await post('login/start')).status).toBe(200)
      const changed = await writeLinkedWhatsAppCredentials(target(), jid('fixture-9'))
      await fs.rename(file, backup)
      expect((await post('login/poll', 'fixture-0')).status).toBe(409)
      expect(await fs.readFile(backup, 'utf8') === changed).toBe(true)
      expect((await adapterService.getRawConfig()).whatsapp?.accountJid).toBe(jid('fixture-9'))
    })

    it('requires a confirmed WhatsApp binding before unbind and leaves a pending scan alone', async () => {
      const accountJid = jid('fixture-9')
      const config = { whatsapp: { authDir: target(), accountJid, bindingId: 'current' } }
      await writeRawConfig(config)
      const original = await writeLinkedWhatsAppCredentials(target(), accountJid)
      expect((await post('login/start')).status).toBe(200)
      for (const body of [undefined, {}, { accountJid }, { accountJid, bindingId: null },
        { accountJid, bindingId: 'previous' }, { accountJid: jid('fixture-8'), bindingId: 'current' }]) {
        const request = makeRequest('POST', '/api/adapters/whatsapp/unbind', body)
        const response = await handleAdaptersApi(request.req, request.url, request.segments)
        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({ message: expect.stringMatching(/refresh/i) })
        expect(await adapterService.getRawConfig()).toEqual(config)
        expect(await fs.readFile(path.join(target(), 'creds.json'), 'utf8') === original).toBe(true)
      }
      expect((await post('login/poll', 'fixture-0')).status).toBe(200)
    })

    it('rejects a stale WhatsApp unbind after another login to the same JID', async () => {
      const accountJid = jid('fixture-0')
      const bind = async () => {
        stages.clear()
        expect((await post('login/start')).status).toBe(200)
        const response = await post('login/poll', 'fixture-0')
        expect(response.status).toBe(200)
        const { whatsapp } = await response.json() as { whatsapp: { accountJid: string; bindingId: string } }
        expect(whatsapp.accountJid).toBe(accountJid)
        expect(whatsapp.bindingId).toEqual(expect.any(String))
        return whatsapp.bindingId
      }
      const previous = await bind()
      const current = await bind()
      expect(current).not.toBe(previous)
      const get = makeRequest('GET', '/api/adapters')
      expect(await (await handleAdaptersApi(get.req, get.url, get.segments)).json()).toMatchObject({
        whatsapp: { accountJid, bindingId: current },
      })
      expect((await post('unbind', accountJid, previous)).status).toBe(409)
      expect(await fs.readFile(path.join(target(), 'creds.json'), 'utf8') === fixtureCredentials('fixture-0')).toBe(true)
      expect((await adapterService.getRawConfig()).whatsapp?.bindingId).toBe(current)
      expect((await post('unbind', accountJid, current)).status).toBe(200)
      expect((await adapterService.getRawConfig()).whatsapp?.bindingId).toBeUndefined()
      expect((await fs.readdir(root())).filter(name => name.startsWith('.backup-'))).toHaveLength(1)
    })

    it.each(['rescan', 'unbind'])('expires a delayed success after %s and preserves the next login', async action => {
      if (action === 'unbind') await adapterService.updateConfig({ whatsapp: { accountJid: 'original' } })
      const polling = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      spyOn(whatsappProtocol, 'pollWhatsAppLoginWithQr').mockImplementationOnce(async ({ sessionKey }) => {
        polling.resolve()
        await release.promise
        return success(sessionKey)
      })
      expect((await post('login/start')).status).toBe(200)
      const old = post('login/poll', 'fixture-0')
      await polling.promise
      try {
        if (action === 'unbind') expect((await post('unbind', 'original')).status).toBe(200)
        expect((await post('login/start')).status).toBe(200)
        expect((await post('login/poll', 'fixture-1')).status).toBe(200)
      } finally {
        release.resolve()
        await old
      }
      expect(await (await old).json()).toMatchObject({ connected: false, status: 'expired' })
      expect(await adapterService.getRawConfig()).toMatchObject({
        whatsapp: { accountJid: jid('fixture-1'), defaultWorkDir: 'keep' }, other: { keep: true },
      })
      expect(await fs.readFile(path.join(target(), 'creds.json'), 'utf8')).toBe(fixtureCredentials('fixture-1'))
      expect(await fs.readdir(root())).toEqual(['default'])
    })

    it('expires a superseded QR start without touching the replacement directory', async () => {
      const starting = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      spyOn(whatsappProtocol, 'startWhatsAppLoginWithQr').mockImplementationOnce(async options => {
        const result = await startFixture(options)
        starting.resolve()
        await release.promise
        return result
      })
      const old = post('login/start')
      await starting.promise
      try {
        expect((await post('login/start')).status).toBe(200)
        expect((await post('login/poll', 'fixture-1')).status).toBe(200)
      } finally {
        release.resolve()
        await old
      }
      expect((await old).status).toBe(400)
      expect(await (await post('login/poll', 'fixture-0')).json()).toMatchObject({ status: 'expired' })
      expect(await fs.readFile(path.join(target(), 'creds.json'), 'utf8')).toBe(fixtureCredentials('fixture-1'))
      expect(await fs.readdir(root())).toEqual(['default'])
    })

    it.each(['directory', 'credentials', 'account', 'binding', 'unrelated file'])('preserves the original on conflict while scanning (%s)', async conflict => {
      await fs.mkdir(target(), { recursive: true })
      const file = path.join(target(), 'creds.json')
      await fs.writeFile(file, 'original')
      await writeRawConfig({ whatsapp: { accountJid: 'original', authDir: target() } })
      expect((await post('login/start')).status).toBe(200)
      if (conflict === 'directory') {
        await fs.rename(target(), path.join(root(), 'retained'))
        await fs.mkdir(target())
        await fs.writeFile(file, 'replacement')
      }
      if (conflict === 'credentials') await fs.writeFile(file, 'changed in place')
      if (conflict === 'account') await writeRawConfig({ whatsapp: { accountJid: 'current', authDir: target() } })
      if (conflict === 'binding') await writeRawConfig({ whatsapp: { accountJid: 'original', authDir: target(), bindingId: 'next' } })
      if (conflict === 'unrelated file') await fs.writeFile(path.join(target(), 'keep.txt'), 'user')
      const before = await fs.readFile(file)
      const config = await adapterService.getRawConfig()
      const result = await post('login/poll', 'fixture-0')
      expect(result.status).toBe(409)
      expect(await fs.readFile(file)).toEqual(before)
      if (conflict === 'unrelated file') expect(await fs.readFile(path.join(target(), 'keep.txt'), 'utf8')).toBe('user')
      expect(await adapterService.getRawConfig()).toEqual(config)
      expect(await (await post('login/poll', 'fixture-0')).json()).toMatchObject({ status: 'expired' })
      await expect(fs.stat(stages.get('fixture-0')!)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('keeps an unrelated staging replacement when a pending start is revoked', async () => {
      await writeRawConfig({ whatsapp: { authDir: target(), accountJid: 'original' } })
      const ready = Promise.withResolvers<string>()
      const release = Promise.withResolvers<void>()
      spyOn(whatsappProtocol, 'startWhatsAppLoginWithQr').mockImplementationOnce(async options => {
        const result = await startFixture(options)
        ready.resolve(options.authDir)
        await release.promise
        return result
      })
      const starting = post('login/start')
      const stage = await ready.promise
      try {
        await fs.rename(stage, path.join(root(), 'retained'))
        await fs.mkdir(stage)
        await fs.writeFile(path.join(stage, 'creds.json'), 'replacement')
        expect((await post('unbind', 'original')).status).toBe(200)
      } finally {
        release.resolve()
        await starting
      }
      expect((await starting).status).toBe(400)
      expect(await fs.readFile(path.join(stage, 'creds.json'), 'utf8')).toBe('replacement')
    })

    it('preserves a different directory that takes the staging path before activation', async () => {
      expect((await post('login/start')).status).toBe(200)
      const stage = stages.get('fixture-0')!
      await fs.rename(stage, path.join(root(), 'moved'))
      await fs.mkdir(stage)
      await fs.writeFile(path.join(stage, 'creds.json'), 'another account')
      expect((await post('login/poll', 'fixture-0')).status).toBe(409)
      expect(await fs.readFile(path.join(stage, 'creds.json'), 'utf8')).toBe('another account')
      expect((await adapterService.getRawConfig()).whatsapp?.accountJid).toBeUndefined()
    })

    it('rejects unbinding a custom directory into a different existing default account', async () => {
      const selected = path.join(root(), 'selected')
      for (const directory of [selected, target()]) {
        await fs.mkdir(directory, { recursive: true })
        await fs.writeFile(path.join(directory, 'creds.json'), path.basename(directory))
      }
      await writeRawConfig({ whatsapp: { authDir: selected, accountJid: 'selected' } })
      expect((await post('unbind', 'selected')).status).toBe(409)
      expect((await adapterService.getRawConfig()).whatsapp?.accountJid).toBe('selected')
      for (const directory of [selected, target()]) {
        expect(await fs.readFile(path.join(directory, 'creds.json'), 'utf8')).toBe(path.basename(directory))
      }
    })

    it.each(['config failure', 'unrelated file'])('preserves the directory on unbind (%s)', async conflict => {
      await fs.mkdir(target(), { recursive: true })
      await fs.writeFile(path.join(target(), 'creds.json'), 'original')
      await writeRawConfig({ whatsapp: { authDir: target(), accountJid: 'original' } })
      if (conflict === 'unrelated file') await fs.writeFile(path.join(target(), 'keep.txt'), 'user')
      const write = spyOn(fs, 'writeFile')
      if (conflict === 'config failure') write.mockRejectedValueOnce(new Error('cannot save'))
      try {
        expect((await post('unbind', 'original')).status).toBe(conflict === 'config failure' ? 500 : 409)
        expect(await fs.readFile(path.join(target(), 'creds.json'), 'utf8')).toBe('original')
        if (conflict === 'unrelated file') expect(await fs.readFile(path.join(target(), 'keep.txt'), 'utf8')).toBe('user')
        expect((await adapterService.getRawConfig()).whatsapp?.accountJid).toBe('original')
        expect(await fs.readdir(root())).toEqual(['default'])
        expect(write).toHaveBeenCalledTimes(conflict === 'config failure' ? 1 : 0)
      } finally {
        write.mockRestore()
      }
    })

    it('keeps the staging directory while the first poll finishes', async () => {
      const polling = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const poll = spyOn(whatsappProtocol, 'pollWhatsAppLoginWithQr')
        .mockImplementationOnce(async ({ sessionKey }) => {
          polling.resolve()
          await release.promise
          return success(sessionKey)
        })
        .mockResolvedValueOnce({ connected: false, status: 'expired', message: 'consumed' })
      await post('login/start')
      const first = post('login/poll', 'fixture-0')
      await polling.promise
      try {
        const other = await post('login/poll', 'fixture-0')
        expect(await other.json()).toMatchObject({ connected: false, status: 'waiting' })
        expect(poll).toHaveBeenCalledTimes(1)
      } finally {
        release.resolve()
        await first
      }
      expect((await first).status).toBe(200)
      expect(await fs.readFile(path.join(target(), 'creds.json'), 'utf8')).toBe(fixtureCredentials('fixture-0'))
    })

    it('revokes a start before its QR is ready even when unbind fails', async () => {
      await writeRawConfig({ whatsapp: { authDir: target(), accountJid: 'original' } })
      const starting = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      spyOn(whatsappProtocol, 'startWhatsAppLoginWithQr').mockImplementationOnce(async options => {
        const result = await startFixture(options)
        starting.resolve()
        await release.promise
        return result
      })
      const save = spyOn(adapterService, 'updateConfig').mockRejectedValueOnce(new Error('fixture failure'))
      const old = post('login/start')
      await starting.promise
      try {
        expect((await post('unbind', 'original')).status).toBe(500)
      } finally {
        save.mockRestore()
        release.resolve()
        await old
      }
      expect((await old).status).toBe(400)
      expect(await (await post('login/poll', 'fixture-0')).json()).toMatchObject({ status: 'expired' })
      expect(await fs.readdir(root())).toEqual([])
      expect((await post('login/start')).status).toBe(200)
      expect((await post('login/poll', 'fixture-1')).status).toBe(200)
      expect((await adapterService.getRawConfig()).whatsapp?.accountJid).toBe(jid('fixture-1'))
    })

    it('finishes activation before unbinding and admits a new login after cleanup', async () => {
      // Unbind switches the target from a custom managed directory to the default.
      await writeRawConfig({ whatsapp: { authDir: path.join(root(), 'previous') } })
      const saving = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const update = adapterService.updateConfig.bind(adapterService)
      const save = spyOn(adapterService, 'updateConfig').mockImplementationOnce(async (...args) => {
        await update(...args)
        saving.resolve()
        await release.promise
      })
      try {
        await post('login/start')
        const activation = post('login/poll', 'fixture-0')
        await saving.promise
        const confirmed = (await adapterService.getConfig()).whatsapp
        if (!confirmed) throw new Error('Missing confirmed WhatsApp binding')
        const unbind = post('unbind', confirmed.accountJid, confirmed.bindingId)
        const next = post('login/start')
        release.resolve()
        expect((await activation).status).toBe(200)
        expect((await unbind).status).toBe(200)
        expect((await next).status).toBe(200)
        expect((await adapterService.getRawConfig()).whatsapp?.accountJid).toBeUndefined()
        const nextStage = stages.get('fixture-1')
        if (!nextStage) throw new Error('Missing replacement WhatsApp staging directory')
        expect(await fs.readdir(root())).toEqual([path.basename(nextStage)])
        const bound = await post('login/poll', 'fixture-1')
        expect(bound.status).toBe(200)
        expect(await fs.readFile(path.join(target(), 'creds.json'), 'utf8')).toBe(fixtureCredentials('fixture-1'))
      } finally {
        release.resolve()
        save.mockRestore()
      }
    })
  })

  it('rolls back activation at the explicit WhatsApp target if config persistence fails', async () => {
    const target = path.join(tmpDir, 'whatsapp-auth', 'fixture')
    await fs.mkdir(target, { recursive: true })
    await fs.writeFile(path.join(target, 'creds.json'), 'original')
    await writeRawConfig({ whatsapp: { authDir: target, accountJid: 'original' } })
    let stage = ''
    const start = spyOn(whatsappProtocol, 'startWhatsAppLoginWithQr').mockImplementation(async ({ authDir }) => {
      stage = authDir
      await fs.mkdir(stage, { recursive: true })
      await writeLinkedWhatsAppCredentials(stage, '15550100000@s.whatsapp.net')
      return { sessionKey: 'fixture-rollback', message: 'waiting' }
    })
    const poll = spyOn(whatsappProtocol, 'pollWhatsAppLoginWithQr').mockImplementation(async () => ({
      connected: true, accountJid: '15550100000@s.whatsapp.net', authDir: stage, message: 'ok',
    }))
    const save = spyOn(adapterService, 'updateConfig')
    try {
      const login = makeRequest('POST', '/api/adapters/whatsapp/login/start')
      expect((await handleAdaptersApi(login.req, login.url, login.segments)).status).toBe(200)
      const request = makeRequest('POST', '/api/adapters/whatsapp/login/poll', { sessionKey: 'fixture-rollback' })
      const write = spyOn(fs, 'writeFile').mockRejectedValueOnce(Error('disk full'))
      try {
        expect((await handleAdaptersApi(request.req, request.url, request.segments)).status).toBe(500)
        expect(write).toHaveBeenCalledTimes(1)
      } finally {
        write.mockRestore()
      }
      expect(save).toHaveBeenCalledTimes(1)
      expect(await fs.readFile(path.join(target, 'creds.json'), 'utf8')).toBe('original')
      expect(await fs.readdir(path.dirname(target))).toEqual(['fixture'])
    } finally { start.mockRestore(); poll.mockRestore(); save.mockRestore() }
  })

  it('rejects login before starting the protocol for an external WhatsApp override', async () => {
    const externalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'whatsapp-login-sentinel-'))
    const originalAuthDir = process.env.WHATSAPP_AUTH_DIR
    const startLogin = spyOn(whatsappProtocol, 'startWhatsAppLoginWithQr').mockRejectedValue(new Error('Unexpected login'))
    let recorded!: () => void
    const recordedEvent = new Promise<void>(resolve => { recorded = resolve })
    const recordDiagnostic = spyOn(diagnosticsService, 'recordEvent').mockImplementation(async event => {
      if (event.type === 'api_unhandled_error') recorded()
      return { ok: false, error: 'fixture diagnostics sink' }
    })
    try {
      const sentinel = path.join(externalDir, 'creds.json')
      await fs.writeFile(sentinel, 'external fixture')
      const managedDir = path.join(tmpDir, 'whatsapp-auth', 'default')
      await writeRawConfig({ whatsapp: { authDir: managedDir } })
      process.env.WHATSAPP_AUTH_DIR = externalDir

      const { req, url, segments } = makeRequest('POST', '/api/adapters/whatsapp/login/start')
      expect((await handleAdaptersApi(req, url, segments)).status).toBe(500)
      expect(startLogin).not.toHaveBeenCalled()
      await recordedEvent
      expect(recordDiagnostic).toHaveBeenCalledWith(expect.objectContaining({
        type: 'api_unhandled_error',
        summary: expect.stringContaining('outside the selected storage root'),
      }))
      expect(await fs.readFile(sentinel, 'utf8')).toBe('external fixture')
      expect(await fs.readdir(tmpDir)).toEqual(['adapters.json'])
    } finally {
      recordDiagnostic.mockRestore()
      startLogin.mockRestore()
      if (originalAuthDir === undefined) delete process.env.WHATSAPP_AUTH_DIR
      else process.env.WHATSAPP_AUTH_DIR = originalAuthDir
      await fs.rm(externalDir, { recursive: true, force: true })
    }
  })

  it('never recursively deletes a legacy WhatsApp auth directory outside the managed root', async () => {
    const externalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmates-whatsapp-sentinel-'))
    const sentinel = path.join(externalDir, 'keep.txt')
    await fs.writeFile(sentinel, 'keep')
    try {
      await writeRawConfig({
        whatsapp: {
          accountJid: 'legacy@s.whatsapp.net',
          authDir: externalDir,
          allowedUsers: [],
          pairedUsers: [],
        },
      })

      const unbind = makeRequest('POST', '/api/adapters/whatsapp/unbind', { accountJid: 'legacy@s.whatsapp.net', bindingId: null })
      const response = await handleAdaptersApi(unbind.req, unbind.url, unbind.segments)
      expect(response.status).toBe(200)
      expect(await fs.readFile(sentinel, 'utf-8')).toBe('keep')
    } finally {
      await fs.rm(externalDir, { recursive: true, force: true })
    }
  })

  it('rejects a WhatsApp unbind redirected to a different managed account', async () => {
    const original = process.env.WHATSAPP_AUTH_DIR
    const accountJid = 'fixture@s.whatsapp.net'
    const config = { whatsapp: { accountJid, authDir: path.join(tmpDir, 'whatsapp-auth', 'default') } }
    const other = path.join(tmpDir, 'whatsapp-auth', 'other')
    try {
      await writeRawConfig(config)
      await fs.mkdir(other, { recursive: true })
      await fs.writeFile(path.join(other, 'creds.json'), 'other')
      process.env.WHATSAPP_AUTH_DIR = other
      const request = makeRequest('POST', '/api/adapters/whatsapp/unbind', { accountJid, bindingId: null })
      expect((await handleAdaptersApi(request.req, request.url, request.segments)).status).toBe(409)
      expect(await adapterService.getRawConfig()).toEqual(config)
      expect(await fs.readFile(path.join(other, 'creds.json'), 'utf8')).toBe('other')
    } finally {
      if (original === undefined) delete process.env.WHATSAPP_AUTH_DIR
      else process.env.WHATSAPP_AUTH_DIR = original
    }
  })

  it('unbinds without deleting an external WhatsApp environment override', async () => {
    const externalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'whatsapp-env-sentinel-'))
    const originalAuthDir = process.env.WHATSAPP_AUTH_DIR
    try {
      await fs.writeFile(path.join(externalDir, 'creds.json'), 'external fixture')
      const managedDir = path.join(tmpDir, 'whatsapp-auth', 'default')
      await fs.mkdir(managedDir, { recursive: true })
      await fs.writeFile(path.join(managedDir, 'creds.json'), 'managed fixture')
      await writeRawConfig({ whatsapp: { accountJid: 'fixture@s.whatsapp.net', authDir: managedDir } })
      process.env.WHATSAPP_AUTH_DIR = externalDir

      const unbind = makeRequest('POST', '/api/adapters/whatsapp/unbind', { accountJid: 'fixture@s.whatsapp.net', bindingId: null })
      const response = await handleAdaptersApi(unbind.req, unbind.url, unbind.segments)
      expect(response.status).toBe(200)
      expect((await response.json() as any).whatsapp.accountJid).toBeUndefined()
      expect(await fs.readFile(path.join(externalDir, 'creds.json'), 'utf8')).toBe('external fixture')
      expect(await fs.readFile(path.join(managedDir, 'creds.json'), 'utf8')).toBe('managed fixture')
    } finally {
      if (originalAuthDir === undefined) delete process.env.WHATSAPP_AUTH_DIR
      else process.env.WHATSAPP_AUTH_DIR = originalAuthDir
      await fs.rm(externalDir, { recursive: true, force: true })
    }
  })

  it.each(['current', 'relocated'])('refuses a %s managed WhatsApp auth symlink before logout or config mutation', async (location) => {
    const externalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'whatsapp-link-sentinel-'))
    try {
      await fs.writeFile(path.join(externalDir, 'creds.json'), 'external fixture')
      const managedDir = path.join(tmpDir, 'whatsapp-auth', 'default')
      await fs.mkdir(path.dirname(managedDir), { recursive: true })
      await fs.symlink(externalDir, managedDir, process.platform === 'win32' ? 'junction' : 'dir')
      const retiredRoot = `${tmpDir}-retired`
      if (location === 'relocated') await writeRelocation(retiredRoot)
      const authDir = location === 'relocated' ? path.join(retiredRoot, 'whatsapp-auth', 'default') : managedDir
      await writeRawConfig({ whatsapp: { accountJid: 'fixture@s.whatsapp.net', authDir } })
      const before = await fs.readFile(path.join(tmpDir, 'adapters.json'), 'utf8')

      const unbind = makeRequest('POST', '/api/adapters/whatsapp/unbind', { accountJid: 'fixture@s.whatsapp.net', bindingId: null })
      const response = await handleAdaptersApi(unbind.req, unbind.url, unbind.segments)
      expect(response.status).toBe(500)
      expect(await fs.readFile(path.join(externalDir, 'creds.json'), 'utf8')).toBe('external fixture')
      expect(await fs.readFile(path.join(tmpDir, 'adapters.json'), 'utf8')).toBe(before)
      expect((await fs.lstat(managedDir)).isSymbolicLink()).toBe(true)
    } finally {
      await fs.rm(externalDir, { recursive: true, force: true })
    }
  })

  it('refuses to unbind when the WhatsApp namespace is a directory alias', async () => {
    const unrelatedDir = path.join(tmpDir, 'unrelated')
    await fs.mkdir(unrelatedDir)
    await fs.symlink(unrelatedDir, path.join(tmpDir, 'whatsapp-auth'), process.platform === 'win32' ? 'junction' : 'dir')
    await writeRawConfig({ whatsapp: { accountJid: 'fixture@s.whatsapp.net' } })
    const before = await fs.readFile(path.join(tmpDir, 'adapters.json'), 'utf8')
    const logout = spyOn(whatsappProtocol, 'logoutWhatsAppAuth').mockResolvedValue(undefined)
    try {
      const { req, url, segments } = makeRequest('POST', '/api/adapters/whatsapp/unbind', { accountJid: 'fixture@s.whatsapp.net', bindingId: null })
      expect((await handleAdaptersApi(req, url, segments)).status).toBe(500)
      expect(logout).not.toHaveBeenCalled()
      expect(await fs.readFile(path.join(tmpDir, 'adapters.json'), 'utf8')).toBe(before)
    } finally {
      logout.mockRestore()
    }
  })

  it('does not lose a confirmed pairing or restore a consumed code during a settings save', async () => {
    const pairing = { code: 'ABC234', createdAt: 1, expiresAt: Date.now() + 60_000, extension: true }
    await writeRawConfig({ pairing, telegram: { allowedUsers: [7] }, other: 'keep' })
    const pair = () => tryPair('abc234', { userId: 42, displayName: 'fixture' }, 'telegram')
    const read = adapterService.getRawConfig.bind(adapterService)
    let accepted = false
    const pausedRead = spyOn(adapterService, 'getRawConfig').mockImplementationOnce(async (...args) => {
      const snapshot = await read(...args)
      accepted = pair()
      return snapshot
    })
    try {
      await adapterService.updateConfig({ defaultProjectDir: '/fixture' })
      expect(pausedRead).toHaveBeenCalledTimes(1)
    } finally {
      pausedRead.mockRestore()
    }
    // A busy writer can decline admission. Only an explicit rejection permits another attempt.
    if (!accepted) expect(pair()).toBe(true)
    expect(await read()).toMatchObject({
      defaultProjectDir: '/fixture', other: 'keep',
      telegram: { allowedUsers: [7], pairedUsers: [{ userId: 42, displayName: 'fixture' }] },
      pairing: { code: null, createdAt: null, expiresAt: null, extension: true },
    })
    expect(tryPair('ABC234', { userId: 'second', displayName: 'other' }, 'slack')).toBe(false)
  })

  it('rejects stale pairing lists from legacy settings saves without losing other pairings', async () => {
    const revoked = { userId: 'B', displayName: 'revoked', pairedAt: 1 }
    const current = [{ userId: 'A' }, { userId: 'C', displayName: 'new', pairedAt: 2, extension: true }]
    const put = (settings: Record<string, unknown>) => {
      const request = makeRequest('PUT', '/api/adapters', { telegram: settings })
      return handleAdaptersApi(request.req, request.url, request.segments)
    }
    await writeRawConfig({ telegram: { pairedUsers: current, allowedUsers: [1] } })
    expect((await put({ pairedUsers: [revoked] })).status).toBe(409)
    for (const pairedUsers of [[revoked], []]) {
      expect((await put({ pairedUsers, allowedUsers: [2] })).status).toBe(409)
      expect((await adapterService.getRawConfig()).telegram).toEqual({ pairedUsers: current, allowedUsers: [1] })
    }
    expect((await put({ pairedUsers: current, allowedUsers: [3] })).status).toBe(200)
    expect((await put({ defaultWorkDir: '/fixture' })).status).toBe(200)
    expect((await adapterService.getRawConfig()).telegram).toEqual({
      pairedUsers: current, allowedUsers: [3], defaultWorkDir: '/fixture',
    })
  })

  it('removes just the selected pairing from current state and rejects a superseded selection', async () => {
    const first = { userId: '42', pairedAt: 1, displayName: 'first' }
    const other = { userId: 19, pairedAt: 2, displayName: 'second', extension: true }
    const original = { telegram: { botToken: 'fixture-secret', pairedUsers: [first, other], allowedUsers: [7] } }
    await writeRawConfig(original)
    const remove = async (platform: string, pairedAt: number) => {
      const request = makeRequest('POST', '/api/adapters/paired-users/remove', { platform, userId: 42, pairedAt })
      return handleAdaptersApi(request.req, request.url, request.segments)
    }
    expect((await remove('pairing', 1)).status).toBe(400)
    expect((await remove('telegram', 0)).status).toBe(409)
    expect(await adapterService.getRawConfig()).toEqual(original)
    const response = await remove('telegram', 1)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      telegram: { botToken: '****cret', allowedUsers: [7], pairedUsers: [other] },
    })
    expect((await remove('telegram', 1)).status).toBe(200)
    expect(await adapterService.getRawConfig()).toEqual({
      telegram: { botToken: 'fixture-secret', allowedUsers: [7], pairedUsers: [other] },
    })
  })

  it('only accepts an explicit legacy removal for a record with no pairing time', async () => {
    const remove = (pairedAt?: null) => {
      const request = makeRequest('POST', '/api/adapters/paired-users/remove', { platform: 'qq', userId: 'old-id', pairedAt })
      return handleAdaptersApi(request.req, request.url, request.segments)
    }
    await writeRawConfig({ qq: { pairedUsers: [{ userId: 'old-id' }] } })
    expect((await remove()).status).toBe(400)
    expect((await remove(null)).status).toBe(200)
    expect((await adapterService.getRawConfig()).qq?.pairedUsers).toEqual([])
    const replacement = { qq: { pairedUsers: [{ userId: 'old-id', pairedAt: 123, displayName: 'new' }] } }
    await writeRawConfig(replacement)
    expect((await remove(null)).status).toBe(409)
    expect(await adapterService.getRawConfig()).toEqual(replacement)
  })

  it('serializes concurrent config patches without losing either update', async () => {
    const telegram = makeRequest('PUT', '/api/adapters', {
      telegram: { botToken: 'telegram-token', allowedUsers: [123] },
    })
    const feishu = makeRequest('PUT', '/api/adapters', {
      feishu: { appId: 'cli_test', appSecret: 'feishu-secret', allowedUsers: ['ou_test'] },
    })

    const responses = await Promise.all([
      handleAdaptersApi(telegram.req, telegram.url, telegram.segments),
      handleAdaptersApi(feishu.req, feishu.url, feishu.segments),
    ])
    expect(responses.map((response) => response.status)).toEqual([200, 200])

    const raw = JSON.parse(await fs.readFile(path.join(tmpDir, 'adapters.json'), 'utf-8')) as any
    expect(raw.telegram).toMatchObject({ botToken: 'telegram-token', allowedUsers: [123] })
    expect(raw.feishu).toMatchObject({ appId: 'cli_test', appSecret: 'feishu-secret', allowedUsers: ['ou_test'] })
  })

  it('keeps malformed adapter JSON out of logs and adapter and notification readiness responses', async () => {
    const { handleScheduledTasksApi } = await import('../api/scheduled-tasks.js')
    const file = path.join(tmpDir, 'adapters.json')
    const broken = '{"telegram":{"botToken":fakeOnlyPrivateSentinel}}'
    await fs.writeFile(file, broken)
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const adapters = makeRequest('GET', '/api/adapters')
      const readiness = makeRequest('GET', '/api/scheduled-tasks/notification-capabilities')
      for (const response of [
        await handleAdaptersApi(adapters.req, adapters.url, adapters.segments),
        await handleScheduledTasksApi(readiness.req, readiness.url, readiness.segments),
      ]) {
        expect(response.status).toBe(500)
        expect(await response.json()).toEqual({ error: 'INTERNAL_ERROR', message: 'Failed to read adapter config' })
      }
      expect(await fs.readFile(file, 'utf8')).toBe(broken)
      expect(errors).toHaveBeenCalledTimes(2)
      for (const call of errors.mock.calls) {
        expect(Bun.inspect(call)).not.toContain('fakeOnlyPrivateSentinel')
        expect(Bun.inspect(call)).toContain('Failed to read adapter config')
      }
    } finally {
      errors.mockRestore()
    }
  })

  it('logs the original read error internally while returning a sanitized response', async () => {
    await writeRawConfig({ telegram: { botToken: 'telegram-token' } })
    const consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {})
    const readFileSpy = spyOn(fs, 'readFile').mockRejectedValue(new Error('EPERM: read denied'))

    try {
      const { req, url, segments } = makeRequest('GET', '/api/adapters')
      const response = await handleAdaptersApi(req, url, segments)
      expect(response.status).toBe(500)
      const json = await response.json() as any
      expect(json.message).toBe('Failed to read adapter config')
      expect(consoleErrorSpy).toHaveBeenCalled()
      const callArgs = consoleErrorSpy.mock.calls[0] as unknown[]
      expect(callArgs.some((arg) => String(arg).includes('EPERM: read denied'))).toBe(true)
    } finally {
      readFileSpy.mockRestore()
      consoleErrorSpy.mockRestore()
    }
  })

  it('logs the original write error internally while returning a sanitized response', async () => {
    const consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {})
    const writeFileSpy = spyOn(fs, 'writeFile').mockRejectedValue(new Error('ENOSPC: no space left'))

    try {
      const { req, url, segments } = makeRequest('PUT', '/api/adapters', {
        telegram: { botToken: 'telegram-token' },
      })
      const response = await handleAdaptersApi(req, url, segments)
      expect(response.status).toBe(500)
      const json = await response.json() as any
      expect(json.message).toBe('Failed to write adapter config')
      expect(consoleErrorSpy).toHaveBeenCalled()
      const callArgs = consoleErrorSpy.mock.calls[0] as unknown[]
      expect(callArgs.some((arg) => String(arg).includes('ENOSPC: no space left'))).toBe(true)
    } finally {
      writeFileSpy.mockRestore()
      consoleErrorSpy.mockRestore()
    }
  })

  it('preserves staging data and refuses login when the WhatsApp namespace is a directory alias', async () => {
    const unrelatedDir = path.join(tmpDir, 'unrelated')
    const staleDir = path.join(unrelatedDir, '.login-stale')
    await fs.mkdir(staleDir, { recursive: true })
    const sentinel = path.join(staleDir, 'keep.txt')
    await fs.writeFile(sentinel, 'keep')
    const staleDate = new Date(Date.now() - 4 * 60_000)
    await fs.utimes(staleDir, staleDate, staleDate)
    await fs.symlink(unrelatedDir, path.join(tmpDir, 'whatsapp-auth'), process.platform === 'win32' ? 'junction' : 'dir')
    const startLogin = spyOn(whatsappProtocol, 'startWhatsAppLoginWithQr').mockRejectedValue(new Error('Unexpected login'))
    try {
      await cleanupStaleWhatsAppLoginDirectories()
      const { req, url, segments } = makeRequest('POST', '/api/adapters/whatsapp/login/start')
      expect((await handleAdaptersApi(req, url, segments)).status).toBe(500)
      expect(startLogin).not.toHaveBeenCalled()
      expect(await fs.readFile(sentinel, 'utf8')).toBe('keep')
    } finally {
      startLogin.mockRestore()
    }
  })

  it('cleans up stale WhatsApp login staging directories on startup', async () => {
    const managedRoot = path.join(tmpDir, 'whatsapp-auth')
    const staleDir = path.join(managedRoot, '.login-stale')
    const freshDir = path.join(managedRoot, '.login-fresh')
    const mixedDir = path.join(managedRoot, '.login-mixed')
    const symlinksDir = path.join(managedRoot, '.login-symlink')
    const victim = path.join(tmpDir, 'victim')
    await fs.mkdir(staleDir, { recursive: true })
    await fs.mkdir(freshDir, { recursive: true })
    await fs.mkdir(mixedDir, { recursive: true })
    await fs.writeFile(path.join(mixedDir, 'notes.txt'), 'user')
    await fs.mkdir(victim, { recursive: true })
    await fs.writeFile(path.join(staleDir, 'creds.json'), '{}')
    await fs.writeFile(path.join(freshDir, 'creds.json'), '{}')
    await fs.writeFile(path.join(victim, 'keep.txt'), 'keep')
    await fs.symlink(victim, symlinksDir)

    const staleDate = new Date(Date.now() - (3 * 60 * 1000) - 60_000)
    await fs.utimes(staleDir, staleDate, staleDate)
    await fs.utimes(mixedDir, staleDate, staleDate)

    await cleanupStaleWhatsAppLoginDirectories()

    await expect(fs.stat(path.join(staleDir, 'creds.json'))).rejects.toThrow()
    expect(await fs.stat(path.join(freshDir, 'creds.json'))).toBeDefined()
    expect(await fs.readFile(path.join(mixedDir, 'notes.txt'), 'utf8')).toBe('user')
    expect(await fs.stat(path.join(victim, 'keep.txt'))).toBeDefined()
    expect(await fs.lstat(symlinksDir).then((s) => s.isSymbolicLink())).toBe(true)
  })
})

describe('Adapters API — WeCom / QQ / Slack', () => {
  beforeEach(setup)
  afterEach(teardown)

  // Every credential the settings page reads back must be masked, or a
  // screenshot or a support log leaks a working bot secret.
  it.each([
    ['wecom', { botId: 'bot-1', secret: 'wecom-secret-value' }, 'secret'],
    ['qq', { appId: 'app-1', appSecret: 'qq-secret-value' }, 'appSecret'],
    ['slack', { botToken: 'xoxb-secret-value', appToken: 'xapp-secret-value' }, 'botToken'],
  ] as const)('masks the %s secret in GET responses', async (platform, config, field) => {
    await writeRawConfig({ [platform]: config })

    const get = makeRequest('GET', '/api/adapters')
    const json = await (await handleAdaptersApi(get.req, get.url, get.segments)).json() as any

    expect(json[platform][field]).toBe('****alue')
  })

  it('masks both Slack tokens independently', async () => {
    await writeRawConfig({ slack: { botToken: 'xoxb-aaaa1111', appToken: 'xapp-bbbb2222' } })

    const get = makeRequest('GET', '/api/adapters')
    const json = await (await handleAdaptersApi(get.req, get.url, get.segments)).json() as any

    expect(json.slack.botToken).toBe('****1111')
    expect(json.slack.appToken).toBe('****2222')
  })

  // Round trip: saving the masked value the UI just rendered must not wipe the
  // real credential.
  it.each([
    ['wecom', 'secret', { botId: 'bot-1', secret: 'wecom-secret-value' }],
    ['qq', 'appSecret', { appId: 'app-1', appSecret: 'qq-secret-value' }],
    ['slack', 'appToken', { botToken: 'xoxb-1', appToken: 'xapp-secret-value' }],
  ] as const)('keeps the stored %s.%s when the UI sends back the mask', async (platform, field, config) => {
    await writeRawConfig({ [platform]: config })

    const get = makeRequest('GET', '/api/adapters')
    const masked = await (await handleAdaptersApi(get.req, get.url, get.segments)).json() as any

    const put = makeRequest('PUT', '/api/adapters', {
      [platform]: { [field]: masked[platform][field], allowedUsers: ['someone'] },
    })
    expect((await handleAdaptersApi(put.req, put.url, put.segments)).status).toBe(200)

    const raw = JSON.parse(await fs.readFile(path.join(tmpDir, 'adapters.json'), 'utf-8'))
    expect(raw[platform][field]).toBe((config as Record<string, string>)[field])
    expect(raw[platform].allowedUsers).toEqual(['someone'])
  })

  it.each(['wecom', 'qq', 'slack'] as const)('rejects an unknown %s config key', async (platform) => {
    const put = makeRequest('PUT', '/api/adapters', { [platform]: { nope: 'x' } })
    const res = await handleAdaptersApi(put.req, put.url, put.segments)

    expect(res.status).toBe(400)
  })

  it.each([
    ['wecom', { botId: 'bot-1', secret: 's' }],
    ['qq', { appId: 'app-1', appSecret: 's' }],
    ['slack', { botToken: 'xoxb-1', appToken: 'xapp-1' }],
  ] as const)('clears %s credentials and pairings on unbind', async (platform, config) => {
    await writeRawConfig({
      [platform]: {
        ...config,
        allowedUsers: ['someone'],
        pairedUsers: [{ userId: 'someone', displayName: 'Someone', pairedAt: 1 }],
      },
    })

    const unbind = makeRequest('POST', `/api/adapters/${platform}/unbind`)
    expect((await handleAdaptersApi(unbind.req, unbind.url, unbind.segments)).status).toBe(200)

    const raw = JSON.parse(await fs.readFile(path.join(tmpDir, 'adapters.json'), 'utf-8'))
    expect(raw[platform].allowedUsers).toEqual([])
    expect(raw[platform].pairedUsers).toEqual([])
    for (const key of Object.keys(config)) {
      expect(raw[platform][key]).toBeUndefined()
    }
  })

  it('serves a Slack manifest with Socket Mode and a create-app link', async () => {
    const get = makeRequest('GET', '/api/adapters/slack/manifest')
    const res = await handleAdaptersApi(get.req, get.url, get.segments)

    expect(res.status).toBe(200)
    const json = await res.json() as any
    const manifest = JSON.parse(json.manifest)
    expect(manifest.settings.socket_mode_enabled).toBe(true)
    expect(new URL(json.createAppUrl).origin).toBe('https://api.slack.com')
  })

  it.each([
    ['wecom', '/api/adapters/wecom/login/poll'],
    ['qq', '/api/adapters/qq/login/poll'],
  ] as const)('reports an unknown %s login session instead of failing', async (_platform, endpoint) => {
    const poll = makeRequest('POST', endpoint, { sessionKey: 'no-such-session' })
    const res = await handleAdaptersApi(poll.req, poll.url, poll.segments)

    expect(res.status).toBe(200)
    expect(await res.json() as any).toMatchObject({ connected: false, status: 'not_started' })
  })

  it.each([
    '/api/adapters/wecom/login/poll',
    '/api/adapters/qq/login/poll',
    '/api/adapters/feishu/registration/poll',
  ])('rejects %s without a session key', async (endpoint) => {
    const poll = makeRequest('POST', endpoint, {})
    const res = await handleAdaptersApi(poll.req, poll.url, poll.segments)

    expect(res.status).toBe(400)
  })

  it('rejects an unknown sub-route on a platform namespace', async () => {
    const req = makeRequest('POST', '/api/adapters/slack/nonsense')
    expect((await handleAdaptersApi(req.req, req.url, req.segments)).status).toBe(404)
  })
})

describe('Adapters API — QR binding lifetime', () => {
  beforeEach(setup)
  afterEach(async () => {
    resetFeishuRegistrationsForTest()
    resetWecomQrLoginsForTest()
    resetQqQrLoginsForTest()
    setQqQrConnector(null)
    await teardown()
  })

  async function post(endpoint: string, sessionKey?: string) {
    const { req, url, segments } = makeRequest('POST', '/api/adapters/' + endpoint, { sessionKey })
    const response = await handleAdaptersApi(req, url, segments)
    expect(response.status).toBe(200)
    return await response.json() as Record<string, unknown> & { sessionKey?: string; status?: string }
  }

  async function startQqLogin() {
    const ready = Promise.withResolvers<Parameters<StartQrConnect>[0]>()
    setQqQrConnector(callbacks => {
      callbacks.onQrDisplayed?.('https://qq.example/initial')
      ready.resolve(callbacks)
      return () => {}
    })
    const { sessionKey } = await post('qq/login/start')
    return { sessionKey, connector: await ready.promise, poll: () => post('qq/login/poll', sessionKey) }
  }

  it('revokes a QQ start on unbind before the first code is available', async () => {
    const ready = Promise.withResolvers<Parameters<StartQrConnect>[0]>()
    let disposed = 0
    setQqQrConnector(callbacks => {
      ready.resolve(callbacks)
      return () => { disposed++ }
    })
    const { req, url, segments } = makeRequest('POST', '/api/adapters/qq/login/start')
    const pending = handleAdaptersApi(req, url, segments)
    const connector = await ready.promise
    await post('qq/unbind')
    connector.onQrDisplayed?.('https://qq.example/late')
    connector.onSuccess([{ appId: 'late', appSecret: 'fixture-secret' }])
    expect((await pending).status).toBe(499)
    expect(disposed).toBe(1)
    expect((await adapterService.getRawConfig()).qq).toEqual({ allowedUsers: [], pairedUsers: [] })
  })

  it.each(['before', 'after'])('rejects a QQ scan completed %s unbind when polled later', async (when) => {
    await writeRawConfig({ qq: { appId: 'old', appSecret: 'fixture', defaultWorkDir: 'keep' }, other: 1 })
    const { connector, poll } = await startQqLogin()
    const succeed = () => connector.onSuccess([{ appId: 'late', appSecret: 'fixture-secret' }])
    if (when === 'before') succeed()
    await post('qq/unbind')
    if (when === 'after') succeed()
    expect(await poll()).toMatchObject({ connected: false, status: 'not_started' })
    const expected = {
      qq: { allowedUsers: [], pairedUsers: [], defaultWorkDir: 'keep' }, other: 1,
    }
    expect(await adapterService.getRawConfig()).toEqual(expected)
  })

  it.each(['start', 'poll', 'rotate'])('drops an obsolete QQ image during rendering (%s)', async (action) => {
    const { connector, poll } = await startQqLogin()
    const rendering = Promise.withResolvers<void>()
    const image = Promise.withResolvers<string>()
    const qr = await import('qrcode')
    const render = spyOn(qr, 'toDataURL').mockImplementationOnce(() => {
      rendering.resolve()
      return image.promise
    })
    const start = makeRequest('POST', '/api/adapters/qq/login/start')
    connector.onQrDisplayed?.('https://qq.example/obsolete')
    const response = action === 'start' ? handleAdaptersApi(start.req, start.url, start.segments) : poll()
    try {
      await Promise.race([rendering.promise, response.then(() => { throw new Error('Missing QR render') })])
      if (action === 'rotate') {
        connector.onQrDisplayed?.('https://qq.example/current')
        expect(await poll()).toMatchObject({ verificationUrl: 'https://qq.example/current' })
      } else {
        await post('qq/unbind')
      }
      image.resolve('obsolete')
      const result = await response
      if (result instanceof Response) {
        expect(result.status).toBe(499)
      } else {
        expect(result).toMatchObject({ connected: false, status: action === 'rotate' ? 'waiting' : 'not_started' })
        expect(result).not.toHaveProperty('qrDataUrl')
        expect(result).not.toHaveProperty('verificationUrl')
      }
    } finally {
      image.resolve('obsolete')
      await response.catch(() => {})
      render.mockRestore()
    }
  })

  it('consumes a QQ success once even if saving fails', async () => {
    const { sessionKey, connector, poll } = await startQqLogin()
    const save = spyOn(adapterService, 'updateConfig').mockRejectedValueOnce(ApiError.badRequest('fixture failure'))
    try {
      connector.onSuccess([{ appId: 'new', appSecret: 'fixture' }])
      const request = makeRequest('POST', '/api/adapters/qq/login/poll', { sessionKey })
      expect((await handleAdaptersApi(request.req, request.url, request.segments)).status).toBe(400)
      expect(await poll()).toMatchObject({ status: 'not_started' })
      expect(save).toHaveBeenCalledTimes(1)
    } finally {
      save.mockRestore()
    }
  })

  it('keeps the new QQ link if the code rotates while rendering the first image', async () => {
    const latest = 'https://qq.example/current'
    let connector: Parameters<StartQrConnect>[0]
    setQqQrConnector(callbacks => {
      connector = callbacks
      callbacks.onQrDisplayed?.('https://qq.example/initial')
      return () => {}
    })
    const qr = await import('qrcode')
    const render = spyOn(qr, 'toDataURL').mockImplementationOnce(async () => {
      connector.onQrDisplayed?.(latest)
      return 'obsolete'
    })
    try {
      const started = await post('qq/login/start')
      expect(started.verificationUrl).toBe(latest)
      expect(started.qrDataUrl).not.toBe('obsolete')
      const poll = await post('qq/login/poll', started.sessionKey)
      expect(poll).toMatchObject({ status: 'waiting' })
      expect(started.qrDataUrl ?? poll.qrDataUrl).toMatch(/^data:image\/png;base64,/)
    } finally {
      render.mockRestore()
    }
  })

  it('redelivers a lost QQ rotation until acknowledged and stops on unbind', async () => {
    const { sessionKey, connector } = await startQqLogin()
    const poll = async (qrRevision: number) => {
      const request = makeRequest('POST', '/api/adapters/qq/login/poll', { sessionKey, qrRevision })
      return handleAdaptersApi(request.req, request.url, request.segments)
    }
    connector.onQrDisplayed?.('https://qq.example/rotated')
    const lost = await (await poll(0)).json()
    const received = await (await poll(0)).json()
    expect(received).toMatchObject({
      status: 'waiting', qrRevision: 1, verificationUrl: 'https://qq.example/rotated',
      qrDataUrl: expect.stringMatching(/^data:image\/png;base64,/),
    })
    expect(received).toEqual(lost)
    expect(await (await poll(1)).json()).toEqual({ connected: false, status: 'waiting', message: expect.any(String) })
    expect((await poll(-1)).status).toBe(400)
    await post('qq/unbind')
    expect(await (await poll(0)).json()).toMatchObject({ status: 'not_started' })
  })

  it('redraws a rotated QQ code once and keeps the prior binding on failure', async () => {
    const previous = { qq: { appId: 'old', appSecret: 'old-secret' } }
    await writeRawConfig(previous)
    const { connector, poll } = await startQqLogin()
    connector.onQrDisplayed?.('https://qq.example/rotated')
    expect(await poll()).toMatchObject({
      connected: false,
      status: 'waiting',
      verificationUrl: 'https://qq.example/rotated',
      qrDataUrl: expect.stringMatching(/^data:image\/png;base64,/),
    })
    expect(await poll()).toEqual({ connected: false, status: 'waiting', message: expect.any(String) })
    connector.onFailure(new Error('fixture failure'))
    expect(await poll()).toEqual({ connected: false, status: 'failed', message: 'fixture failure' })
    expect(await adapterService.getRawConfig()).toEqual(previous)
  })

  it('returns masked QQ settings and clears old pairings only after a successful scan', async () => {
    await writeRawConfig({
      qq: { appId: 'old', appSecret: 'old-secret', allowedUsers: ['old-id'], pairedUsers: [{ userId: 'old-id' }] },
    })
    const { connector, poll } = await startQqLogin()
    connector.onSuccess([{ appId: 'new', appSecret: 'fixture-secret' }])
    expect(await poll()).toEqual({
      qq: { appId: 'new', appSecret: '****cret', allowedUsers: [], pairedUsers: [] },
    })
    expect((await adapterService.getRawConfig()).qq?.appSecret).toBe('fixture-secret')
    expect(await poll()).toMatchObject({ connected: false, status: 'not_started' })
  })

  const feishuCode = { device_code: 'fixture', verification_uri_complete: 'https://open.feishu.cn/page/launcher' }
  const wecomCode = { data: { scode: 'fixture', auth_url: 'https://work.weixin.qq.com/ai/qc/confirm' } }
  const feishuSuccess = { client_id: 'new-app', client_secret: 'fixture-secret' }
  const wecomSuccess = { data: { status: 'success', bot_info: { botid: 'new-bot', secret: 'fixture-secret' } } }
  const switchToLark = { user_info: { tenant_brand: 'lark' } }

  function mockVendor(...responses: object[]) {
    const vendor = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected QR request'))
    for (const response of responses) vendor.mockResolvedValueOnce(Response.json(response))
    return vendor
  }

  function delayNextResponse(vendor: ReturnType<typeof mockVendor>) {
    const waiting = Promise.withResolvers<void>()
    const late = Promise.withResolvers<Response>()
    vendor.mockImplementationOnce(offlineFetch(() => {
      waiting.resolve()
      return late.promise
    }))
    return { waiting: waiting.promise, late }
  }

  it.each(['feishu', 'wecom'] as const)('a new %s scan supersedes the outstanding poll from the previous QR', async platform => {
    const wecom = platform === 'wecom'
    const route = wecom ? 'wecom/login' : 'feishu/registration'
    const code = wecom ? wecomCode : feishuCode
    const start = () => post(route + (wecom ? '/start' : '/begin'))
    const vendor = mockVendor(code)
    const { waiting, late } = delayNextResponse(vendor)
    vendor.mockResolvedValueOnce(Response.json(code))
      .mockResolvedValueOnce(Response.json(wecom ? wecomSuccess : feishuSuccess))
    let old: ReturnType<typeof post> | undefined
    try {
      const previous = await start()
      old = post(route + '/poll', previous.sessionKey)
      await waiting
      const current = await start()
      await post(route + '/poll', current.sessionKey)
      late.resolve(Response.json(wecom
        ? { data: { status: 'success', bot_info: { botid: 'old', secret: 'old-secret' } } }
        : { client_id: 'old', client_secret: 'old-secret' }))
      expect(await old).toMatchObject({ status: 'not_started' })
      const saved = await adapterService.getRawConfig()
      expect(wecom ? saved.wecom?.botId : saved.feishu?.appId).toBe(wecom ? 'new-bot' : 'new-app')
      expect(await post(route + '/poll', previous.sessionKey)).toMatchObject({ status: 'not_started' })
      expect(vendor).toHaveBeenCalledTimes(4)
    } finally {
      late.resolve(Response.json({}))
      await old?.catch(() => {})
      vendor.mockRestore()
    }
  })

  it.each(['unbind', 'rescan'] as const)('revokes a DingTalk registration on %s and consumes success once', async action => {
    const start = () => post('dingtalk/registration/begin')
    const poll = async (deviceCode: unknown) => {
      const request = makeRequest('POST', '/api/adapters/dingtalk/registration/poll', { deviceCode })
      const response = await handleAdaptersApi(request.req, request.url, request.segments)
      expect(response.status).toBe(200)
      return await response.json() as { status: string }
    }
    const init = { errcode: 0, nonce: 'fixture' }
    const code = { errcode: 0, device_code: 'old', verification_uri_complete: 'https://fixture.invalid/code' }
    const vendor = mockVendor(init, code)
    const { waiting, late } = delayNextResponse(vendor)
    const success = { errcode: 0, status: 'SUCCESS', client_id: 'new', client_secret: 'fixture-secret' }
    let old: ReturnType<typeof poll> | undefined
    try {
      const previous = await start()
      old = poll(previous.deviceCode)
      await waiting
      if (action === 'unbind') {
        await post('dingtalk/unbind')
        late.resolve(Response.json({ ...success, client_id: 'revoked' }))
        expect(await old).toMatchObject({ status: 'EXPIRED' })
        expect((await adapterService.getRawConfig()).dingtalk?.clientId).toBeUndefined()
      }
      vendor.mockResolvedValueOnce(Response.json(init))
        .mockResolvedValueOnce(Response.json(code))
        .mockResolvedValueOnce(Response.json({ errcode: 0, status: 'WAITING' }))
        .mockResolvedValueOnce(Response.json(success))
      const current = await start()
      // A vendor may reuse its code. Only this new registration may consume it.
      expect(await poll(previous.deviceCode)).toMatchObject({ status: 'EXPIRED' })
      expect(await poll(current.deviceCode)).toMatchObject({ status: 'WAITING' })
      expect(await poll(current.deviceCode)).toMatchObject({
        status: 'SUCCESS', config: { dingtalk: { clientId: 'new', clientSecret: '****cret' } },
      })
      if (action === 'rescan') {
        late.resolve(Response.json({ ...success, client_id: 'revoked' }))
        expect(await old).toMatchObject({ status: 'EXPIRED' })
      }
      expect(await poll(previous.deviceCode)).toMatchObject({ status: 'EXPIRED' })
      expect(await poll(current.deviceCode)).toMatchObject({ status: 'EXPIRED' })
      expect(vendor).toHaveBeenCalledTimes(7)
      expect(JSON.parse(String(vendor.mock.calls[6]?.[1]?.body))).toEqual({ device_code: code.device_code })
      expect((await adapterService.getRawConfig()).dingtalk?.clientId).toBe('new')
    } finally {
      late.resolve(Response.json({}))
      await old?.catch(() => {})
      vendor.mockRestore()
    }
  })

  it.each(['feishu', 'lark', 'wecom'] as const)('unbind wins over an outstanding %s poll', async (scenario) => {
    const wecom = scenario === 'wecom'
    const platform = wecom ? 'wecom' : 'feishu'
    const route = wecom ? 'wecom/login' : 'feishu/registration'
    const previous = wecom ? { botId: 'old-bot', secret: 'old-secret' } : { appId: 'old-app', appSecret: 'old-secret' }
    await writeRawConfig({ [platform]: { ...previous, defaultWorkDir: 'keep' }, other: { keep: true } })

    const polling = Promise.withResolvers<AbortSignal | null | undefined>()
    const delayed = Promise.withResolvers<Response>()
    const vendor = mockVendor(wecom ? wecomCode : feishuCode)
    if (scenario === 'lark') vendor.mockResolvedValueOnce(Response.json(switchToLark))
    vendor.mockImplementationOnce(offlineFetch(async (_input, init) => {
      polling.resolve(init?.signal)
      return delayed.promise
    }))
    const save = spyOn(adapterService, 'updateConfig')
    let poll: ReturnType<typeof post> | undefined
    try {
      const { sessionKey } = await post(route + (wecom ? '/start' : '/begin'))
      poll = post(route + '/poll', sessionKey)
      const signal = await Promise.race([
        polling.promise,
        poll.then(() => { throw new Error('QR poll returned before the vendor request') }),
      ])
      // Desktop Feishu cancels its known key first. Direct API and WeCom unbind carry no key.
      if (scenario === 'lark') expect(await post(route + '/cancel', sessionKey)).toMatchObject({ status: 'cancelled' })
      await post(platform + '/unbind')
      delayed.resolve(Response.json(wecom ? wecomSuccess : feishuSuccess))
      expect(await poll).toMatchObject({ status: 'not_started' })
      expect(signal?.aborted).toBe(true)
      expect(await post(route + '/poll', sessionKey)).toMatchObject({ status: 'not_started' })
      expect(save).toHaveBeenCalledTimes(1)
      const raw = JSON.parse(await fs.readFile(path.join(tmpDir, 'adapters.json'), 'utf8'))
      expect(raw).toEqual({
        [platform]: { defaultWorkDir: 'keep', pairedUsers: [], allowedUsers: [] },
        other: { keep: true },
      })
    } finally {
      delayed.resolve(Response.json({}))
      await poll?.catch(() => {})
      save.mockRestore()
      vendor.mockRestore()
    }
  })

  it('persists a Lark success once and keeps it bound after a late cancel', async () => {
    await writeRawConfig({
      feishu: { appId: 'old', appSecret: 'old-secret', allowedUsers: ['old-id'], streamingCard: true },
    })
    const vendor = mockVendor(feishuCode, switchToLark, feishuSuccess)
    try {
      const { sessionKey } = await post('feishu/registration/begin')
      expect(await post('feishu/registration/poll', sessionKey)).toEqual({
        status: 'success',
        config: {
          feishu: {
            appId: 'new-app', appSecret: '****cret', domain: 'lark', streamingCard: true,
            encryptKey: '', verificationToken: '', pairedUsers: [], allowedUsers: [],
          },
        },
      })
      await post('feishu/registration/cancel', sessionKey)
      expect(await post('feishu/registration/poll', sessionKey)).toMatchObject({ status: 'not_started' })
      expect((await adapterService.getRawConfig()).feishu?.appSecret).toBe('fixture-secret')
      expect(vendor).toHaveBeenCalledTimes(3)
    } finally {
      vendor.mockRestore()
    }
  })

  it('keeps the other platform active and commits one masked result for concurrent polls', async () => {
    const delayed = Promise.withResolvers<Response>()
    const vendor = mockVendor(feishuCode, feishuCode, wecomCode)
    const save = spyOn(adapterService, 'updateConfig')
    const polls: Array<ReturnType<typeof post>> = []
    try {
      const first = await post('feishu/registration/begin')
      const second = await post('feishu/registration/begin')
      const wecom = await post('wecom/login/start')
      await post('feishu/unbind')
      for (const { sessionKey } of [first, second]) {
        expect(await post('feishu/registration/poll', sessionKey)).toMatchObject({ status: 'not_started' })
      }
      vendor.mockReturnValueOnce(delayed.promise)
      const poll = () => post('wecom/login/poll', wecom.sessionKey)
      polls.push(poll(), poll())
      expect(await Promise.race(polls)).toMatchObject({ connected: false, status: 'waiting' })
      delayed.resolve(Response.json(wecomSuccess))
      const replies = await Promise.all(polls)
      expect(replies.filter(reply => !reply.status)).toEqual([
        expect.objectContaining({ wecom: { botId: 'new-bot', secret: '****cret', pairedUsers: [] } }),
      ])
      await post('wecom/login/cancel', wecom.sessionKey)
      expect((await adapterService.getRawConfig()).wecom?.botId).toBe('new-bot')
      expect(save).toHaveBeenCalledTimes(2)
      expect(vendor).toHaveBeenCalledTimes(4)
    } finally {
      delayed.resolve(Response.json({}))
      await Promise.allSettled(polls)
      save.mockRestore()
      vendor.mockRestore()
    }
  })
})

describe('Adapters API — Feishu scan-to-create', () => {
  beforeEach(setup)
  afterEach(teardown)

  it('identifies the product once in the registration form', async () => {
    const begin = spyOn(feishuRegistration, 'beginFeishuRegistration')
      .mockRejectedValue(ApiError.badRequest('offline fixture'))
    try {
      const { req, url, segments } = makeRequest('POST', '/api/adapters/feishu/registration/begin')
      expect((await handleAdaptersApi(req, url, segments)).status).toBe(400)
      expect(begin).toHaveBeenCalledWith({
        appName: 'EchoFlow AgentMates',
        appDescription: '把飞书私聊接到本机的会话。',
      })
    } finally {
      begin.mockRestore()
    }
  })

  it('reports an unknown registration session instead of failing', async () => {
    const poll = makeRequest('POST', '/api/adapters/feishu/registration/poll', {
      sessionKey: 'no-such-session',
    })
    const res = await handleAdaptersApi(poll.req, poll.url, poll.segments)

    expect(res.status).toBe(200)
    expect(await res.json() as any).toMatchObject({ status: 'not_started' })
  })

  it('accepts a cancel for a session it does not know', async () => {
    const cancel = makeRequest('POST', '/api/adapters/feishu/registration/cancel', {
      sessionKey: 'no-such-session',
    })
    const res = await handleAdaptersApi(cancel.req, cancel.url, cancel.segments)

    expect(res.status).toBe(200)
    expect(await res.json() as any).toMatchObject({ status: 'cancelled' })
  })

  it('clears Feishu credentials and pairings on unbind', async () => {
    await writeRawConfig({
      feishu: {
        appId: 'cli_1',
        appSecret: 'secret',
        encryptKey: 'ek',
        verificationToken: 'vt',
        allowedUsers: ['ou_1'],
        pairedUsers: [{ userId: 'ou_1', displayName: 'Feishu User', pairedAt: 1 }],
        streamingCard: true,
      },
    })

    const unbind = makeRequest('POST', '/api/adapters/feishu/unbind')
    expect((await handleAdaptersApi(unbind.req, unbind.url, unbind.segments)).status).toBe(200)

    const raw = JSON.parse(await fs.readFile(path.join(tmpDir, 'adapters.json'), 'utf-8'))
    expect(raw.feishu.appId).toBeUndefined()
    expect(raw.feishu.appSecret).toBeUndefined()
    expect(raw.feishu.allowedUsers).toEqual([])
    expect(raw.feishu.pairedUsers).toEqual([])
    // Unbinding a bot must not reset unrelated presentation preferences.
    expect(raw.feishu.streamingCard).toBe(true)
  })
})

describe('Adapters API — Feishu tenant domain', () => {
  beforeEach(setup)
  afterEach(teardown)

  // A bot provisioned by an international (Lark) tenant authenticates against
  // open.larksuite.com. Losing the brand here means the scan reports success
  // and the adapter then fails to connect with an unrelated-looking error.
  it('accepts and stores a lark domain', async () => {
    const put = makeRequest('PUT', '/api/adapters', {
      feishu: { appId: 'cli_1', appSecret: 's', domain: 'lark' },
    })
    expect((await handleAdaptersApi(put.req, put.url, put.segments)).status).toBe(200)

    const raw = JSON.parse(await fs.readFile(path.join(tmpDir, 'adapters.json'), 'utf-8'))
    expect(raw.feishu.domain).toBe('lark')
  })

  it('rejects a domain that is neither feishu nor lark', async () => {
    const put = makeRequest('PUT', '/api/adapters', {
      feishu: { domain: 'example.com' },
    })
    const res = await handleAdaptersApi(put.req, put.url, put.segments)

    expect(res.status).toBe(400)
  })

  it('drops the domain along with the credentials on unbind', async () => {
    await writeRawConfig({ feishu: { appId: 'cli_1', appSecret: 's', domain: 'lark' } })

    const unbind = makeRequest('POST', '/api/adapters/feishu/unbind')
    expect((await handleAdaptersApi(unbind.req, unbind.url, unbind.segments)).status).toBe(200)

    const raw = JSON.parse(await fs.readFile(path.join(tmpDir, 'adapters.json'), 'utf-8'))
    expect(raw.feishu.domain).toBeUndefined()
  })
})
