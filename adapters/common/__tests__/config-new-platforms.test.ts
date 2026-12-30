/**
 * Config loading for the platforms added alongside the QR bot flows.
 *
 * `loadConfig` is the single place where env vars, the config file and the
 * defaults meet, and every adapter's credential gate reads its result — so the
 * precedence rule is worth pinning per platform rather than assuming the new
 * blocks copied the old ones correctly.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import * as adapterConfig from '../config.js'
import { loadConfig, resolveAllowedProjectRoots } from '../config.js'
import { isPaired, type ImPlatform } from '../pairing.js'

let tmpDir: string
let originalConfigDir: string | undefined
const touchedEnv: string[] = []

function writeConfig(config: Record<string, unknown>): void {
  fs.writeFileSync(path.join(tmpDir, 'adapters.json'), JSON.stringify(config, null, 2))
}

function setEnv(key: string, value: string): void {
  touchedEnv.push(key)
  process.env[key] = value
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapters-config-test-'))
  originalConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = tmpDir
})

afterEach(() => {
  if (originalConfigDir !== undefined) process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  else delete process.env.CLAUDE_CONFIG_DIR
  for (const key of touchedEnv.splice(0)) delete process.env[key]
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('WhatsApp backup discovery', () => {
  const account = '15550100001@s.whatsapp.net'
  it('reads the current bindingId on a same-account relogin and accepts legacy accounts', () => {
    for (const bindingId of [undefined, 'original', 'replacement']) {
      writeConfig({ whatsapp: { accountJid: account, bindingId } })
      expect(loadConfig().whatsapp.bindingId).toBe(bindingId)
    }
    expect(() => adapterConfig.validateStoredAdapterConfig({ whatsapp: { bindingId: 1 } })).toThrow()
  })

  const backup = JSON.stringify({ me: { id: '15550100001:7@c.us' } })
  function writeBackup(directory: string) {
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(path.join(directory, 'creds.json.bak'), backup)
  }

  it('discovers the selected account for desktop and standalone without restoring files or loading Baileys', async () => {
    const root = path.join(tmpDir, 'selected')
    const auth = path.join(root, 'whatsapp-auth', 'default')
    writeBackup(auth)
    fs.writeFileSync(path.join(root, 'adapters.json'), JSON.stringify({ whatsapp: { accountJid: account } }))
    const discover = adapterConfig.getConfiguredAdapterPlatforms
    expect(discover({ configDir: root, env: {} })).toEqual(['whatsapp'])
    expect(discover({ env: { CLAUDE_CONFIG_DIR: root } })).toEqual(['whatsapp'])
    const script = String.raw`
      Bun.plugin({
        name: 'lightweight-adapter-config',
        setup(builder) {
          builder.onResolve({ filter: /^@whiskeysockets\/baileys/ }, () => { throw Error('Baileys loaded during discovery') })
        },
      })
      const { getConfiguredAdapterPlatforms } = await import('./config.ts')
      if (!getConfiguredAdapterPlatforms().includes('whatsapp')) throw Error('WhatsApp missing')
      const { StandaloneIm } = await import('../../src/server/services/standaloneIm.ts')
      const { EventEmitter } = await import('node:events')
      const started = []
      const host = new StandaloneIm('ws://fixture', undefined, platform => {
        started.push(platform)
        const worker = new EventEmitter()
        worker.postMessage = () => queueMicrotask(() => worker.emit('exit'))
        return worker
      })
      try {
        await host.request('start', new AbortController().signal)
        if (started.join() !== 'whatsapp') throw Error('Standalone missed WhatsApp')
      } finally {
        await host.close()
      }
    `
    const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', '--eval', script], {
      cwd: path.resolve(import.meta.dir, '..'),
      env: createSandboxedTestEnvironment(tmpDir, { CLAUDE_CONFIG_DIR: root }),
      stderr: 'pipe', stdout: 'ignore', timeout: 5000,
    })
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(code, stderr).toBe(0)
    expect(fs.readdirSync(auth)).toEqual(['creds.json.bak'])
    expect(fs.readFileSync(path.join(auth, 'creds.json.bak'), 'utf8')).toBe(backup)
  })

  it('requires a matching account for the selected directory and respects explicit overrides', () => {
    const auth = path.join(tmpDir, 'whatsapp-auth', 'custom')
    const other = path.join(tmpDir, 'whatsapp-auth', 'other')
    writeBackup(auth)
    writeBackup(other)
    const discover = (env: Record<string, string> = {}) =>
      adapterConfig.getConfiguredAdapterPlatforms({ configDir: tmpDir, env })
    writeConfig({ whatsapp: { authDir: auth, accountJid: account } })
    expect(discover()).toEqual(['whatsapp'])
    expect(discover({ WHATSAPP_AUTH_DIR: auth })).toEqual(['whatsapp'])
    expect(discover({ WHATSAPP_AUTH_DIR: other })).toEqual([])
    expect(discover({ WHATSAPP_AUTH_DIR: other, WHATSAPP_ACCOUNT_JID: account })).toEqual(['whatsapp'])
    for (const accountJid of ['invalid', '   ', '15550100001@g.us', '15550100002@s.whatsapp.net']) {
      expect(discover({ WHATSAPP_ACCOUNT_JID: accountJid })).toEqual([])
    }
    writeConfig({ whatsapp: { authDir: auth } })
    expect(discover()).toEqual([])
    expect(discover({ WHATSAPP_ACCOUNT_JID: account })).toEqual(['whatsapp'])
    fs.writeFileSync(path.join(auth, 'creds.json.bak'), '{')
    expect(discover({ WHATSAPP_ACCOUNT_JID: account })).toEqual([])
  })

  it('preserves the original account check on a primary when only the directory is overridden', () => {
    const directory = path.join(tmpDir, 'alternate')
    fs.mkdirSync(directory)
    fs.writeFileSync(path.join(directory, 'creds.json'), '{}')
    writeConfig({ whatsapp: { accountJid: account } })
    setEnv('WHATSAPP_AUTH_DIR', directory)
    const config = loadConfig()
    expect(config.whatsapp.accountJid).toBe(account)
    expect(config.whatsapp.authDir).toBe(directory)
  })

  it('rejects a non-file primary, aliased backup and a directory outside the selected root', () => {
    const root = path.join(tmpDir, 'root')
    const auth = path.join(root, 'whatsapp-auth', 'default')
    const external = path.join(tmpDir, 'outside')
    writeBackup(auth)
    writeBackup(external)
    const discover = (directory: string) => adapterConfig.getConfiguredAdapterPlatforms({
      configDir: root, env: { WHATSAPP_ACCOUNT_JID: account, WHATSAPP_AUTH_DIR: directory },
    })
    expect(discover(auth)).toEqual(['whatsapp'])
    expect(discover(external)).toEqual([])
    const primary = path.join(auth, 'creds.json')
    const copy = path.join(auth, 'creds.json.bak')
    fs.mkdirSync(primary)
    expect(discover(auth)).toEqual([])
    fs.rmdirSync(primary)
    fs.linkSync(copy, path.join(root, 'alias'))
    expect(discover(auth)).toEqual([])
    fs.unlinkSync(copy)
    fs.mkdirSync(copy)
    expect(discover(auth)).toEqual([])
    if (process.platform !== 'win32') {
      fs.rmdirSync(copy)
      fs.symlinkSync(path.join(external, 'creds.json.bak'), copy)
      expect(discover(auth)).toEqual([])
      fs.symlinkSync(external, path.join(root, 'linked'))
      expect(discover(path.join(root, 'linked'))).toEqual([])
    }
  })
})

describe('Stored adapter configuration', () => {
  it.each([
    ['malformed JSON', '{"telegram":{"botToken":fakeOnlyPrivateSentinel}}'],
    ['duplicate keys', '{"telegram":{"botToken":"first","botToken":"fakeOnlyPrivateSentinel"}}'],
  ])('keeps %s out of parse errors, discovery errors and warnings', (_, input) => {
    const raw = Buffer.from(input)
    const file = path.join(tmpDir, 'adapters.json')
    fs.writeFileSync(file, raw)
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(() => adapterConfig.parseStoredAdapterConfig(raw)).toThrow(/^Invalid IM adapter configuration$/)
      expect(() => adapterConfig.getConfiguredAdapterPlatforms({ configDir: tmpDir, env: {} }))
        .toThrow(/^Failed to read IM adapter configuration$/)
      expect(loadConfig().telegram.botToken).toBe('')
      expect(warn).toHaveBeenCalledTimes(1)
      expect(Bun.inspect(warn.mock.calls)).not.toContain('fakeOnlyPrivateSentinel')
      expect(fs.readFileSync(file)).toEqual(raw)
    } finally {
      warn.mockRestore()
    }
  })

  it('adapters.json readback accepts a BOM without changing the credential bytes', () => {
    const file = path.join(tmpDir, 'adapters.json')
    const raw = '\uFEFF' + JSON.stringify({ telegram: { botToken: 'fixture', pairedUsers: [{ userId: 5 }] } })
    fs.writeFileSync(file, raw)
    expect(loadConfig().telegram.botToken).toBe('fixture')
    expect(adapterConfig.getConfiguredAdapterPlatforms({ configDir: tmpDir, env: {} })).toEqual(['telegram'])
    expect(fs.readFileSync(file, 'utf8')).toBe(raw)
  })

  it.each([
    ['damaged UTF-8', Buffer.from('{"telegram":{"botToken":"fixture\xff"}}', 'latin1')],
    ['unsupported schema', Buffer.from('{"schemaVersion":99,"telegram":{"botToken":"fixture"}}')],
  ] as const)('adapters.json readback refuses %s during discovery', (_, raw) => {
    const file = path.join(tmpDir, 'adapters.json')
    fs.writeFileSync(file, raw)
    expect(loadConfig().telegram.botToken).toBe('')
    expect(() => adapterConfig.getConfiguredAdapterPlatforms({ configDir: tmpDir, env: {} })).toThrow()
    expect(fs.readFileSync(file)).toEqual(raw)
  })

  it('discovers configured adapters with legacy pairing metadata without rewriting the file', () => {
    const pairedUsers = [{ userId: 'old-id' }, { userId: 42, displayName: 'legacy' }]
    const config = { telegram: { botToken: 'fixture' }, qq: { appId: 'bot', appSecret: 'secret', pairedUsers } }
    writeConfig(config)
    const file = path.join(tmpDir, 'adapters.json')
    const before = fs.readFileSync(file, 'utf8')
    const discover = () => adapterConfig.getConfiguredAdapterPlatforms({ configDir: tmpDir, env: {} })
    expect(discover().sort()).toEqual(['qq', 'telegram'])
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    for (const invalid of [{}, { userId: '' }, { userId: 'id', pairedAt: 'old' }, { userId: 1, displayName: 2 }]) {
      writeConfig({ ...config, qq: { pairedUsers: [invalid] } })
      expect(discover).toThrow()
    }
  })
})

describe('loadConfig for WeCom / QQ / Slack', () => {
  it('does not bind an environment identity to a different stored account secret', () => {
    writeConfig({ feishu: { appId: 'old', appSecret: 'fixture-secret' }, telegram: { botToken: '   ' } })
    setEnv('FEISHU_APP_ID', 'new')
    expect(loadConfig().feishu.appSecret).toBe('')
    expect(loadConfig().telegram.botToken).toBe('')
  })

  it('selects only complete credentials and checks the explicitly selected WhatsApp root', () => {
    const { getConfiguredAdapterPlatforms } = adapterConfig
    const selected = path.join(tmpDir, 'other')
    const auth = path.join(selected, 'whatsapp-auth', 'default')
    fs.mkdirSync(auth, { recursive: true })
    fs.writeFileSync(path.join(auth, 'creds.json'), '{}')
    writeConfig({ telegram: { botToken: 'ambient-token' } })
    const file = path.join(selected, 'adapters.json')
    fs.writeFileSync(file, JSON.stringify({
      telegram: { botToken: '****oken' }, wechat: { botToken: 'fixture' },
      feishu: { appId: 'fixture', appSecret: '  ' }, dingtalk: { clientId: 'id' },
      qq: { appId: 'id' }, wecom: { botId: 'id' }, slack: { botToken: 'fixture' },
    }))
    expect(getConfiguredAdapterPlatforms({ configDir: selected, env: {} })).toEqual(['whatsapp'])
    const env = {
      TELEGRAM_BOT_TOKEN: 'fixture', FEISHU_APP_ID: 'fixture', FEISHU_APP_SECRET: 'fixture',
      WECHAT_ACCOUNT_ID: 'fixture', WECHAT_BOT_TOKEN: 'fixture',
      DINGTALK_CLIENT_ID: 'fixture', DINGTALK_CLIENT_SECRET: 'fixture',
      WECOM_BOT_ID: 'fixture', WECOM_BOT_SECRET: 'fixture',
      QQ_APP_ID: 'fixture', QQ_APP_SECRET: 'fixture',
      SLACK_BOT_TOKEN: 'fixture', SLACK_APP_TOKEN: 'fixture',
    }
    expect(getConfiguredAdapterPlatforms({ configDir: selected, env }).sort()).toEqual([
      'dingtalk', 'feishu', 'qq', 'slack', 'telegram', 'wechat', 'wecom', 'whatsapp',
    ])
    fs.writeFileSync(file, JSON.stringify({ whatsapp: { authDir: path.join(tmpDir, 'external') } }))
    expect(getConfiguredAdapterPlatforms({ configDir: selected, env: {} })).toEqual([])
    fs.writeFileSync(file, '{')
    expect(() => getConfiguredAdapterPlatforms({ configDir: selected, env: {} })).toThrow()
  })

  it('reads credentials from the config file', () => {
    writeConfig({
      wecom: { botId: 'bot-1', secret: 'secret-1' },
      qq: { appId: 'app-1', appSecret: 'secret-2' },
      slack: { botToken: 'xoxb-1', appToken: 'xapp-1' },
    })

    const config = loadConfig()

    expect(config.wecom).toMatchObject({ botId: 'bot-1', secret: 'secret-1' })
    expect(config.qq).toMatchObject({ appId: 'app-1', appSecret: 'secret-2' })
    expect(config.slack).toMatchObject({ botToken: 'xoxb-1', appToken: 'xapp-1' })
  })

  // Standalone runs configure the adapter purely through env; the file is the
  // desktop's channel. Env must win, exactly as it does for the older
  // platforms.
  it.each([
    ['WECOM_BOT_ID', 'wecom', 'botId'],
    ['WECOM_BOT_SECRET', 'wecom', 'secret'],
    ['QQ_APP_ID', 'qq', 'appId'],
    ['QQ_APP_SECRET', 'qq', 'appSecret'],
    ['SLACK_BOT_TOKEN', 'slack', 'botToken'],
    ['SLACK_APP_TOKEN', 'slack', 'appToken'],
  ] as const)('lets %s override the file value', (envKey, platform, field) => {
    writeConfig({ [platform]: { [field]: 'from-file' } })
    setEnv(envKey, 'from-env')

    expect((loadConfig()[platform] as unknown as Record<string, string>)[field]).toBe('from-env')
  })

  it('defaults every new platform to empty credentials and closed access', () => {
    const config = loadConfig()

    for (const platform of ['wecom', 'qq', 'slack'] as const) {
      expect(config[platform].allowedUsers).toEqual([])
      expect(config[platform].pairedUsers).toEqual([])
      expect(config[platform].defaultWorkDir).toBeTruthy()
    }
    expect(config.wecom.botId).toBe('')
    expect(config.qq.appId).toBe('')
    expect(config.slack.botToken).toBe('')
  })

  it('honours a per-platform project boundary that replaces the global one', () => {
    const scoped = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-'))
    try {
      writeConfig({
        allowedProjectRoots: [tmpDir],
        slack: { allowedProjectRoots: [scoped] },
      })
      const config = loadConfig()

      expect(resolveAllowedProjectRoots(config, config.slack)).toEqual([fs.realpathSync(scoped)])
      expect(resolveAllowedProjectRoots(config, config.qq)).toEqual([fs.realpathSync(tmpDir)])
    } finally {
      fs.rmSync(scoped, { recursive: true, force: true })
    }
  })
})

describe('pairing for WeCom / QQ / Slack', () => {
  // Deny-by-default is the whole authorization model: an unconfigured platform
  // must not be open, and a paired user must be recognised.
  it.each(['wecom', 'qq', 'slack'] as const)('is closed by default for %s', (platform: ImPlatform) => {
    expect(isPaired(platform, 'someone', { [platform]: { pairedUsers: [], allowedUsers: [] } }))
      .toBe(false)
  })

  it.each(['wecom', 'qq', 'slack'] as const)('recognises a paired %s user', (platform: ImPlatform) => {
    expect(
      isPaired(platform, 'someone', {
        [platform]: {
          pairedUsers: [{ userId: 'someone', displayName: 'Someone', pairedAt: 1 }],
          allowedUsers: [],
        },
      }),
    ).toBe(true)
  })

  it.each(['wecom', 'qq', 'slack'] as const)('recognises an allowlisted %s user', (platform: ImPlatform) => {
    expect(isPaired(platform, 'allowed', { [platform]: { pairedUsers: [], allowedUsers: ['allowed'] } }))
      .toBe(true)
  })
})

describe('loadConfig Feishu tenant domain', () => {
  // The scan flow can provision a bot on either brand, and the adapter picks
  // its API origin from this value — a wrong default cannot authenticate.
  it('defaults to feishu when nothing is configured', () => {
    expect(loadConfig().feishu.domain).toBe('feishu')
  })

  it('reads lark from the config file', () => {
    writeConfig({ feishu: { domain: 'lark' } })

    expect(loadConfig().feishu.domain).toBe('lark')
  })

  it('lets FEISHU_DOMAIN override the file', () => {
    writeConfig({ feishu: { domain: 'lark' } })
    setEnv('FEISHU_DOMAIN', 'feishu')

    expect(loadConfig().feishu.domain).toBe('feishu')
  })

  it('falls back to feishu for an unrecognised value rather than passing it through', () => {
    writeConfig({ feishu: { domain: 'example.com' } })

    expect(loadConfig().feishu.domain).toBe('feishu')
  })
})
