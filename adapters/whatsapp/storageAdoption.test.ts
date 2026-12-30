import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { copyFile, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as baileys from '@whiskeysockets/baileys'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { isWhatsAppAuthFile, validateWhatsAppAuthDirectory } from './storageAdoption.js'

const accountJid = '15550100001@s.whatsapp.net'
const deviceJid = '15550100001:7@c.us'
const otherAccount = '15550100002@s.whatsapp.net'
const appKeyId = '/+8='
const appKeyFile = 'app-state-sync-key-__+8=.json'
const invalidAuth = 'WhatsApp authentication directory could not be validated'

let root: string
let directory: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'whatsapp-adoption-'))
  directory = join(root, 'auth')
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function writeLinkedCredentials(id = deviceJid, keyId?: string) {
  const auth = await baileys.useMultiFileAuthState(directory)
  auth.state.creds.me = { id }
  auth.state.creds.myAppStateKeyId = keyId
  await auth.saveCreds()
  return auth
}

async function snapshot() {
  return Promise.all((await readdir(directory)).sort().map(async name => [
    name, await readFile(join(directory, name)),
  ] as const))
}

async function expectRejectedWithoutChanges() {
  const before = await snapshot()
  for (const readOnly of [true, false]) {
    await expect(validateWhatsAppAuthDirectory(directory, accountJid, { readOnly })).rejects.toEqual(new Error(invalidAuth))
    expect(await snapshot()).toEqual(before)
  }
}

describe('isWhatsAppAuthFile', () => {
  test('recognizes flat files from the locked reader', () => {
    for (const name of [
      'creds.json', 'pre-key-17.json', 'session-15550100001.7.json',
      'sender-key-123@g.us--15550100001--7.json', 'sender-key-memory-123@g.us.json',
      appKeyFile, 'app-state-sync-version-critical_block.json', 'lid-mapping-123_reverse.json',
      'device-list-15550100001.json', 'tctoken-15550100001@s.whatsapp.net.json',
      'identity-key-15550100001_1.7.json', 'identity-key-15550100001.0.json',
      'message-secret-123@g.us_15550100001@s.whatsapp.net_a%5fb.json', 'session-101.7.json',
      'identity-key-15550100001.7.json', 'message-secret-123@g.us_15550100001@s.whatsapp.net_id%5f%2f.json',
    ]) {
      expect(isWhatsAppAuthFile(name)).toBe(true)
      expect(isWhatsAppAuthFile(`${name}.bak`)).toBe(true)
    }
  })

  test('rejects unknown files and unsafe key names', () => {
    for (const name of [
      'creds.json.tmp', 'CREDS.JSON', 'unknown-17.json', 'unknown-17.json.bak', 'pre-key-.json',
      'identity-key-.json', 'message-secret-.json.bak', 'message-secret-bad%zz.json', 'session-x%2f.json',
      'session-17.json.bak.bak', 'creds.json.bak.bak', 'pre-key-17.json.tmp', 'session-__proto__.json.bak',
      'identity-key-17.json',
      'unknown.json.bak', 'session-101.json.bak.bak', 'session-101.json.tmp', 'message-secret-a%zz.json',
      'identity-key-.7.json', 'session-123%41.json', 'message-secret-../file.json.bak',
      '../creds.json', '/creds.json', 'session-../other.json', 'session-..\\other.json',
      'session-123:7.json', 'session-123\0.json', 'session-123\n.json', 'session-__proto__.json',
      `pre-key-${'a'.repeat(250)}.json`, `pre-key-${'a'.repeat(240)}.json.bak`,
    ]) expect(isWhatsAppAuthFile(name)).toBe(false)
  })
})

