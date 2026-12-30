import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import * as lockfile from '../../utils/lockfile.js'
import { resetMarketCacheForTests } from '../services/market/cache.js'
import { readMarketSyncMeta, withInstallationLock } from '../services/market/installationIdentity.js'
import {
  installMarketSkill,
  resetInstallLocksForTests,
  uninstallMarketSkill,
} from '../services/market/installService.js'
import { ApiError } from '../middleware/errorHandler.js'
import { MARKET_LIMITS } from '../services/market/types.js'
import { createRemoteHostApi } from '../api/remoteHost.js'
import { REMOTE_HOST_HEADER, REMOTE_HOST_PROTOCOL, REMOTE_PROTOCOL_HEADER } from '../services/remoteHostProtocol.js'
import { exportSkillBundle, recoverInterruptedSkillPublishes } from '../services/remoteHostSkillSync.js'
import { applyRemoteSync, exportRemoteSync } from '../services/remoteHostSync.js'

let tmpHome: string
let originalClaudeConfigDir: string | undefined
const originalFetch = globalThis.fetch

const SKILL_MD = '---\nname: demo\n---\n# Demo skill'
const HELPER_PY = 'print("hello")\n'

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf-8').digest('hex')
}

type FileSpec = {
  path: string
  content: string
  sha256?: string | null
  advertisedSize?: number
}

/**
 * Stubs the ClawHub API surface used by install:
 * detail → versions/{v} (file list) → file?path= for each file.
 */
let requestedUrls: string[] = []

function stubClawhub(files: FileSpec[], opts: { corruptPath?: string } = {}) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    requestedUrls.push(url)
    const parsed = new URL(url)
    if (parsed.pathname.includes('/file')) {
      const filePath = parsed.searchParams.get('path')
      const file = files.find((f) => f.path === filePath)
      if (!file) return new Response('Not found', { status: 404 })
      const content = opts.corruptPath === file.path ? `${file.content}<tampered>` : file.content
      return new Response(content, { status: 200, headers: { 'Content-Type': 'text/plain' } })
    }
    if (parsed.pathname.includes('/versions/')) {
      return Response.json({
        version: {
          version: '1.0.0',
          license: 'MIT',
          files: files.map((f) => ({
            path: f.path,
            size: f.advertisedSize ?? Buffer.byteLength(f.content, 'utf-8'),
            sha256: f.sha256 === null ? undefined : (f.sha256 ?? sha256(f.content)),
          })),
        },
      })
    }
    // detail
    const slug = decodeURIComponent(parsed.pathname.split('/').pop() || 'demo')
    return Response.json({
      skill: { slug, displayName: 'Demo', summary: 'demo', description: SKILL_MD },
      latestVersion: { version: '1.0.0' },
      owner: { handle: parsed.searchParams.get('owner') || 'alice' },
    })
  }) as typeof fetch
}

beforeEach(async () => {
  requestedUrls = []
  resetMarketCacheForTests()
  resetInstallLocksForTests()
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'market-install-test-'))
  originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, '.claude')
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir
  await fs.rm(tmpHome, { recursive: true, force: true })
})

