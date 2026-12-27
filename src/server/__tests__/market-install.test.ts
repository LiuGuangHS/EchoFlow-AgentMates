import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { resetMarketCacheForTests } from '../services/market/cache.js'
import {
  installMarketSkill,
  resetInstallLocksForTests,
  uninstallMarketSkill,
} from '../services/market/installService.js'
import { ApiError } from '../middleware/errorHandler.js'
import { MARKET_LIMITS } from '../services/market/types.js'
import { createRemoteHostApi } from '../api/remoteHost.js'
import { REMOTE_HOST_HEADER, REMOTE_HOST_PROTOCOL, REMOTE_PROTOCOL_HEADER } from '../services/remoteHostProtocol.js'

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
  it('revoking extensions during a market download prevents publication even after a new grant', async () => {
    const originalToken = process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN
    process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = 'fixture-local'
    const device = new AbortController()
    const handler = createRemoteHostApi({
      identity: () => 'fixture',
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
    const item = { kind: 'skill', name: 'demo', data: {
      id: 'clawhub:demo', source: 'clawhub', slug: 'demo', installedAt: '2026-01-01', fileCount: 2,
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
    } finally {
      device.abort()
      if (originalToken === undefined) delete process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN
      else process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = originalToken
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
    // `.market-meta.json` keeps its shape: no owner field.
    const meta = JSON.parse(await fs.readFile(path.join(tmpHome, '.claude', 'skills', catalogSlug, '.market-meta.json'), 'utf-8'))
    expect(Object.keys(meta).sort()).toEqual(['fileCount', 'id', 'installedAt', 'slug', 'source', 'version'])
  })

  it('without an owner a catalog slug installs the catalog owner\'s copy', async () => {
    const catalogSlug = 'g' + 'it'
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])

    await installMarketSkill('clawhub', catalogSlug)

    expect(requestedUrls.length).toBeGreaterThan(0)
    expect(requestedUrls.every((url) => new URL(url).searchParams.get('owner') === 'ivangdavila')).toBe(true)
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

describe('uninstallMarketSkill', () => {
  it('removes a market-installed skill', async () => {
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])
    await installMarketSkill('clawhub', 'demo')
    resetMarketCacheForTests()
    stubClawhub([{ path: 'SKILL.md', content: SKILL_MD }])

    const result = await uninstallMarketSkill('clawhub', 'demo')

    const exists = await fs.stat(path.join(tmpHome, '.claude', 'skills', 'demo')).catch(() => null)
    expect(exists).toBeNull()
    expect(result.skill?.installState).toBe('installable')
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

      const error = await uninstallMarketSkill('clawhub', 'demo').catch((caught) => caught)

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