describe('validateWhatsAppAuthDirectory', () => {
  test('validates a 7.0.0-rc.9 binding and backup when Baileys exposes only its package entry', async () => {
    const bytes = { type: 'Buffer', data: Buffer.alloc(32, 42).toString('base64') }
    const signature = { type: 'Buffer', data: Buffer.alloc(64, 43).toString('base64') }
    const keyPair = { public: bytes, private: bytes }
    const creds = {
      me: { id: deviceJid }, myAppStateKeyId: appKeyId, registered: true,
      noiseKey: keyPair, pairingEphemeralKeyPair: keyPair, signedIdentityKey: keyPair,
      signedPreKey: { keyPair, signature, keyId: 1 }, registrationId: 7, advSecretKey: bytes.data,
      processedHistoryMessages: [], nextPreKeyId: 1, firstUnuploadedPreKeyId: 1,
      accountSyncCounter: 0, accountSettings: { unarchiveChats: false },
    }
    const files = {
      'creds.json': JSON.stringify({ ...creds, accountSyncCounter: 1 }),
      'creds.json.bak': JSON.stringify(creds),
      [appKeyFile]: JSON.stringify({ keyData: bytes }),
    }
    await mkdir(directory)
    for (const [name, contents] of Object.entries(files)) await writeFile(join(directory, name), contents)

    const script = String.raw`
      Bun.plugin({
        name: 'baileys-public-entry',
        setup(builder) {
          builder.onResolve({ filter: /^@whiskeysockets\/baileys\// }, ({ path }) => {
            throw new Error('Unexported Baileys subpath: ' + path)
          })
        },
      })
      const { validateWhatsAppAuthDirectory } = await import('./storageAdoption.ts')
      await validateWhatsAppAuthDirectory(process.env.WHATSAPP_AUTH_DIR, process.env.WHATSAPP_ACCOUNT_JID, { readOnly: true })
      await validateWhatsAppAuthDirectory(process.env.WHATSAPP_AUTH_DIR, process.env.WHATSAPP_ACCOUNT_JID)
    `
    const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', '--eval', script], {
      cwd: import.meta.dir,
      env: createSandboxedTestEnvironment(root, { WHATSAPP_AUTH_DIR: directory, WHATSAPP_ACCOUNT_JID: accountJid }),
      stdout: 'ignore', stderr: 'pipe', timeout: 10_000,
    })
    const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(exitCode, stderr).toBe(0)
    expect((await readdir(directory)).sort()).toEqual(Object.keys(files).sort())
    for (const [name, contents] of Object.entries(files)) {
      expect(await readFile(join(directory, name), 'utf8')).toBe(contents)
    }
  }, 15_000)

  test('validates the source read-only but rejects a copy the public Baileys reader cannot open', async () => {
    await writeLinkedCredentials()
    const reader = spyOn(baileys, 'useMultiFileAuthState').mockRejectedValue(new Error('fixture read failure'))
    try {
      await expect(validateWhatsAppAuthDirectory(directory, accountJid, { readOnly: true })).resolves.toBeUndefined()
      expect(reader).not.toHaveBeenCalled()
      await expect(validateWhatsAppAuthDirectory(directory, accountJid)).rejects.toEqual(new Error(invalidAuth))
    } finally {
      reader.mockRestore()
    }
  })

  test('reads Baileys-written credentials and rotated key backups without changing bytes', async () => {
    const auth = await writeLinkedCredentials(deviceJid, appKeyId)
    const secretId = baileys.getMessageSecretKeyId({ remoteJid: '123@g.us', participant: deviceJid, id: 'id_:/%\\' }, accountJid)
    if (!secretId) throw new Error('Missing fixture message secret ID')
    const writeKeys = (bytes: Buffer) => auth.state.keys.set({
      'app-state-sync-key': { [appKeyId]: { keyData: bytes } },
      'pre-key': { '17': { public: bytes, private: bytes } },
      session: { '15550100001.7': bytes },
      'identity-key': { '15550100001.7': bytes },
      'message-secret': { [secretId]: { secret: bytes, timestampS: 100, expiresAtS: 200 } },
      'sender-key': { '123@g.us::15550100001::7': bytes },
      'sender-key-memory': { '123@g.us': { [deviceJid]: true } },
      'app-state-sync-version': { critical_block: { version: 0, hash: bytes, indexValueMap: {} } },
      'lid-mapping': { '123_reverse': '15550100001' },
      'device-list': { '15550100001': ['7'] },
      tctoken: { [accountJid]: { token: bytes } },
    })
    await writeKeys(Buffer.alloc(32, 42))
    const first = await snapshot()
    Object.assign(auth.state.creds, { futureField: 'preserve me', futureWrapper: { type: 'FutureBuffer', data: 'Kg==' } })
    await auth.saveCreds()
    await writeKeys(Buffer.alloc(32, 43))
    for (const [name, bytes] of first) {
      expect(await readFile(join(directory, `${name}.bak`))).toEqual(bytes)
    }
    const before = await snapshot()
    await expect(validateWhatsAppAuthDirectory(directory, accountJid, { readOnly: true })).resolves.toBeUndefined()
    expect(await snapshot()).toEqual(before)
    await expect(validateWhatsAppAuthDirectory(directory, accountJid)).resolves.toBeUndefined()
    expect(await snapshot()).toEqual(before)
  })

  test('accepts a linked account with neither an optional backup nor an app-state reference', async () => {
    await writeLinkedCredentials()
    await expect(validateWhatsAppAuthDirectory(directory, accountJid)).resolves.toBeUndefined()
  })

  test.each([true, false])('checks rotated keys independently of the reader fallback (readOnly: %s)', async readOnly => {
    const auth = await writeLinkedCredentials()
    const id = '15550100001.7'
    const secretId = `${accountJid}_${accountJid}_test%5fid`
    for (const byte of [1, 2]) {
      await auth.state.keys.set({
        'identity-key': { [id]: Buffer.alloc(33, byte) },
        'message-secret': { [secretId]: { secret: Buffer.alloc(32, byte), timestampS: 1 } },
        session: { [id]: Buffer.alloc(32, byte) },
      })
    }
    const original = await snapshot()
    const validate = () => validateWhatsAppAuthDirectory(directory, accountJid, { readOnly })
    await expect(validate()).resolves.toBeUndefined()
    expect(await snapshot()).toEqual(original)
    for (const length of [1, 31, 32, 33, 34]) {
      const path = join(directory, `identity-key-${id}.json.bak`)
      const bytes = await readFile(path)
      await writeFile(path, JSON.stringify(Buffer.alloc(length), baileys.BufferJSON.replacer))
      if (length === 32 || length === 33) await expect(validate()).resolves.toBeUndefined()
      else await expect(validate()).rejects.toThrow(invalidAuth)
      await writeFile(path, bytes)
    }
    for (const file of [`session-${id}.json`, `identity-key-${id}.json.bak`, `message-secret-${secretId}.json.bak`]) {
      const path = join(directory, file)
      const bytes = await readFile(path)
      await writeFile(path, '{broken')
      await expect(validate()).rejects.toThrow(invalidAuth)
      expect(await readFile(path, 'utf8')).toBe('{broken')
      await writeFile(path, bytes)
    }
    await rm(join(directory, `session-${id}.json`))
    const orphaned = await snapshot()
    await expect(validate()).rejects.toThrow(invalidAuth)
    expect(await snapshot()).toEqual(orphaned)
  })

  test('rejects missing or fallback credentials without creating or restoring files', async () => {
    for (const readOnly of [true, false]) {
      await expect(validateWhatsAppAuthDirectory(directory, accountJid, { readOnly })).rejects.toThrow(invalidAuth)
    }
    expect(await readdir(root)).toEqual([])
    await writeLinkedCredentials()
    await copyFile(join(directory, 'creds.json'), join(directory, 'creds.json.bak'))
    await rm(join(directory, 'creds.json'))
    await expectRejectedWithoutChanges()
    expect(await readdir(directory)).toEqual(['creds.json.bak'])
    await writeFile(join(directory, 'creds.json'), '{fake secret')
    await expectRejectedWithoutChanges()
    expect(await readFile(join(directory, 'creds.json'), 'utf8')).toBe('{fake secret')
  })

  test('rejects unlinked credentials, a mismatched account and malformed account JIDs', async () => {
    const auth = await baileys.useMultiFileAuthState(directory)
    await auth.saveCreds()
    await expect(validateWhatsAppAuthDirectory(directory, accountJid)).rejects.toThrow(invalidAuth)
    await writeLinkedCredentials(otherAccount)
    await expect(validateWhatsAppAuthDirectory(directory, accountJid)).rejects.toThrow(invalidAuth)
    await writeLinkedCredentials('15550100001:invalid@s.whatsapp.net')
    await expect(validateWhatsAppAuthDirectory(directory, accountJid)).rejects.toThrow(invalidAuth)
    await writeLinkedCredentials('15550100001@g.us')
    await expect(validateWhatsAppAuthDirectory(directory, '15550100001@g.us')).rejects.toThrow(invalidAuth)
  })

  test('rejects linked-looking credentials that lack the keys needed by the adapter', async () => {
    await mkdir(directory)
    await writeFile(join(directory, 'creds.json'), JSON.stringify({ me: { id: accountJid } }))
    await expect(validateWhatsAppAuthDirectory(directory, accountJid)).rejects.toThrow(invalidAuth)
  })

  test('only accepts a same-device pre-link backup alongside a verified QR login with explicit opt-in', async () => {
    const auth = await baileys.useMultiFileAuthState(directory)
    await auth.saveCreds()
    auth.state.creds.me = { id: deviceJid }
    await auth.saveCreds()
    const options = { readOnly: true, allowPreLinkBackup: true }
    const before = await snapshot()
    await expect(validateWhatsAppAuthDirectory(directory, accountJid, options)).resolves.toBeUndefined()
    await expectRejectedWithoutChanges()
    await expect(validateWhatsAppAuthDirectory(directory, otherAccount, options)).rejects.toThrow(invalidAuth)
    expect(await snapshot()).toEqual(before)

    const otherDevice: baileys.AuthenticationCreds = {
      ...baileys.initAuthCreds(),
      registrationId: auth.state.creds.registrationId,
    }
    await writeFile(join(directory, 'creds.json.bak'), JSON.stringify(otherDevice, baileys.BufferJSON.replacer))
    const foreign = await snapshot()
    await expect(validateWhatsAppAuthDirectory(directory, accountJid, options)).rejects.toThrow(invalidAuth)
    expect(await snapshot()).toEqual(foreign)
  })

  test('rejects lossy UTF-8 in a credential backup without rewriting it', async () => {
    const auth = await writeLinkedCredentials()
    const bytes = Buffer.from(JSON.stringify({ ...auth.state.creds, note: 'fixture' }, baileys.BufferJSON.replacer))
    bytes[bytes.lastIndexOf('fixture')] = 0xff
    await writeFile(join(directory, 'creds.json.bak'), bytes)
    await expectRejectedWithoutChanges()
  })

  test('requires a present backup to parse and match the linked account', async () => {
    await writeLinkedCredentials(otherAccount)
    await copyFile(join(directory, 'creds.json'), join(directory, 'creds.json.bak'))
    await writeLinkedCredentials()
    await expectRejectedWithoutChanges()
    await writeFile(join(directory, 'creds.json.bak'), `{fake secret ${accountJid}`)
    await expectRejectedWithoutChanges()
  })

  test('rejects a missing directly referenced key in either credential file', async () => {
    await writeLinkedCredentials(deviceJid, appKeyId)
    await expectRejectedWithoutChanges()
    await copyFile(join(directory, 'creds.json'), join(directory, 'creds.json.bak'))
    await writeLinkedCredentials()
    await expectRejectedWithoutChanges()
  })

  test.each(['missing', 'corrupt'])('rejects a %s primary key even when Baileys reads its backup', async condition => {
    const auth = await writeLinkedCredentials()
    const id = '15550100001.7'
    const primary = join(directory, `session-${id}.json`)
    const previous = Buffer.alloc(32, 42)
    await auth.state.keys.set({ session: { [id]: previous } })
    await auth.state.keys.set({ session: { [id]: Buffer.alloc(32, 43) } })
    if (condition === 'missing') await rm(primary)
    else await writeFile(primary, '{fake secret')
    expect((await auth.state.keys.get('session', [id]))[id]).toEqual(previous)
    await expectRejectedWithoutChanges()
  })

  test.each(['{fake secret', 'null', '{}', '{"keyData":[-1]}'])('rejects a damaged sync key backup %s beside a valid primary', async contents => {
    const auth = await writeLinkedCredentials(deviceJid, appKeyId)
    await auth.state.keys.set({ 'app-state-sync-key': { [appKeyId]: { keyData: Buffer.alloc(32, 42) } } })
    await writeFile(join(directory, `${appKeyFile}.bak`), contents)
    await expectRejectedWithoutChanges()
  })

  test.each(['identity-key-15550100001.7', 'message-secret-123@g.us_15550100001@s.whatsapp.net_id'])(
    'rejects unusable %s records in either generation', async key => {
      const auth = await writeLinkedCredentials()
      const bytes = Buffer.alloc(32, 42)
      await auth.state.keys.set({
        'identity-key': { '15550100001.7': bytes },
        'message-secret': { '123@g.us_15550100001@s.whatsapp.net_id': { secret: bytes } },
      })
      const primary = join(directory, `${key}.json`)
      const valid = await readFile(primary)
      const invalid = JSON.stringify({ secret: { type: 'Buffer', data: 'Kg==' } })
      await writeFile(`${primary}.bak`, invalid)
      await expectRejectedWithoutChanges()
      await writeFile(`${primary}.bak`, valid)
      await writeFile(primary, invalid)
      await expectRejectedWithoutChanges()
    },
  )

  test('rejects a corrupt unreferenced key backup even if the primary parses', async () => {
    const auth = await writeLinkedCredentials()
    await auth.state.keys.set({ session: { '15550100001.7': Buffer.alloc(32, 42) } })
    await writeFile(join(directory, 'session-15550100001.7.json.bak'), '{fake secret')
    await expectRejectedWithoutChanges()
  })

  test('accepts a linked account whose sync key uses a JSON byte array', async () => {
    await writeLinkedCredentials(deviceJid, appKeyId)
    await writeFile(join(directory, appKeyFile), JSON.stringify({ keyData: Array(32).fill(42) }))
    await expect(validateWhatsAppAuthDirectory(directory, accountJid)).resolves.toBeUndefined()
    await expect(validateWhatsAppAuthDirectory(directory, accountJid, { readOnly: true })).resolves.toBeUndefined()
  })

  test.each([
    '{}', '{"keyData":[]}', '{"keyData":[-1,256]}', '{"keyData":{"type":"FutureBuffer","data":"Kg=="}}',
  ])('rejects unusable unreferenced sync key %s', async contents => {
    await writeLinkedCredentials()
    await writeFile(join(directory, appKeyFile), contents)
    await expect(validateWhatsAppAuthDirectory(directory, accountJid, { readOnly: true })).rejects.toThrow(invalidAuth)
    await expect(validateWhatsAppAuthDirectory(directory, accountJid)).rejects.toThrow(invalidAuth)
    expect(await readFile(join(directory, appKeyFile), 'utf8')).toBe(contents)
  })

  test('rejects any companion the reader cannot parse, including unreferenced keys', async () => {
    await writeLinkedCredentials()
    for (const contents of ['{fake secret', 'null']) {
      await writeFile(join(directory, 'session-15550100001.7.json'), contents)
      await expect(validateWhatsAppAuthDirectory(directory, accountJid)).rejects.toThrow(invalidAuth)
    }
    await rm(join(directory, 'session-15550100001.7.json'))
    await writeFile(join(directory, appKeyFile), '{"fingerprint":"fake secret"}')
    await expect(validateWhatsAppAuthDirectory(directory, accountJid)).rejects.toEqual(new Error(invalidAuth))
  })

  test('rejects unknown files, non-regular entries, and hard links', async () => {
    await writeLinkedCredentials()
    const unknown = join(directory, 'unrelated.json')
    await writeFile(unknown, '{}')
    await expect(validateWhatsAppAuthDirectory(directory, accountJid)).rejects.toThrow(invalidAuth)
    await rm(unknown)
    const known = join(directory, 'pre-key-17.json')
    await mkdir(known)
    await expect(validateWhatsAppAuthDirectory(directory, accountJid)).rejects.toThrow(invalidAuth)
    await rm(known, { recursive: true })
    const outside = join(root, 'external.json')
    await writeFile(outside, '{}')
    await link(outside, known)
    await expect(validateWhatsAppAuthDirectory(directory, accountJid)).rejects.toThrow(invalidAuth)
  })

  test.skipIf(process.platform === 'win32')('rejects symbolic links at the directory or file boundary', async () => {
    await writeLinkedCredentials()
    const alias = join(root, 'alias')
    await symlink(directory, alias, 'dir')
    await expect(validateWhatsAppAuthDirectory(alias, accountJid)).rejects.toThrow(invalidAuth)
    const outside = join(root, 'external.json')
    await writeFile(outside, '{}')
    await symlink(outside, join(directory, 'pre-key-17.json'))
    await expect(validateWhatsAppAuthDirectory(directory, accountJid)).rejects.toThrow(invalidAuth)
  })
})