describe('installMarketSkill', () => {
  function remoteClient(identity = () => 'fixture') {
    const originalToken = process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN
    process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = 'fixture-local'
    const device = new AbortController()
    const handler = createRemoteHostApi({
      identity,
      diagnostics: async () => ({ headless: true, systemBrowser: false, chineseFonts: 'missing' }),
    })
    const context = {
      remoteBrowser: true, remoteDeviceId: 'desktop', remoteDeviceExpiresAt: Date.now() + 60_000,
      remoteHostAccess: { signal: device.signal },
    }
    async function request(route: string, body?: unknown) {
      const local = route === '/grants'
      const url = new URL('https://fixture.test/api/remote-host' + route)
      const response = await handler(new Request(url, {
        method: local ? 'PUT' : body ? 'POST' : 'GET',
        headers: {
          Authorization: local ? 'Bearer fixture-local' : 'Bearer native_' + 'x'.repeat(43),
          [REMOTE_PROTOCOL_HEADER]: String(REMOTE_HOST_PROTOCOL), [REMOTE_HOST_HEADER]: 'fixture',
        },
        body: JSON.stringify(body),
      }), url, local ? {} : context)
      expect(response.status).toBe(200)
      return response.json()
    }
    const grant = (enabled: boolean) => request('/grants', { deviceId: 'desktop', grant: 'extensions', enabled })
    const close = () => {
      device.abort()
      if (originalToken === undefined) delete process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN
      else process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = originalToken
    }
    return { request, grant, close }
  }

  it('revoking extensions during a market download prevents publication even after a new grant', async () => {
    const { request, grant, close } = remoteClient()
    const item = { kind: 'skill', name: 'demo', data: {
      id: 'clawhub:demo', source: 'clawhub', slug: 'demo', owner: 'bob', installedAt: '2026-01-01', fileCount: 2,
    } }
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }, { path: 'helper.py', content: HELPER_PY }])
    const fixture = globalThis.fetch
    let download: AbortSignal | null | undefined
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!download && String(input).includes('/file?')) {
        download = init?.signal
        await grant(false)
        await grant(true)
      }
      return fixture(input, init)
    }) as typeof fetch
    try {
      await request('')
      await grant(true)
      expect(await request('/sync/preview', item)).toEqual({ status: 'ready' })
      expect(await request('/sync/apply', item)).toEqual({ status: 'failed' })
      expect(download?.aborted).toBe(true)
      expect(requestedUrls.filter(url => url.includes('/file?'))).toHaveLength(1)
      const config = path.join(tmpHome, '.claude')
      const target = path.join(config, 'skills', 'demo')
      expect(await fs.stat(target).catch(() => null)).toBeNull()
      expect(await fs.readdir(path.join(config, 'echoflow-code', 'tmp'))).toEqual([])
      expect(await request('/sync/apply', item)).toEqual({ status: 'added' })
      expect(await fs.readFile(path.join(target, 'helper.py'), 'utf8')).toBe(HELPER_PY)
      expect(requestedUrls.every(url => new URL(url).searchParams.get('owner') === 'bob')).toBe(true)
      expect(JSON.parse(await fs.readFile(path.join(target, '.market-meta.json'), 'utf8')).owner).toBe('bob')
    } finally {
      close()
    }
  })

  it('sync upgrade stops a market publication if the host changes while creating its required receipt', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const item = { kind: 'skill', name: 'demo', data: {
      id: 'clawhub:demo', source: 'clawhub', slug: 'demo', owner: 'alice',
      version: '1.0.0', installedAt: 'fixture', fileCount: 1,
    } }
    let host = 'fixture'
    const { request, grant, close } = remoteClient(() => host)
    const open = fs.open
    const staging = spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args)
      if (args[1] === 'wx' && String(args[0]).endsWith('.json.required')) host = 'replacement'
      return handle
    })
    try {
      await request('')
      await grant(true)
      const result = await request('/sync/apply', item)
      expect(host).toBe('replacement')
      expect(result).toEqual({ status: 'failed' })
      const root = path.join(tmpHome, '.claude')
      await expect(fs.lstat(path.join(root, 'skills', 'demo'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await fs.readdir(path.join(root, 'echoflow-code', 'market-installations'))).toEqual([])
    } finally {
      staging.mockRestore()
      close()
    }
  })

  it('cancels a pending response body without retrying the download or leaving staging behind', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const fixture = globalThis.fetch
    const grant = new AbortController()
    let cancelled = false
    let downloads = 0
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).includes('/file?')) return fixture(input, init)
      downloads++
      return new Response(new ReadableStream<Uint8Array>({
        pull() { setTimeout(() => grant.abort(), 0) },
        cancel() { cancelled = true },
      }))
    }) as typeof fetch
    await expect(installMarketSkill('clawhub', 'demo', undefined, grant.signal)).rejects.toThrow()
    expect(cancelled).toBe(true)
    expect(downloads).toBe(1)
    expect(await fs.readdir(path.join(tmpHome, '.claude', 'echoflow-code', 'tmp'))).toEqual([])
    expect(await fs.stat(path.join(tmpHome, '.claude', 'skills', 'demo')).catch(() => null)).toBeNull()
  })

  it.each([true, false])('publishes cross-device copies only while still authorized (revoke=%s)', async revoke => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const grant = new AbortController()
    const skills = path.join(tmpHome, '.claude', 'skills')
    const target = path.join(skills, 'demo')
    const originalCopy = fs.cp
    const rename = spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('cross-device'), { code: 'EXDEV' }))
    const copy = spyOn(fs, 'cp').mockImplementationOnce(async (from, to, options) => {
      await originalCopy(from, to, options)
      expect(await fs.stat(target).catch(() => null)).toBeNull()
      if (revoke) grant.abort()
    })
    try {
      const result = installMarketSkill('clawhub', 'demo', undefined, grant.signal)
      if (revoke) await expect(result).rejects.toThrow()
      else expect((await result).installedPath).toBe(target)
      expect(copy).toHaveBeenCalledTimes(1)
      expect(await fs.readdir(skills)).toEqual(revoke ? [] : ['demo'])
      expect(await fs.readdir(path.join(tmpHome, '.claude', 'echoflow-code', 'tmp'))).toEqual([])
    } finally {
      copy.mockRestore()
      rename.mockRestore()
    }
  })

  it.each([false, true])('keeps installation staging inside the selected root and cleans it (checksum failure=%s)', async fail => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }], fail ? { corruptPath: 'SKILL.md' } : {})
    const fetchFixture = globalThis.fetch
    const temporary = path.join(tmpHome, '.claude', 'echoflow-code', 'tmp')
    let staging: string | undefined
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (new URL(url).pathname.endsWith('/file')) {
        const entries = await fs.readdir(temporary)
        expect(entries).toHaveLength(1)
        staging = path.join(temporary, entries[0]!)
        if (process.platform !== 'win32') expect((await fs.stat(staging)).mode & 0o777).toBe(0o700)
      }
      return fetchFixture(input)
    }) as typeof fetch
    if (fail) await expect(installMarketSkill('clawhub', 'demo')).rejects.toThrow('Checksum mismatch')
    else expect((await installMarketSkill('clawhub', 'demo')).skill.installState).toBe('installed')
    expect(staging).toBeDefined()
    expect(await fs.stat(staging!).catch(() => null)).toBeNull()
    expect(await fs.readdir(temporary)).toEqual([])
  })

  it('downloads, verifies and installs a skill with market meta', async () => {
    stubClawhub([
      { path: 'SKILL.md', content: SKILL_MD },
      { path: 'scripts/helper.py', content: HELPER_PY },
    ])

    const result = await installMarketSkill('clawhub', 'demo')

    expect(result.skill.installState).toBe('installed')
    const installed = path.join(tmpHome, '.claude', 'skills', 'demo')
    expect(result.installedPath).toBe(installed)
    expect(await fs.readFile(path.join(installed, 'SKILL.md'), 'utf-8')).toBe(SKILL_MD)
    expect(await fs.readFile(path.join(installed, 'scripts', 'helper.py'), 'utf-8')).toBe(HELPER_PY)
    const meta = JSON.parse(await fs.readFile(path.join(installed, '.market-meta.json'), 'utf-8'))
    expect(meta.id).toBe('clawhub:demo')
    expect(meta.owner).toBe('alice')
    expect(result.skill.installedInfo?.owner).toBe('alice')
    expect(requestedUrls.slice(1).every(url => new URL(url).searchParams.get('owner') === 'alice')).toBe(true)
    expect(meta.version).toBe('1.0.0')
    expect(meta.fileCount).toBe(2)
  })

  it('pins detail, file list and every download to the requested owner, over the catalog hint', async () => {
    // The fixture slug is in the curated catalog, which pins it to another owner.
    const catalogSlug = 'g' + 'it'
    stubClawhub([
      { path: 'SKILL.md', content: SKILL_MD },
      { path: 'scripts/helper.py', content: HELPER_PY },
    ])

    const result = await installMarketSkill('clawhub', catalogSlug, 'bob')

    expect(result.skill.installState).toBe('installed')
    const owners = requestedUrls.map((url) => new URL(url).searchParams.get('owner'))
    const paths = requestedUrls.map((url) => new URL(url).pathname)
    expect(paths.some((p) => p.includes('/versions/'))).toBe(true)
    expect(paths.filter((p) => p.endsWith('/file')).length).toBe(2)
    expect(owners.every((owner) => owner === 'bob')).toBe(true)
    const meta = JSON.parse(await fs.readFile(path.join(tmpHome, '.claude', 'skills', catalogSlug, '.market-meta.json'), 'utf-8'))
    expect(Object.keys(meta).sort()).toEqual(['fileCount', 'id', 'installedAt', 'owner', 'slug', 'source', 'version'])
    expect(meta.owner).toBe('bob')
  })

  it('without an owner a catalog slug installs the catalog owner\'s copy', async () => {
    const catalogSlug = 'g' + 'it'
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])

    await installMarketSkill('clawhub', catalogSlug)

    expect(requestedUrls.length).toBeGreaterThan(0)
    expect(requestedUrls.every((url) => new URL(url).searchParams.get('owner') === 'ivangdavila')).toBe(true)
  })

  it('refuses an unresolved owner or a publisher differing from the catalog before downloading', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const upstream = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request) => {
      const response = await upstream(input)
      const slug = new URL(String(input)).pathname.split('/').pop()
      if (slug !== 'demo' && slug !== 'git') return response
      return Response.json({ ...await response.json(), owner: slug === 'git' ? { handle: 'bob' } : undefined })
    }) as typeof fetch
    for (const [slug, owner] of [['demo', 'alice'], ['demo', undefined], ['git', undefined]] as const) {
      await expect(installMarketSkill('clawhub', slug, owner)).rejects.toBeInstanceOf(ApiError)
    }
    expect(requestedUrls.some(url => url.includes('/file?'))).toBe(false)
  })

  it('aborts on checksum mismatch and leaves no residue', async () => {
    stubClawhub(
      [
        { path: 'SKILL.md', content: SKILL_MD },
        { path: 'scripts/helper.py', content: HELPER_PY },
      ],
      { corruptPath: 'scripts/helper.py' },
    )

    await expect(installMarketSkill('clawhub', 'demo')).rejects.toThrow('Checksum mismatch')
    const exists = await fs.stat(path.join(tmpHome, '.claude', 'skills', 'demo')).catch(() => null)
    expect(exists).toBeNull()
  })

  it('skips checksum verification when the upstream provides no sha256', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD, sha256: null }])

    const result = await installMarketSkill('clawhub', 'demo')

    expect(result.skill.installState).toBe('installed')
  })

  it('rejects a second install while the target directory already exists', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    await installMarketSkill('clawhub', 'demo')
    resetMarketCacheForTests()
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])

    try {
      await installMarketSkill('clawhub', 'demo')
      expect.unreachable('should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError)
      expect((error as ApiError).statusCode).toBe(409)
    }
  })

  it('rejects concurrent installs of the same slug with 409', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])

    const first = installMarketSkill('clawhub', 'demo')
    const secondError = await installMarketSkill('clawhub', 'demo').catch((e) => e)

    expect(secondError).toBeInstanceOf(ApiError)
    expect((secondError as ApiError).code).toBe('MARKET_INSTALL_IN_PROGRESS')
    await first
  })

  it('rejects skills containing unsafe file paths', async () => {
    stubClawhub([
      { path: 'SKILL.md', content: SKILL_MD },
      { path: '../escape.sh', content: 'echo pwned' },
    ])

    try {
      await installMarketSkill('clawhub', 'demo')
      expect.unreachable('should have thrown')
    } catch (error) {
      expect((error as ApiError).statusCode).toBe(422)
    }
    const escaped = await fs.stat(path.join(tmpHome, '.claude', 'escape.sh')).catch(() => null)
    expect(escaped).toBeNull()
  })

  it('rejects skills without SKILL.md', async () => {
    stubClawhub([{ path: 'README.md', content: '# readme' }])

    try {
      await installMarketSkill('clawhub', 'demo')
      expect.unreachable('should have thrown')
    } catch (error) {
      expect((error as ApiError).code).toBe('MARKET_NOT_INSTALLABLE')
    }
  })

  it('rejects a downloaded file whose actual body exceeds the per-file limit', async () => {
    const oversized = `${SKILL_MD}\n${'x'.repeat(MARKET_LIMITS.maxFileSize)}`
    stubClawhub([{
      path: 'SKILL.md',
      content: oversized,
      sha256: null,
      advertisedSize: Buffer.byteLength(SKILL_MD),
    }])

    await expect(installMarketSkill('clawhub', 'demo'))
      .rejects.toThrow('exceeds the actual size limit')

    const target = path.join(tmpHome, '.claude', 'skills', 'demo')
    expect(await fs.stat(target).catch(() => null)).toBeNull()
  })

  it('rejects actual aggregate bytes above the total limit and leaves no install', async () => {
    const perFileBytes = Math.floor(MARKET_LIMITS.maxTotalSize / 5) + 1024
    const files: FileSpec[] = Array.from({ length: 5 }, (_, index) => {
      const prefix = index === 0 ? `${SKILL_MD}\n` : ''
      return {
        path: index === 0 ? 'SKILL.md' : `scripts/helper-${index}.txt`,
        content: prefix + 'x'.repeat(perFileBytes - Buffer.byteLength(prefix)),
        sha256: null,
        advertisedSize: 1,
      }
    })
    stubClawhub(files)

    await expect(installMarketSkill('clawhub', 'demo'))
      .rejects.toThrow('actual total size limit')

    const target = path.join(tmpHome, '.claude', 'skills', 'demo')
    expect(await fs.stat(target).catch(() => null)).toBeNull()
  })
})

describe('remote market installations', () => {
  const signal = new AbortController().signal
  const folder = () => path.join(tmpHome, '.claude', 'skills', 'demo')
  const receipts = () => path.join(tmpHome, '.claude', 'echoflow-code', 'market-installations')
  const exported = async () => (await exportRemoteSync()).find(item => item.kind === 'skill' && item.name === 'demo')

  it('sync upgrade keeps a displaced skill reserved during a market install', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    await fs.mkdir(folder(), { recursive: true })
    await fs.writeFile(path.join(folder(), 'SKILL.md'), 'original')
    const [bundle] = await exportSkillBundle('demo', true, signal)
    const storage = path.join(tmpHome, '.claude', '.skill-sync')
    await fs.mkdir(storage, { recursive: true })
    const workspace = await fs.mkdtemp(path.join(storage, 'upload-'))
    await fs.mkdir(path.join(workspace, 'new'))
    const marker = 'pending-' + process.pid + '-old-' + bundle!.data.version + '-demo'
    await fs.writeFile(path.join(workspace, marker), '')
    await fs.rename(folder(), path.join(workspace, 'old'))
    await expect(installMarketSkill('clawhub', 'demo', 'alice', signal)).rejects.toMatchObject({ statusCode: 409 })
    expect(requestedUrls.some(url => url.includes('/file?'))).toBe(false)
    await expect(fs.lstat(folder())).rejects.toMatchObject({ code: 'ENOENT' })
    // Neither recovery path may claim the name while both originals are pending.
    const other = path.join(receipts(), 'removing', 'demo', 'unresolved')
    await fs.mkdir(other, { recursive: true })
    await fs.writeFile(path.join(other, 'SKILL.md'), 'other')
    await recoverInterruptedSkillPublishes(signal)
    await expect(fs.lstat(folder())).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await fs.readFile(path.join(other, 'SKILL.md'), 'utf8')).toBe('other')
    expect(await fs.readFile(path.join(workspace, 'old', 'SKILL.md'), 'utf8')).toBe('original')
    expect(await fs.readFile(path.join(workspace, marker), 'utf8')).toBe('')
  })

  it.each(['document', 'bundle'])('sync upgrade keeps a pending market removal recoverable during %s sync', async kind => {
    const { recoverMarketRemovals } = await import('../services/market/installationIdentity.js')
    await fs.mkdir(folder(), { recursive: true })
    const text = 'new document'
    await fs.writeFile(path.join(folder(), 'SKILL.md'), text)
    const [bundle] = await exportSkillBundle('demo', true, signal)
    await fs.rename(folder(), path.join(tmpHome, 'source'))
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const installed = await installMarketSkill('clawhub', 'demo', 'alice')
    const token = installed.skill.installedInfo?.uninstallToken
    expect(token).toMatch(/^[a-f0-9]{64}$/)
    const staging = path.join(receipts(), 'removing', 'demo')
    await fs.mkdir(staging, { recursive: true })
    const pending = path.join(staging, 'market-' + token)
    await fs.rename(folder(), pending)
    const item = { kind: 'skill', name: 'demo', data: kind === 'bundle' ? bundle!.data : text }
    const verify = { ...item, data: { action: 'verify', digest: sha256(text) } }
    const check = await applyRemoteSync(false, verify, signal, signal)
    const preview = await applyRemoteSync(false, item, signal, signal)
    await expect(fs.lstat(folder())).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await fs.readFile(path.join(pending, 'SKILL.md'), 'utf8')).toBe(SKILL_MD)
    const write = await applyRemoteSync(true, item, signal, signal)
    await recoverMarketRemovals('demo')
    const restored = await fs.readFile(path.join(folder(), 'SKILL.md'), 'utf8')
    expect([check.status, preview.status, write.status, restored]).toEqual(['failed', 'failed', 'failed', SKILL_MD])
  })

  it.each(['current', 'wrong version', 'flagged', 'later version', 'later owner', 'later verdict', 'revoked'])(
    'sync upgrade checks the selected release before download and after a verified download (%s)', async change => {
      const grant = new AbortController()
      const data = {
        id: 'clawhub:demo', source: 'clawhub', slug: 'demo', owner: 'alice',
        version: change === 'wrong version' ? '0.9.0' : '1.0.0', installedAt: 'legacy', fileCount: 1,
      }
      const item = { kind: 'skill', name: 'demo', data }
      stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
      const registry = globalThis.fetch
      let downloads = 0
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const response = await registry(input, init)
        const url = new URL(input instanceof Request ? input.url : input)
        if (url.pathname.endsWith('/file')) {
          downloads++
          return response
        }
        const body = await response.json()
        if (url.pathname.includes('/versions/')) {
          const flagged = change === 'flagged' || (downloads > 0 && change === 'later verdict')
          body.version.security = { status: flagged ? 'suspicious' : 'clean' }
        } else if (downloads) {
          if (change === 'later version') body.latestVersion.version = '2.0.0'
          if (change === 'later owner') body.owner.handle = 'bob'
          if (change === 'revoked') grant.abort()
        }
        return Response.json(body)
      }) as typeof fetch
      expect(await applyRemoteSync(false, item, signal, grant.signal)).toEqual({ status: 'ready' })
      expect(requestedUrls).toHaveLength(0)
      const result = await applyRemoteSync(true, item, signal, grant.signal)
      expect(result.status).toBe(change === 'current' ? 'added' : 'failed')
      expect(downloads).toBe(change === 'wrong version' || change === 'flagged' ? 0 : 1)
      expect(requestedUrls.every(url => new URL(url).searchParams.get('owner') === 'alice')).toBe(true)
      if (change === 'revoked') expect(grant.signal.aborted).toBe(true)
      if (change === 'current') {
        expect((await exported())?.data).toMatchObject({ id: data.id, owner: data.owner, version: data.version })
      } else {
        await expect(fs.lstat(folder())).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await fs.readdir(receipts())).toEqual([])
      }
    },
  )

  it('pins the submitted version even if a caller changes the selection during acquisition', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const selection = { expectedVersion: '0.9.0' }
    const install = installMarketSkill('clawhub', 'demo', 'alice', signal, selection)
    selection.expectedVersion = '1.0.0'
    await expect(install).rejects.toMatchObject({ statusCode: 409, code: 'MARKET_NOT_INSTALLABLE' })
    expect(requestedUrls.some(url => url.includes('/file?'))).toBe(false)
    await expect(fs.stat(folder())).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('discards an instance exchanged while reading its contents and propagates cancellation', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    await installMarketSkill('clawhub', 'demo', 'alice')
    const saved = path.join(tmpHome, 'saved')
    const controller = new AbortController()
    const openFile = fs.open
    let reads = 0
    const open = spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await openFile(file, flags, mode)
      if (file === path.join(folder(), 'SKILL.md')) {
        if (++reads === 1) {
          await fs.rename(folder(), saved)
          await fs.cp(saved, folder(), { recursive: true })
        } else {
          controller.abort()
        }
      }
      return handle
    })
    try {
      expect(await readMarketSyncMeta('demo', signal)).toBeUndefined()
      await expect(readMarketSyncMeta('demo', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
      expect(reads).toBe(2)
    } finally {
      open.mockRestore()
    }
  })

  it('verifies SkillHub before its overview download and again before publishing', async () => {
    let version: string | undefined
    let latest: string | undefined
    let downloads = 0
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/files')) return Response.json({ files: [{ path: 'SKILL.md', size: SKILL_MD.length }] })
      if (url.pathname.endsWith('/file')) {
        if (++downloads === 2) version = '2'
        return new Response(SKILL_MD)
      }
      return Response.json({ skill: { slug: 'demo', version }, latestVersion: { version: latest } })
    }) as typeof fetch
    const install = () => installMarketSkill('skillhub', 'demo', undefined, signal, { expectedVersion: '1' })
    await expect(install()).rejects.toMatchObject({ statusCode: 409 })
    version = 'previous'
    latest = '1'
    await expect(install()).rejects.toMatchObject({ statusCode: 409 })
    expect(downloads).toBe(0)
    latest = undefined
    version = '1'
    await expect(install()).rejects.toMatchObject({ statusCode: 409 })
    await expect(fs.stat(folder())).rejects.toMatchObject({ code: 'ENOENT' })
    version = '1'
    expect((await install()).skill.version).toBe('1')
    expect(await readMarketSyncMeta('demo', signal)).toMatchObject({ id: 'skillhub:demo', version: '1' })
  })

  it('keeps version-pinned installs inside the existing lease and cancels the last release check', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const controller = new AbortController()
    const fixture = globalThis.fetch
    let details = 0
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(input)).pathname.endsWith('/demo') && ++details === 2) controller.abort()
      return fixture(input, init)
    }) as typeof fetch
    const pending = installMarketSkill('clawhub', 'demo', 'alice', controller.signal, { expectedVersion: '1.0.0' })
    await expect(installMarketSkill('clawhub', 'DEMO', 'bob', signal, { expectedVersion: '1.0.0' }))
      .rejects.toMatchObject({ code: 'MARKET_INSTALL_IN_PROGRESS' })
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(details).toBe(2)
    await expect(fs.stat(folder())).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('sync upgrade allows explicit reinstallation of a real unversioned SkillHub source without claiming a match', async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.pathname.endsWith('/file')) return new Response(SKILL_MD)
      if (url.pathname.endsWith('/files')) return Response.json({ files: [{ path: 'SKILL.md', size: SKILL_MD.length }] })
      return Response.json({ skill: { slug: 'demo' } })
    }) as typeof fetch
    await installMarketSkill('skillhub', 'demo')
    const original = path.join(folder(), '.market-meta.json')
    const marker = await fs.readFile(original, 'utf8')
    const item = await exported()
    expect(item?.data).toEqual(JSON.parse(marker))
    expect(item?.data).not.toHaveProperty('version')
    process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, 'destination')
    expect(await applyRemoteSync(false, item, signal, signal)).toEqual({ status: 'ready' })
    expect(await applyRemoteSync(true, item, signal, signal)).toEqual({ status: 'added' })
    const verify = { kind: 'skill', name: 'demo', data: { action: 'verify', marketId: 'skillhub:demo' } }
    expect(await applyRemoteSync(false, verify, signal, signal)).toEqual({ status: 'failed' })
    expect(await fs.readFile(path.join(tmpHome, 'destination', 'skills', 'demo', 'SKILL.md'), 'utf8')).toBe(SKILL_MD)
    expect(await fs.readFile(original, 'utf8')).toBe(marker)
  })

  it.each(['v1 owner', 'lost receipt', 'changed hidden file'])('sync upgrade uses the same installation proof for export and verify (%s)', async change => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }, { path: '.data', content: 'original' }])
    await installMarketSkill('clawhub', 'demo', 'alice')
    const marker = path.join(folder(), '.market-meta.json')
    let raw = await fs.readFile(marker, 'utf8')
    const file = path.join(receipts(), sha256(raw) + '.json')
    const selected = JSON.parse(raw)
    if (change === 'v1 owner') {
      const receipt = JSON.parse(await fs.readFile(file, 'utf8'))
      raw = JSON.stringify({ ...selected, owner: undefined })
      const digest = sha256(raw)
      await fs.writeFile(marker, raw)
      await fs.writeFile(path.join(receipts(), digest + '.json'), JSON.stringify({ ...receipt, marker: digest, pinned: true }))
    } else if (change === 'lost receipt') {
      await fs.rename(file, path.join(tmpHome, 'saved-receipt'))
      expect(await fs.readFile(file + '.required', 'utf8')).toBe('')
    } else {
      await fs.writeFile(path.join(folder(), '.data'), 'modified')
    }
    const data = { action: 'verify', marketId: selected.id, owner: 'alice', version: selected.version }
    const check = await applyRemoteSync(false, { kind: 'skill', name: 'demo', data }, signal, signal)
    const exportedMeta = (await exported())?.data
    expect({ check, exportedMeta }).toEqual(change === 'v1 owner'
      ? { check: { status: 'matched' }, exportedMeta: selected }
      : { check: { status: 'conflict' }, exportedMeta: null })
    expect(await fs.readFile(marker, 'utf8')).toBe(raw)
  })
})

describe('market installation safeguards', () => {
  it('honors a separate filesystem lease for aliases, removal and the next retry', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const result = await installMarketSkill('clawhub', 'demo', 'alice')
    const proof = { owner: 'alice', uninstallToken: result.skill.installedInfo?.uninstallToken }
    await withInstallationLock('demo', async () => {
      const busy = { statusCode: 409, code: 'MARKET_INSTALL_IN_PROGRESS' }
      await expect(installMarketSkill('clawhub', 'DEMO', 'bob')).rejects.toMatchObject(busy)
      await expect(uninstallMarketSkill('clawhub', 'demo', proof)).rejects.toMatchObject(busy)
    })
    expect(await fs.readFile(path.join(result.installedPath, 'SKILL.md'), 'utf8')).toBe(SKILL_MD)
    expect((await uninstallMarketSkill('clawhub', 'demo', proof)).removedPath).toBe(result.installedPath)
  })

  it('retains an accepted write if releasing the directory lease reports a late failure', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const acquire = lockfile.lock
    const lock = spyOn(lockfile, 'lock').mockImplementation(async (file, options) => {
      const release = await acquire(file, options)
      return async () => {
        await release()
        throw new Error('late release failure')
      }
    })
    try {
      const installed = await installMarketSkill('clawhub', 'demo')
      expect(installed.skill.installedInfo?.uninstallToken).toBeDefined()
      expect((await uninstallMarketSkill('clawhub', 'demo')).removedPath).toBe(installed.installedPath)
      expect(await fs.stat(installed.installedPath).catch(() => null)).toBeNull()
    } finally {
      lock.mockRestore()
    }
  })

  it('uses the author and token provided at submission even if the caller changes its selection', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const { installedPath, skill } = await installMarketSkill('clawhub', 'demo', 'alice')
    const selection = { owner: 'bob', uninstallToken: skill.installedInfo?.uninstallToken }
    const removing = uninstallMarketSkill('clawhub', 'demo', selection)
    selection.owner = 'alice'
    await expect(removing).rejects.toMatchObject({ statusCode: 409 })
    expect(await fs.readFile(path.join(installedPath, 'SKILL.md'), 'utf8')).toBe(SKILL_MD)
  })

  it('does not publish a skill with a substituted private receipt or remove the new receipt', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const receipts = path.join(tmpHome, '.claude', 'echoflow-code', 'market-installations')
    const openFile = fs.open
    let changed = ''
    const open = spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await openFile(file, flags, mode)
      if (flags === 'wx' && path.dirname(String(file)) === receipts && String(file).endsWith('.json')) {
        changed = String(file)
        const close = handle.close.bind(handle)
        handle.close = async () => {
          await close()
          const data = JSON.parse(await fs.readFile(changed, 'utf8'))
          await fs.rename(changed, path.join(tmpHome, 'original'))
          await fs.writeFile(changed, JSON.stringify({ ...data, owner: 'bob' }))
        }
      }
      return handle
    })
    try {
      await expect(installMarketSkill('clawhub', 'demo', 'alice')).rejects.toMatchObject({ statusCode: 409 })
    } finally {
      open.mockRestore()
    }
    expect(JSON.parse(await fs.readFile(changed, 'utf8')).owner).toBe('bob')
    expect(await fs.stat(path.join(tmpHome, '.claude', 'skills', 'demo')).catch(() => null)).toBeNull()
  })

  it('protects a directory created while publishing the required receipt', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const target = path.join(tmpHome, '.claude', 'skills', 'demo')
    const openFile = fs.open
    const open = spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      if (flags === 'wx' && String(file).endsWith('.required')) await fs.mkdir(target)
      return openFile(file, flags, mode)
    })
    try {
      await expect(installMarketSkill('clawhub', 'demo', 'alice')).rejects.toMatchObject({ statusCode: 409 })
    } finally {
      open.mockRestore()
    }
    expect(await fs.readdir(target)).toEqual([])
  })

  it('preserves a directory exchanged at the final removal rename', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const { skill, installedPath } = await installMarketSkill('clawhub', 'demo', 'alice')
    const saved = path.join(tmpHome, 'original')
    const move = fs.rename
    const rename = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith('.removed')) {
        await move(from, saved)
        await fs.mkdir(from)
        await fs.writeFile(path.join(String(from), 'manual'), 'keep')
      }
      await move(from, to)
    })
    try {
      await expect(uninstallMarketSkill('clawhub', 'demo', {
        owner: 'alice', uninstallToken: skill.installedInfo?.uninstallToken,
      })).rejects.toMatchObject({ statusCode: 409 })
    } finally {
      rename.mockRestore()
    }
    expect(await fs.readFile(path.join(saved, 'SKILL.md'), 'utf8')).toBe(SKILL_MD)
    expect(await fs.readFile(path.join(installedPath, 'manual'), 'utf8')).toBe('keep')
  })

  it('does not unlink a replacement receipt during delayed removal cleanup', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    await installMarketSkill('clawhub', 'demo')
    const receipts = path.join(tmpHome, '.claude', 'echoflow-code', 'market-installations')
    const name = (await fs.readdir(receipts)).find(entry => entry.endsWith('.json'))
    const file = path.join(receipts, name!)
    const remove = fs.rm
    const cleanup = spyOn(fs, 'rm').mockImplementationOnce(async (dir, options) => {
      await fs.rename(file, path.join(tmpHome, 'original-receipt'))
      await fs.writeFile(file, 'replacement')
      await remove(dir, options)
    })
    try {
      await uninstallMarketSkill('clawhub', 'demo')
    } finally {
      cleanup.mockRestore()
    }
    expect(await fs.readFile(file, 'utf8')).toBe('replacement')
  })

  it('does not remove a reused staging name after the original directory was published', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const move = fs.rename
    let reused = ''
    const rename = spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      await move(from, to)
      reused = String(from)
      await fs.mkdir(reused)
      await fs.writeFile(path.join(reused, 'user-file'), 'preserve')
    })
    try {
      const result = await installMarketSkill('clawhub', 'demo', 'alice')
      expect(result.skill.installedInfo?.uninstallToken).toBeDefined()
      expect(await fs.readFile(path.join(reused, 'user-file'), 'utf8')).toBe('preserve')
    } finally {
      rename.mockRestore()
    }
  })

  it('binds the legacy two-argument call to its original directory, even with identical bytes', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const { installedPath } = await installMarketSkill('clawhub', 'demo')
    const saved = path.join(tmpHome, 'saved')
    await fs.rename(installedPath, saved)
    await fs.cp(saved, installedPath, { recursive: true })
    await expect(uninstallMarketSkill('clawhub', 'demo')).rejects.toMatchObject({ statusCode: 409 })
    expect(await fs.readFile(path.join(installedPath, 'SKILL.md'), 'utf8')).toBe(SKILL_MD)
  })

  it('does not turn a missing confirmation into a legacy call', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const { installedPath } = await installMarketSkill('clawhub', 'demo')
    await expect(uninstallMarketSkill('clawhub', 'demo', undefined)).rejects.toMatchObject({ statusCode: 409 })
    expect(await fs.readFile(path.join(installedPath, 'SKILL.md'), 'utf8')).toBe(SKILL_MD)
  })

  it('returns a directory exchanged at the rename boundary without deleting either copy', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const { installedPath, skill } = await installMarketSkill('clawhub', 'demo', 'alice')
    const saved = path.join(tmpHome, 'saved')
    const originalRename = fs.rename
    const rename = spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      await originalRename(installedPath, saved)
      await fs.mkdir(installedPath)
      await fs.writeFile(path.join(installedPath, 'manual'), 'preserve')
      await originalRename(from, to)
    })
    try {
      await expect(uninstallMarketSkill('clawhub', 'demo', {
        owner: 'alice', uninstallToken: skill.installedInfo?.uninstallToken,
      })).rejects.toThrow()
    } finally {
      rename.mockRestore()
    }
    expect(await fs.readFile(path.join(installedPath, 'manual'), 'utf8')).toBe('preserve')
    expect(await fs.readFile(path.join(saved, 'SKILL.md'), 'utf8')).toBe(SKILL_MD)
  })

  it('retains the published receipt even if cross-device staging cleanup fails', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const rename = spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('cross-device'), { code: 'EXDEV' }))
    const remove = spyOn(fs, 'rm').mockRejectedValueOnce(new Error('cleanup unavailable'))
    try {
      const { skill } = await installMarketSkill('clawhub', 'demo', 'alice')
      expect(skill.installedInfo?.uninstallToken).toMatch(/^[a-f0-9]{64}$/)
    } finally {
      remove.mockRestore()
      rename.mockRestore()
    }
  })

  it('does not let the legacy in-process call remove an owner-pinned install', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const { installedPath } = await installMarketSkill('clawhub', 'demo', 'alice')
    await expect(uninstallMarketSkill('clawhub', 'demo')).rejects.toMatchObject({ statusCode: 409 })
    expect(await fs.readFile(path.join(installedPath, 'SKILL.md'), 'utf8')).toBe(SKILL_MD)
  })

  it('serializes writes to the same directory including aliases and uninstalls', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const first = installMarketSkill('clawhub', 'DEMO', 'alice')
    const conflicts = await Promise.allSettled([
      installMarketSkill('clawhub', 'demo', 'bob'),
      uninstallMarketSkill('clawhub', 'demo'),
    ])
    const installed = await first
    for (const result of conflicts) {
      expect(result).toMatchObject({ status: 'rejected', reason: { code: 'MARKET_INSTALL_IN_PROGRESS' } })
    }
    expect(await fs.readFile(path.join(installed.installedPath, 'SKILL.md'), 'utf8')).toBe(SKILL_MD)
  })

  it('rejects upstream content that aliases the reserved root marker', async () => {
    stubClawhub([
      { path: 'SKILL.md', content: SKILL_MD },
      { path: './.MARKET-META.JSON', content: 'invalid' },
    ])
    await expect(installMarketSkill('clawhub', 'demo')).rejects.toMatchObject({ statusCode: 422 })
    expect(await fs.stat(path.join(tmpHome, '.claude', 'skills', 'demo')).catch(() => null)).toBeNull()
  })

  it('rolls back its own receipt on failed publication while preserving the previous installation', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    const { installedPath, skill } = await installMarketSkill('clawhub', 'demo', 'alice')
    const saved = path.join(tmpHome, 'saved')
    const receipts = path.join(tmpHome, '.claude', 'echoflow-code', 'market-installations')
    const original = (await fs.readdir(receipts)).sort()
    const receipt = original.find(file => file.endsWith('.json'))
    expect(receipt).toBeDefined()
    expect(original).toContain(receipt + '.required')
    await fs.rename(installedPath, saved)
    const rename = spyOn(fs, 'rename').mockRejectedValueOnce(new Error('unavailable'))
    try {
      await expect(installMarketSkill('clawhub', 'demo', 'bob')).rejects.toMatchObject({ statusCode: 500 })
      expect(rename).toHaveBeenCalledTimes(1)
    } finally {
      rename.mockRestore()
    }
    expect((await fs.readdir(receipts)).sort()).toEqual(original)
    expect(await fs.readFile(path.join(saved, 'SKILL.md'), 'utf8')).toBe(SKILL_MD)
    await fs.rename(saved, installedPath)
    const result = await uninstallMarketSkill('clawhub', 'demo', {
      owner: 'alice', uninstallToken: skill.installedInfo?.uninstallToken,
    })
    expect(result.removedPath).toBe(installedPath)
    expect(await fs.readdir(receipts)).not.toContain(receipt + '.required')
  })

  it('publishes nothing when the private receipt store is unavailable', async () => {
    const internal = path.join(tmpHome, '.claude', 'echoflow-code')
    await fs.mkdir(internal, { recursive: true })
    const blocked = path.join(internal, 'market-installations')
    await fs.writeFile(blocked, 'preserve')
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    await expect(installMarketSkill('clawhub', 'demo', 'alice')).rejects.toMatchObject({ statusCode: 500 })
    expect(await fs.readFile(blocked, 'utf8')).toBe('preserve')
    expect(await fs.stat(path.join(tmpHome, '.claude', 'skills', 'demo')).catch(() => null)).toBeNull()
  })
})

describe('uninstallMarketSkill', () => {
  it.each(['original', 'owner'])('removes a market-installed skill (%s)', async mode => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    await installMarketSkill('clawhub', 'demo')
    resetMarketCacheForTests()
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])

    const result = mode === 'original'
      ? await uninstallMarketSkill('clawhub', 'demo')
      : await uninstallMarketSkill('clawhub', 'demo', 'alice')

    const exists = await fs.stat(path.join(tmpHome, '.claude', 'skills', 'demo')).catch(() => null)
    expect(exists).toBeNull()
    expect(result.skill?.installState).toBe('installable')
    expect(new URL(requestedUrls.at(-1)!).searchParams.get('owner')).toBe('alice')
  })

  it('serializes removal and installation per directory and releases the lock', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    await installMarketSkill('clawhub', 'demo', 'alice')
    const removal = uninstallMarketSkill('clawhub', 'demo', 'alice')
    const results = await Promise.allSettled([
      removal,
      uninstallMarketSkill('clawhub', 'demo', 'alice'),
      installMarketSkill('clawhub', 'Demo', 'bob'),
    ])
    expect(results[0].status).toBe('fulfilled')
    for (const result of results.slice(1)) {
      expect(result).toMatchObject({ status: 'rejected', reason: { code: 'MARKET_INSTALL_IN_PROGRESS' } })
    }
    expect((await installMarketSkill('clawhub', 'demo', 'bob')).skill.author.handle).toBe('bob')
  })

  it('keeps the directory if its owner marker is a link', async () => {
    const target = path.join(tmpHome, '.claude', 'skills', 'demo')
    const external = path.join(tmpHome, 'borrowed.json')
    await fs.mkdir(target, { recursive: true })
    await fs.writeFile(external, JSON.stringify({
      id: 'clawhub:demo', source: 'clawhub', slug: 'demo', owner: 'alice', installedAt: 'x', fileCount: 1,
    }))
    await fs.symlink(external, path.join(target, '.market-meta.json'))
    stubClawhub([])
    await expect(uninstallMarketSkill('clawhub', 'demo', 'alice')).rejects.toMatchObject({ code: 'MARKET_NOT_MANAGED' })
    expect((await fs.lstat(target)).isDirectory()).toBe(true)
  })

  it('refuses to delete a directory the market did not create', async () => {
    const manual = path.join(tmpHome, '.claude', 'skills', 'handmade')
    await fs.mkdir(manual, { recursive: true })
    await fs.writeFile(path.join(manual, 'SKILL.md'), '# mine')

    try {
      await uninstallMarketSkill('clawhub', 'handmade')
      expect.unreachable('should have thrown')
    } catch (error) {
      expect((error as ApiError).code).toBe('MARKET_NOT_MANAGED')
    }
    expect(await fs.stat(manual).catch(() => null)).not.toBeNull()
  })

  it('refuses malformed or mismatched market markers and preserves the directory', async () => {
    const target = path.join(tmpHome, '.claude', 'skills', 'demo')
    const markers = [
      {},
      {
        id: 'clawhub:other',
        source: 'clawhub',
        slug: 'other',
        installedAt: new Date().toISOString(),
        fileCount: 1,
      },
      {
        id: 'skillhub:demo',
        source: 'skillhub',
        slug: 'demo',
        installedAt: new Date().toISOString(),
        fileCount: 1,
      },
      {
        id: 'clawhub:demo',
        source: 'clawhub',
        slug: 'demo',
        installedAt: new Date().toISOString(),
        fileCount: -1,
      },
    ]

    for (const marker of markers) {
      await fs.mkdir(target, { recursive: true })
      await fs.writeFile(path.join(target, 'SKILL.md'), SKILL_MD)
      await fs.writeFile(path.join(target, '.market-meta.json'), JSON.stringify(marker))

      const error = await uninstallMarketSkill('clawhub', 'demo', 'alice').catch((caught) => caught)

      expect(error).toBeInstanceOf(ApiError)
      expect((error as ApiError).code).toBe('MARKET_NOT_MANAGED')
      expect(await fs.stat(target).catch(() => null)).not.toBeNull()
      await fs.rm(target, { recursive: true, force: true })
    }
  })

  it('refuses to follow a skill-directory symlink during uninstall', async () => {
    const victim = path.join(tmpHome, 'victim')
    const target = path.join(tmpHome, '.claude', 'skills', 'demo')
    await fs.mkdir(victim, { recursive: true })
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(path.join(victim, 'SKILL.md'), SKILL_MD)
    await fs.symlink(victim, target)

    const error = await uninstallMarketSkill('clawhub', 'demo').catch((caught) => caught)

    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).code).toBe('MARKET_NOT_MANAGED')
    expect(await fs.stat(victim).catch(() => null)).not.toBeNull()
  })

  it('404s for a skill that is not installed', async () => {
    try {
      await uninstallMarketSkill('clawhub', 'ghost')
      expect.unreachable('should have thrown')
    } catch (error) {
      expect((error as ApiError).statusCode).toBe(404)
    }
  })
})
