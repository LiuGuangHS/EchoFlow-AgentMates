import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { handleMarketApi } from '../api/market.js'
import { handleSkillsApi } from '../api/skills.js'
import { resetMarketCacheForTests } from '../services/market/cache.js'
import { resetInstallLocksForTests, uninstallMarketSkill } from '../services/market/installService.js'

const FIXTURES = path.join(import.meta.dir, 'fixtures', 'market')

let tmpHome: string
let originalClaudeConfigDir: string | undefined
const originalFetch = globalThis.fetch

async function fixture(name: string): Promise<string> {
  return fs.readFile(path.join(FIXTURES, name), 'utf-8')
}

function request(pathname: string, init?: RequestInit): { req: Request; url: URL; segments: string[] } {
  const url = new URL(`http://localhost:3456${pathname}`)
  const req = new Request(url, init)
  const segments = url.pathname.split('/').filter(Boolean)
  return { req, url, segments }
}

async function call(pathname: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const { req, url, segments } = request(pathname, init)
  const handler = segments[1] === 'skills' ? handleSkillsApi : handleMarketApi
  const res = await handler(req, url, segments)
  return { status: res.status, body: await res.json() }
}

beforeEach(async () => {
  resetMarketCacheForTests()
  resetInstallLocksForTests()
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'market-api-test-'))
  originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, '.claude')
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir
  delete process.env.HAHA_MARKET_DISABLE_PROVIDERS
  await fs.rm(tmpHome, { recursive: true, force: true })
})

function stubUpstreams(handler: (url: string) => { status?: number; body: string } | undefined) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const result = handler(url)
    if (!result) return new Response('Not found', { status: 404 })
    return new Response(result.body, { status: result.status ?? 200 })
  }) as typeof fetch
}

describe('local market installation identity', () => {
  const slug = 'same-skill'
  const id = 'clawhub:' + slug
  const detail = (owner: string) => call('/api/market/skills/clawhub/' + slug + '?owner=' + owner)
  const local = () => call('/api/skills/detail?source=user&name=' + slug)
  const post = (action: 'install' | 'uninstall', fields: Record<string, unknown>) =>
    call('/api/market/' + action, { method: 'POST', body: JSON.stringify({ id, ...fields }) })
  async function installAlice() {
    const selected = await detail('alice')
    expect(selected.status).toBe(200)
    expect(selected.body.skill.securityStatus).toBe('unknown')
    const installed = await post('install', { owner: 'alice', reviewId: selected.body.skill.reviewId, acknowledged: true })
    expect(installed.status).toBe(200)
    return installed
  }
  const target = () => path.join(tmpHome, '.claude', 'skills', slug)
  const receipts = () => path.join(tmpHome, '.claude', 'echoflow-code', 'market-installations')
  async function receiptFile() {
    const files = (await fs.readdir(receipts())).filter(file => file.endsWith('.json'))
    expect(files).toHaveLength(1)
    return path.join(receipts(), files[0]!)
  }
  const content = (owner: string) => '---\nname: Shared\n---\nFrom ' + owner

  beforeEach(() => {
    stubUpstreams(raw => {
      const url = new URL(raw)
      const owner = url.searchParams.get('owner') || 'bob'
      if (url.pathname.endsWith('/search')) {
        return { body: JSON.stringify({ results: ['alice', 'bob'].map(ownerHandle => ({ slug, ownerHandle })) }) }
      }
      if (url.pathname.includes('/versions/')) {
        return { body: JSON.stringify({ version: { version: '1', files: [
          { path: 'SKILL.md', size: 30 }, { path: 'scripts/run', size: 4 }, { path: '.data', size: 4 },
        ] } }) }
      }
      if (url.pathname.endsWith('/file')) {
        return { body: url.searchParams.get('path') === 'SKILL.md' ? content(owner) : 'data' }
      }
      return { body: JSON.stringify({
        skill: { slug, displayName: 'Shared', description: content(owner) },
        owner: { handle: owner }, latestVersion: { version: '1' },
      }) }
    })
  })

  it('keeps the marker intact and distinguishes publishers after reloading the list and detail', async () => {
    const install = await installAlice()
    expect(install.status).toBe(200)
    expect((await fs.readdir(target())).sort()).toEqual(['.data', '.market-meta.json', 'SKILL.md', 'scripts'])
    const marker = JSON.parse(await fs.readFile(path.join(target(), '.market-meta.json'), 'utf8'))
    expect(Object.keys(marker).sort()).toEqual(['fileCount', 'id', 'installedAt', 'owner', 'slug', 'source', 'version'])
    expect(marker.owner).toBe('alice')
    expect(install.body.skill.installedInfo.owner).toBe(marker.owner)
    resetMarketCacheForTests()
    const page = await call('/api/market/skills?scope=market&source=clawhub&q=shared')
    expect(page.body.items.map((item: { installState: string }) => item.installState))
      .toEqual(['installed', 'not-installable'])
    expect(page.body.items[1].notInstallableReason).toBe('name-conflict')
    expect(page.body.items[0].installedInfo.uninstallToken).toBeUndefined()
    const other = (await detail('bob')).body.skill
    expect(other.installState).toBe('not-installable')
    expect(other.installedInfo).toBeUndefined()
    const alice = (await detail('alice')).body.skill
    expect(alice.installedInfo.uninstallToken).toMatch(/^[a-f0-9]{64}$/)
    expect(alice.installedInfo.uninstallToken).toBe(install.body.skill.installedInfo.uninstallToken)
    const removed = await post('uninstall', { owner: 'alice', uninstallToken: alice.installedInfo.uninstallToken })
    expect(removed.status).toBe(200)
    expect(removed.body.skill.author.handle).toBe('alice')
    expect(removed.body.skill.installState).toBe('installable')
    expect(await fs.stat(target()).catch(() => null)).toBeNull()
  })

  it('rejects ID-only, missing proof and another author even with the right token', async () => {
    const install = await installAlice()
    const { uninstallToken } = install.body.skill.installedInfo
    for (const fields of [
      {}, { owner: 'alice' }, { owner: 'bob', uninstallToken }, { uninstallToken },
      { owner: 'alice', uninstallToken: '0'.repeat(64) }, { local: true, uninstallToken },
    ]) {
      expect((await post('uninstall', fields)).status).toBe(409)
      expect(await fs.readFile(path.join(target(), 'SKILL.md'), 'utf8')).toBe(content('alice'))
    }
  })

  it('installed skill version keeps a market upgrade separate from the installed release and same-name project', async () => {
    await installAlice()
    const project = path.join(tmpHome, 'project')
    const other = path.join(project, '.claude', 'skills', slug)
    await fs.mkdir(other, { recursive: true })
    await fs.writeFile(path.join(other, 'SKILL.md'), [
      '---', 'description: |', '  Project', '  ---', 'version: "0.7"', 'user-invocable: false', '---', 'Project copy',
    ].join('\r\n'))
    await fs.copyFile(path.join(target(), '.market-meta.json'), path.join(other, '.market-meta.json'))
    resetMarketCacheForTests()
    stubUpstreams(raw => {
      const url = new URL(raw)
      if (url.pathname.includes('/versions/')) {
        return { body: JSON.stringify({ version: { version: '2', files: [{ path: 'SKILL.md', size: 30 }] } }) }
      }
      const owner = url.searchParams.get('owner') || 'alice'
      if (url.pathname.endsWith('/file')) return { body: content(owner + ' v2') }
      return { body: JSON.stringify({ skill: { slug }, owner: { handle: owner }, latestVersion: { version: '2' } }) }
    })
    const current = (await detail('alice')).body.skill
    expect(current).toMatchObject({ version: '2', installState: 'installed', installedInfo: { version: '1', owner: 'alice' } })
    expect((await detail('bob')).body.skill.installedInfo).toBeUndefined()
    const inspected = (await local()).body.detail
    expect(inspected.marketMeta).toMatchObject({ owner: 'alice', version: '1' })
    expect(inspected.meta.version).toBeUndefined()

    const open = spyOn(fs, 'open')
    const read = spyOn(fs, 'readFile')
    try {
      const listed = await call('/api/skills?cwd=' + encodeURIComponent(project))
      expect(listed.status).toBe(200)
      const rows = listed.body.skills.filter((row: { name: string }) => row.name === slug)
      const user = rows.find((row: { source: string }) => row.source === 'user')
      const projectCopy = rows.find((row: { source: string }) => row.source === 'project')
      expect(projectCopy).toMatchObject({ version: '0.7', userInvocable: false })
      expect(projectCopy.description).not.toContain('Project copy')
      expect(projectCopy).not.toHaveProperty('installedVersion')
      expect(open.mock.calls.map(([file]) => file)).not.toContain(path.join(target(), 'scripts', 'run'))
      expect(user).not.toHaveProperty('localUninstall')
      expect(user).not.toHaveProperty('marketUninstallToken')
      expect(user).not.toHaveProperty('version')
      expect(user).toMatchObject({ installedVersion: '1' })
      expect(inspected.meta.installedVersion).toBe('1')
      expect(user.description).not.toContain('From alice')
      const wholeFiles = read.mock.calls.map(([file]) => file)
      expect(wholeFiles).not.toContain(path.join(target(), 'SKILL.md'))
      expect(wholeFiles).not.toContain(path.join(other, 'SKILL.md'))
      expect(wholeFiles).not.toContain(path.join(target(), 'scripts', 'run'))
    } finally {
      read.mockRestore()
      open.mockRestore()
    }
  })

  it.each([
    { source: 'skillhub', version: undefined, expected: null },
    { source: 'skillhub', version: '1.3', expected: '1.3' },
    { source: 'clawhub', version: '1.3', expected: null },
  ])('installed skill version separates legacy $source $version without a recorded author from a file declaration', async ({
    source, version, expected,
  }) => {
    const marker = { id: source + ':' + slug, slug, source, installedAt: 'legacy', fileCount: 1,
      ...(version ? { version } : {}) }
    await fs.mkdir(target(), { recursive: true })
    await fs.writeFile(path.join(target(), 'SKILL.md'), '---\nversion: "0.7"\n---\nLegacy copy')
    await fs.writeFile(path.join(target(), '.market-meta.json'), JSON.stringify(marker))
    const inspected = (await local()).body.detail
    expect(inspected.marketMeta).toEqual(marker)
    const listed = await call('/api/skills?cwd=' + encodeURIComponent(tmpHome))
    expect(listed.body.skills).toContainEqual(expect.objectContaining({
      name: slug, source: 'user', version: '0.7', installedVersion: expected,
    }))
    expect(inspected.meta.installedVersion).toBe(expected)
  })

  it('installed skill version stops reporting a release when its required receipt is lost', async () => {
    await installAlice()
    const list = async () => {
      const result = await call('/api/skills?cwd=' + encodeURIComponent(tmpHome))
      return result.body.skills.find((row: { source: string; name: string }) => row.source === 'user' && row.name === slug)
    }
    expect(await list()).toMatchObject({ installedVersion: '1' })
    await fs.rename(await receiptFile(), path.join(tmpHome, 'saved-receipt'))
    const row = await list()
    expect(row).toMatchObject({ name: slug })
    expect(row.installedVersion ?? null).toBeNull()
    const inspected = (await local()).body.detail
    expect(inspected.meta.installedVersion).toBeNull()
    expect(inspected.localUninstall.dirName).toBe(slug)
  })

  it('installed skill version does not identify a shared entry file as a verified local copy', async () => {
    await installAlice()
    await fs.link(path.join(target(), 'SKILL.md'), path.join(tmpHome, 'shared-entry'))
    const listed = await call('/api/skills?cwd=' + encodeURIComponent(tmpHome))
    expect(listed.body.skills).toContainEqual(expect.objectContaining({
      name: slug, source: 'user', installedVersion: null,
    }))
    const inspected = (await local()).body.detail
    expect(inspected.meta.installedVersion).toBeNull()
    expect(inspected.marketMeta).toBeUndefined()
    expect(inspected.localUninstall).toBeUndefined()
    expect(inspected.marketUninstallToken).toBeUndefined()
  })

  it('does not attach a same-name reinstall to an earlier uninstall refresh', async () => {
    const installed = await installAlice()
    const { uninstallToken } = installed.body.skill.installedInfo
    resetMarketCacheForTests()
    const fixture = globalThis.fetch
    let nextToken: string | undefined
    globalThis.fetch = Object.assign(async () => {
      globalThis.fetch = fixture
      const next = await installAlice()
      nextToken = next.body.skill.installedInfo.uninstallToken
      return Response.json({ skill: { slug }, owner: { handle: 'alice' }, latestVersion: { version: 'old' } })
    }, { preconnect() { throw new Error('Unexpected preconnect during offline market test') } })
    const removed = await post('uninstall', { owner: 'alice', uninstallToken })
    expect(removed.status).toBe(200)
    expect(removed.body.skill).toBeNull()
    expect(nextToken).toMatch(/^[a-f0-9]{64}$/)
    expect(nextToken).not.toBe(uninstallToken)
    expect((await post('uninstall', { owner: 'alice', uninstallToken })).status).toBe(409)
    const latest = (await detail('alice')).body.skill
    expect(latest.version).toBe('1')
    expect(latest.installedInfo.uninstallToken).toBe(nextToken)
  })

  it('pins both confirmations to the installation even after an identical directory replacement', async () => {
    await installAlice()
    const { uninstallToken } = (await detail('alice')).body.skill.installedInfo
    const { marketUninstallToken } = (await local()).body.detail
    const saved = path.join(tmpHome, 'original')
    await fs.rename(target(), saved)
    await fs.cp(saved, target(), { recursive: true })
    expect((await post('uninstall', { owner: 'alice', uninstallToken })).status).toBe(409)
    expect((await post('uninstall', { local: true, uninstallToken: marketUninstallToken })).status).toBe(409)
    expect(await fs.readFile(path.join(target(), 'SKILL.md'), 'utf8')).toBe(content('alice'))
  })

  it.each(['directory', 'marker', 'cross-device'] as const)(
    'market transaction binds the install response to the published instance before an identical %s replacement',
    async scenario => {
      const original = path.join(tmpHome, 'published')
      const replaced = scenario === 'marker' ? path.join(target(), '.market-meta.json') : target()
      const move = fs.rename
      let attempts = 0
      const rename = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (to !== target()) return move(from, to)
        attempts++
        if (scenario === 'cross-device' && attempts === 1) {
          throw Object.assign(new Error('Different volumes'), { code: 'EXDEV' })
        }
        await move(from, to)
        // Keep the published object alive so the identical copy has a distinct identity.
        await move(replaced, original)
        await fs.cp(original, replaced, { recursive: true })
      })
      let installed
      try {
        installed = await installAlice()
      } finally {
        rename.mockRestore()
      }
      expect(attempts).toBe(scenario === 'cross-device' ? 2 : 1)
      const info = installed.body.skill.installedInfo
      expect(info).toMatchObject({ owner: 'alice', version: '1', dirName: slug })
      expect(info.uninstallToken).toMatch(/^[a-f0-9]{64}$/)
      const proof = { owner: 'alice', uninstallToken: info.uninstallToken }
      expect((await post('uninstall', proof)).status).toBe(409)
      expect(await fs.readFile(path.join(target(), '.data'), 'utf8')).toBe('data')
      const reopened = (await detail('alice')).body.skill.installedInfo
      expect(reopened.uninstallToken).toMatch(/^[a-f0-9]{64}$/)
      expect(reopened.uninstallToken).not.toBe(info.uninstallToken)
      await fs.rename(replaced, path.join(tmpHome, 'copy'))
      await fs.rename(original, replaced)
      expect((await post('uninstall', proof)).status).toBe(200)
    },
  )

  it.each([
    ['market', 'before'], ['instance', 'before'],
    ['market', 'displaced'], ['instance', 'displaced'], ['legacy-local', 'displaced'],
  ] as const)('market transaction cancels %s removal at %s without committing it', async (route, when) => {
    const installed = await installAlice()
    const { uninstallToken } = installed.body.skill.installedInfo
    const inspected = (await local()).body.detail
    const confirmation = route === 'instance' ? inspected.localUninstall
      : route === 'legacy-local' ? { id, local: true, uninstallToken: inspected.marketUninstallToken }
        : { id, owner: 'alice', uninstallToken }
    const endpoint = route === 'instance' ? '/api/market/uninstall-local' : '/api/market/uninstall'
    const receipt = await receiptFile()
    const proof = await fs.readFile(receipt, 'utf8')
    const controller = new AbortController()
    const { req, url, segments } = request(endpoint, {
      method: 'POST', body: JSON.stringify(confirmation), signal: controller.signal,
    })
    const move = fs.rename
    let displaced = false
    const rename = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      await move(from, to)
      if (from === target()) {
        displaced = true
        if (when === 'displaced') controller.abort()
      }
    })
    try {
      if (when === 'before') controller.abort()
      const result = await handleMarketApi(req, url, segments)
      expect(displaced).toBe(when === 'displaced')
      expect(result.status).toBe(499)
    } finally {
      rename.mockRestore()
    }
    // Check the live directory before any detail GET can run startup recovery.
    expect(await fs.readFile(path.join(target(), 'SKILL.md'), 'utf8')).toBe(content('alice'))
    expect(await fs.readFile(path.join(target(), '.data'), 'utf8')).toBe('data')
    expect(await fs.readFile(receipt, 'utf8')).toBe(proof)
    expect(await fs.readFile(receipt + '.required', 'utf8')).toBe('')
    expect((await detail('alice')).body.skill.installedInfo.uninstallToken).toBe(uninstallToken)
    const fresh = (await local()).body.detail.localUninstall
    expect((await call('/api/market/uninstall-local', { method: 'POST', body: JSON.stringify(fresh) })).status).toBe(200)
  })

  it('market transaction keeps a committed removal successful and skips refresh on late cancellation', async () => {
    const installed = await installAlice()
    const receipt = await receiptFile()
    resetMarketCacheForTests()
    const reads: string[] = []
    stubUpstreams(url => { reads.push(url); return undefined })
    const controller = new AbortController()
    const move = fs.rename
    const rename = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      await move(from, to)
      if (String(to).endsWith('.removed')) controller.abort()
    })
    try {
      const result = await call('/api/market/uninstall', {
        method: 'POST', signal: controller.signal,
        body: JSON.stringify({ id, owner: 'alice', uninstallToken: installed.body.skill.installedInfo.uninstallToken }),
      })
      expect(controller.signal.aborted).toBe(true)
      expect(result).toMatchObject({ status: 200, body: { ok: true, removedPath: target(), skill: null } })
    } finally {
      rename.mockRestore()
    }
    expect(reads).toEqual([])
    for (const file of [target(), receipt, receipt + '.required']) {
      await expect(fs.lstat(file)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it.each(['SKILL.md', 'scripts/run', '.data', '.extra'])('protects a changed %s on both paths', async file => {
    const install = await installAlice()
    const { uninstallToken } = install.body.skill.installedInfo
    const { marketUninstallToken, localUninstall } = (await local()).body.detail
    await fs.writeFile(path.join(target(), file), 'edit')
    expect((await post('uninstall', { owner: 'alice', uninstallToken })).status).toBe(409)
    expect((await post('uninstall', { local: true, uninstallToken: marketUninstallToken })).status).toBe(409)
    const legacy = await call('/api/market/uninstall-local', { method: 'POST', body: JSON.stringify(localUninstall) })
    expect(legacy.status).toBe(409)
    expect(await fs.readFile(path.join(target(), file), 'utf8')).toBe('edit')
    expect((await detail('alice')).body.skill.installState).toBe('not-installable')
  })

  it('reports a name conflict on a direct install of a different publisher', async () => {
    await installAlice()
    const other = await post('install', { owner: 'bob' })
    expect(other.status).toBe(422)
    expect(other.body.message).toContain('name-conflict')
    const duplicate = await post('install', { owner: 'alice' })
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.error).toBe('MARKET_ALREADY_INSTALLED')
    expect(await fs.readFile(path.join(target(), 'SKILL.md'), 'utf8')).toBe(content('alice'))
  })

  it('invalidates stale confirmations after receipt loss and requires a fresh local review', async () => {
    const installed = await installAlice()
    const { uninstallToken } = installed.body.skill.installedInfo
    const { marketUninstallToken, localUninstall } = (await local()).body.detail
    const receipt = await receiptFile()
    await fs.rename(receipt, path.join(tmpHome, 'saved-receipt'))
    resetMarketCacheForTests()
    expect((await detail('alice')).body.skill.installedInfo).toBeUndefined()
    expect((await post('install', { owner: 'alice' })).status).toBe(422)
    expect((await post('uninstall', { owner: 'alice', uninstallToken })).status).toBe(409)
    expect((await post('uninstall', { local: true, uninstallToken: marketUninstallToken })).status).toBe(409)
    const stale = await call('/api/market/uninstall-local', { method: 'POST', body: JSON.stringify(localUninstall) })
    expect(stale.status).toBe(409)
    expect(await fs.readFile(path.join(target(), 'SKILL.md'), 'utf8')).toBe(content('alice'))
    const reopened = (await local()).body.detail
    expect(reopened.localUninstall.instanceId).not.toBe(localUninstall.instanceId)
    expect(reopened.marketUninstallToken).not.toEqual(marketUninstallToken)
    expect((await post('uninstall', { local: true, uninstallToken: reopened.marketUninstallToken })).status).toBe(200)
    await expect(fs.lstat(receipt + '.required')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps a conflicting author out of the installed page', async () => {
    await installAlice()
    const page = await call('/api/market/skills?scope=market&source=clawhub&q=shared&installed=installed')
    expect(page.body.items.map((item: { author: { handle: string } }) => item.author.handle)).toEqual(['alice'])
  })

  it('refuses an ownerless ClawHub download if no publisher can be resolved', async () => {
    stubUpstreams(raw => new URL(raw).pathname.includes('/versions/')
      ? { body: JSON.stringify({ version: { files: [{ path: 'SKILL.md', size: 10 }] } }) }
      : { body: JSON.stringify({ skill: { slug }, latestVersion: { version: '1' } }) })
    expect((await post('install', {})).status).toBe(502)
    expect(await fs.stat(target()).catch(() => null)).toBeNull()
  })

  it('blocks a changed release when cached ClawHub files have no upstream hashes', async () => {
    const selected = (await detail('alice')).body.skill
    expect(selected.version).toBe('1')
    stubUpstreams(raw => {
      const url = new URL(raw)
      if (url.pathname.includes('/versions/')) {
        return { body: JSON.stringify({ version: { files: [{ path: 'SKILL.md', size: 30 }] } }) }
      }
      if (url.pathname.endsWith('/file')) return { body: content('alice v2') }
      return { body: JSON.stringify({ skill: { slug }, owner: { handle: 'alice' }, latestVersion: { version: '2' } }) }
    })
    expect((await post('install', { owner: 'alice' })).status).toBe(409)
    expect((await post('install', {
      owner: 'alice', reviewId: selected.reviewId, acknowledged: true,
    })).status).toBe(409)
    expect(await fs.stat(target()).catch(() => null)).toBeNull()
  })

  it('refuses a release changed during a download without file hashes', async () => {
    let downloaded = false
    stubUpstreams(raw => {
      const url = new URL(raw)
      if (url.pathname.includes('/versions/')) {
        return { body: JSON.stringify({ version: { files: [{ path: 'SKILL.md', size: 30 }] } }) }
      }
      if (url.pathname.endsWith('/file')) {
        downloaded = true
        return { body: content('alice') }
      }
      return { body: JSON.stringify({
        skill: { slug }, owner: { handle: 'alice' }, latestVersion: { version: downloaded ? '2' : '1' },
      }) }
    })
    const selected = await detail('alice')
    const result = await post('install', { owner: 'alice', reviewId: selected.body.skill.reviewId, acknowledged: true })
    expect(downloaded).toBe(true)
    expect(result.status).toBe(409)
    expect(await fs.stat(target()).catch(() => null)).toBeNull()
  })

  it('pins a requested publisher even when the detail payload omits the handle', async () => {
    const requests: URL[] = []
    stubUpstreams(raw => {
      const url = new URL(raw)
      requests.push(url)
      if (url.pathname.includes('/versions/')) {
        return { body: JSON.stringify({ version: { files: [{ path: 'SKILL.md', size: 30 }] } }) }
      }
      if (url.pathname.endsWith('/file')) return { body: content('alice') }
      return { body: JSON.stringify({ skill: { slug }, latestVersion: { version: '1' } }) }
    })
    expect((await post('install', { owner: 'alice' })).status).toBe(502)
    const stale = await post('install', { owner: 'alice', reviewId: '0'.repeat(64), acknowledged: true })
    expect(stale.status).toBe(409)
    expect(stale.body.error).toBe('MARKET_REVIEW_REQUIRED')
    expect(requests.some(url => url.pathname.endsWith('/file'))).toBe(false)
    const result = await installAlice()
    expect(result.body.skill.author.handle).toBe('alice')
    expect(requests.every(url => url.searchParams.get('owner') === 'alice')).toBe(true)
    expect((await detail('bob')).body.skill.installedInfo).toBeUndefined()
    expect((await detail('alice')).body.skill.installedInfo.uninstallToken).toBeDefined()
  })

  it('keeps SkillHub on its unique id and denies a token used under a different source', async () => {
    const skillhubId = 'skillhub:' + slug
    const requests: URL[] = []
    stubUpstreams(raw => {
      const url = new URL(raw)
      requests.push(url)
      if (url.pathname.endsWith('/files')) {
        return { body: JSON.stringify({ files: [{ path: 'SKILL.md', size: 30 }] }) }
      }
      if (url.pathname.endsWith('/file')) return { body: content('hub') }
      return { body: JSON.stringify({ skill: { slug }, owner: { handle: 'hub' }, latestVersion: { version: '7' } }) }
    })
    const selected = await call('/api/market/skills/skillhub/' + slug)
    expect(selected.status).toBe(200)
    const install = await post('install', {
      id: skillhubId, owner: 'ignored', reviewId: selected.body.skill.reviewId, acknowledged: true,
    })
    expect(install.status).toBe(200)
    const { uninstallToken } = install.body.skill.installedInfo
    expect((await post('uninstall', { owner: 'hub', uninstallToken })).status).toBe(409)
    expect((await post('uninstall', { id: skillhubId })).status).toBe(409)
    expect((await post('uninstall', { id: skillhubId, uninstallToken })).status).toBe(200)
    expect(requests.every(url => !url.searchParams.has('owner'))).toBe(true)
  })

  it('cannot use an HTTP installation as a legacy two-argument service grant', async () => {
    const selected = await call('/api/market/skills/clawhub/' + slug)
    expect(selected.status).toBe(200)
    const result = await post('install', { reviewId: selected.body.skill.reviewId, acknowledged: true })
    expect(result.status).toBe(200)
    await expect(uninstallMarketSkill('clawhub', slug)).rejects.toMatchObject({ statusCode: 409 })
    await expect(uninstallMarketSkill('clawhub', slug, 'bob')).rejects.toMatchObject({ statusCode: 409 })
    expect(await fs.readFile(path.join(target(), 'SKILL.md'), 'utf8')).toBe(content('bob'))
  })

  it('keeps modified hidden files protected after reopening local details', async () => {
    await installAlice()
    await fs.writeFile(path.join(target(), '.personal'), 'preserve')
    const selected = (await local()).body.detail
    expect(selected.marketUninstallToken).toBeUndefined()
    expect(await fs.readFile(path.join(target(), '.personal'), 'utf8')).toBe('preserve')
  })

  it('never combines a stale local preview with a new directory confirmation', async () => {
    await installAlice()
    const saved = path.join(tmpHome, 'before-read')
    const preview: { readFile(file: string, encoding: BufferEncoding): Promise<string> } = fs
    const read = preview.readFile
    let replaced = false
    const replace = spyOn(preview, 'readFile').mockImplementation(async (file, encoding) => {
      const data = await read(file, encoding)
      if (!replaced && file === path.join(target(), 'SKILL.md')) {
        await fs.rename(target(), saved)
        await fs.cp(saved, target(), { recursive: true })
        replaced = true
      }
      return data
    })
    try {
      expect((await local()).status).toBe(409)
      expect(replaced).toBe(true)
    } finally {
      replace.mockRestore()
    }
    expect((await local()).body.detail.marketUninstallToken).toBeDefined()
  })

  it('reads an older pinned receipt without granting a legacy service removal', async () => {
    await installAlice()
    const receipt = await receiptFile()
    const original = JSON.parse(await fs.readFile(receipt, 'utf8'))
    const older = JSON.stringify({ ...original, pinned: true })
    await fs.writeFile(receipt, older)
    const { uninstallToken } = (await detail('alice')).body.skill.installedInfo
    expect(uninstallToken).toMatch(/^[a-f0-9]{64}$/)
    await expect(uninstallMarketSkill('clawhub', slug, 'alice')).rejects.toMatchObject({ statusCode: 409 })
    expect(await fs.readFile(receipt, 'utf8')).toBe(older)
    expect((await post('uninstall', { owner: 'alice', uninstallToken })).status).toBe(200)
  })

  it('recognizes the original publisher when only the v1 receipt recorded it', async () => {
    await installAlice()
    const file = await receiptFile()
    const receipt = JSON.parse(await fs.readFile(file, 'utf8'))
    const marker = path.join(target(), '.market-meta.json')
    const meta = JSON.parse(await fs.readFile(marker, 'utf8'))
    delete meta.owner
    const original = JSON.stringify(meta, null, 2) + '\n'
    const digest = createHash('sha256').update(original).digest('hex')
    const older = JSON.stringify({ ...receipt, pinned: true, marker: digest })
    await fs.writeFile(marker, original)
    const legacyFile = path.join(receipts(), digest + '.json')
    await fs.writeFile(legacyFile, older)
    resetMarketCacheForTests()
    const page = await call('/api/market/skills?scope=market&source=clawhub&q=shared&installed=installed')
    expect(page.body.items.map((item: { author: { handle: string } }) => item.author.handle)).toEqual(['alice'])
    expect((await detail('bob')).body.skill.installedInfo).toBeUndefined()
    const { owner, uninstallToken } = (await detail('alice')).body.skill.installedInfo
    expect(owner).toBe('alice')
    expect(uninstallToken).toMatch(/^[a-f0-9]{64}$/)
    expect((await post('uninstall', { owner: 'bob', uninstallToken })).status).toBe(409)
    await expect(uninstallMarketSkill('clawhub', slug, 'alice')).rejects.toMatchObject({ statusCode: 409 })
    expect(await fs.readFile(marker, 'utf8')).toBe(original)
    expect(await fs.readFile(legacyFile, 'utf8')).toBe(older)
    expect((await post('uninstall', { owner, uninstallToken })).status).toBe(200)
  })

  it('preserves unreadable and future receipts and rejects both confirmations', async () => {
    const install = await installAlice()
    const { uninstallToken } = install.body.skill.installedInfo
    const { marketUninstallToken } = (await local()).body.detail
    const receipt = await receiptFile()
    const original = JSON.parse(await fs.readFile(receipt, 'utf8'))
    expect(original).toMatchObject({ schemaVersion: 1, id, owner: 'alice', version: '1' })
    for (const raw of ['{', JSON.stringify({ ...original, schemaVersion: 2, extra: 'keep' })]) {
      await fs.writeFile(receipt, raw)
      expect((await detail('alice')).body.skill.installedInfo).toBeUndefined()
      expect((await local()).body.detail.marketUninstallToken).toBeUndefined()
      expect((await post('uninstall', { owner: 'alice', uninstallToken })).status).toBe(409)
      expect((await post('uninstall', { local: true, uninstallToken: marketUninstallToken })).status).toBe(409)
      expect(await fs.readFile(receipt, 'utf8')).toBe(raw)
      expect(await fs.readFile(path.join(target(), '.data'), 'utf8')).toBe('data')
    }
  })

  it('recovers an interrupted removal on reopen and never replaces an occupied target', async () => {
    const install = await installAlice()
    const { uninstallToken } = install.body.skill.installedInfo
    const originalRename = fs.rename
    const rename = spyOn(fs, 'rename').mockImplementationOnce(originalRename)
      .mockRejectedValueOnce(new Error('commit unavailable'))
      .mockRejectedValueOnce(new Error('restore unavailable'))
    try {
      expect((await post('uninstall', { owner: 'alice', uninstallToken })).status).toBe(500)
    } finally {
      rename.mockRestore()
    }
    expect(await fs.stat(target()).catch(() => null)).toBeNull()
    await fs.mkdir(target())
    await fs.writeFile(path.join(target(), 'SKILL.md'), 'manual')
    expect((await local()).body.detail.marketMeta).toBeUndefined()
    expect(await fs.readFile(path.join(target(), 'SKILL.md'), 'utf8')).toBe('manual')
    await fs.rename(target(), path.join(tmpHome, 'manual'))
    resetMarketCacheForTests()
    const reopened = await local()
    expect(reopened.status).toBe(200)
    expect(reopened.body.detail.marketMeta.id).toBe(id)
    expect(await fs.readFile(path.join(target(), '.data'), 'utf8')).toBe('data')
    expect((await detail('alice')).body.skill.installedInfo.uninstallToken).toBe(uninstallToken)
    expect((await post('uninstall', { owner: 'alice', uninstallToken })).status).toBe(200)
    expect(await fs.stat(target()).catch(() => null)).toBeNull()
  })

  it('never restores an unrelated directory from private storage', async () => {
    const unrelated = path.join(receipts(), 'removing', slug)
    await fs.mkdir(unrelated, { recursive: true })
    await fs.mkdir(path.dirname(target()), { recursive: true })
    await fs.writeFile(path.join(unrelated, 'SKILL.md'), 'private')
    expect((await call('/api/market/skills?scope=market&source=clawhub&q=shared')).status).toBe(200)
    expect(await fs.stat(target()).catch(() => null)).toBeNull()
    expect(await fs.readFile(path.join(unrelated, 'SKILL.md'), 'utf8')).toBe('private')
  })

  it('manages a legacy marker from the local detail without assigning it to a publisher', async () => {
    const meta = { id, source: 'clawhub', slug, version: '1', fileCount: 1, installedAt: 'legacy' }
    await fs.mkdir(target(), { recursive: true })
    await fs.writeFile(path.join(target(), 'SKILL.md'), content('alice'))
    await fs.writeFile(path.join(target(), '.market-meta.json'), JSON.stringify(meta))
    expect((await detail('alice')).body.skill.installState).toBe('not-installable')
    const selected = (await local()).body.detail
    expect(selected.marketMeta).toEqual(meta)
    expect(selected.marketUninstallToken).toMatch(/^[a-f0-9]{64}$/)
    const proof = { uninstallToken: selected.marketUninstallToken }
    expect((await post('uninstall', { owner: 'alice', ...proof })).status).toBe(409)
    expect((await post('uninstall', { local: true, ...proof })).status).toBe(200)
    expect(await fs.stat(target()).catch(() => null)).toBeNull()
  })
})

describe('GET /api/market/skills', () => {
  it('returns aggregated items with source statuses', async () => {
    const clawhubBody = await fixture('clawhub-list.json')
    const skillhubBody = await fixture('skillhub-list.json')
    stubUpstreams((url) => (url.includes('clawhub.ai') ? { body: clawhubBody } : { body: skillhubBody }))

    const { status, body } = await call('/api/market/skills?scope=market&limit=3')

    expect(status).toBe(200)
    expect(body.scope).toBe('market')
    expect(body.items.length).toBeGreaterThan(0)
    expect(body.sources.clawhub.status).toBe('ok')
    expect(body.sources.skillhub.status).toBe('ok')
    expect(typeof body.nextCursor === 'string' || body.nextCursor === null).toBe(true)
    expect(body.categories).toBeUndefined()
  })

  it('rejects invalid filters with 400', async () => {
    expect((await call('/api/market/skills?source=evil')).status).toBe(400)
    expect((await call('/api/market/skills?security=hacked')).status).toBe(400)
    expect((await call('/api/market/skills?installed=nope')).status).toBe(400)
    expect((await call('/api/market/skills?scope=everything')).status).toBe(400)
  })

  it('defaults to the curated catalog without touching upstream', async () => {
    const upstreamCalls: string[] = []
    stubUpstreams((url) => {
      upstreamCalls.push(url)
      return { status: 500, body: 'catalog must not fetch' }
    })

    const { status, body } = await call('/api/market/skills')

    expect(status).toBe(200)
    expect(upstreamCalls).toEqual([])
    expect(body.scope).toBe('catalog')
    expect(body.items.length).toBe(24)
    expect(body.nextCursor).toBe('catalog:24')
    expect(body.total).toBeGreaterThan(24)
    expect(typeof body.catalogGeneratedAt).toBe('number')
    expect(body.sources.clawhub).toEqual({ status: 'ok', fetchedAt: body.catalogGeneratedAt, fromCache: true })
    expect(body.categories.length).toBeGreaterThan(0)
    expect(Object.keys(body.categories[0]).sort()).toEqual(['count', 'key', 'name', 'nameEn'])
    expect(body.items.every((item: any) => item.curated === true)).toBe(true)

    const next = await call(`/api/market/skills?cursor=${body.nextCursor}`)
    expect(next.body.items[0].id).not.toBe(body.items[0].id)
  })

  it('filters the catalog by category; an unknown or "all" category is not an error', async () => {
    const all = await call('/api/market/skills?scope=catalog&limit=100')
    const category = all.body.categories[0]

    const filtered = await call(`/api/market/skills?category=${category.key}&limit=100`)
    expect(filtered.status).toBe(200)
    expect(filtered.body.total).toBe(category.count)
    expect(filtered.body.items.every((item: any) => item.category === category.key)).toBe(true)

    const unknown = await call('/api/market/skills?category=no-such-category')
    expect(unknown.status).toBe(200)
    expect(unknown.body.items).toEqual([])
    expect(unknown.body.total).toBe(0)

    expect((await call('/api/market/skills?category=all')).body.total).toBe(all.body.total)
  })

  it('searches the catalog locally with q', async () => {
    const { status, body } = await call(`/api/market/skills?q=${encodeURIComponent('ＧＩＴ')}`)

    expect(status).toBe(200)
    expect(body.scope).toBe('catalog')
    expect(body.items.some((item: any) => item.id === 'clawhub:' + 'g' + 'it')).toBe(true)
  })

  it('reports failed status when a provider is disabled via env', async () => {
    process.env.HAHA_MARKET_DISABLE_PROVIDERS = 'skillhub'
    const clawhubBody = await fixture('clawhub-list.json')
    stubUpstreams((url) => (url.includes('clawhub.ai') ? { body: clawhubBody } : undefined))

    const { status, body } = await call('/api/market/skills?scope=market&limit=3')

    expect(status).toBe(200)
    expect(body.items.length).toBeGreaterThan(0)
    expect(['failed', 'degraded']).toContain(body.sources.skillhub.status)
  })
})

describe('GET /api/market/skills/{source}/{slug}', () => {
  it('returns the detail payload', async () => {
    const detailBody = await fixture('clawhub-detail.json')
    const versionBody = await fixture('clawhub-version-detail.json')
    const upstreamCalls: string[] = []
    stubUpstreams((url) => {
      upstreamCalls.push(url)
      return url.includes('/versions/') ? { body: versionBody } : { body: detailBody }
    })

    const { status, body } = await call('/api/market/skills/clawhub/git')

    expect(status).toBe(200)
    expect(body.skill.slug).toBe('git')
    expect(body.skill.files.length).toBeGreaterThan(0)
    expect(body.skill.installState).toBe('installable')
    expect(body.sourceStatus.status).toBe('ok')
    // The fixture skill is in the curated catalog: reads are pinned to its owner
    // and the detail carries the editorial overlay.
    expect(upstreamCalls.length).toBeGreaterThan(0)
    expect(upstreamCalls.every((url) => new URL(url).searchParams.get('owner') === 'ivangdavila')).toBe(true)
    expect(body.skill.curated).toBe(true)
    expect(body.skill.category).toBe('dev')
    expect(body.skill.pageUrl).toBe('https://clawhub.ai/ivangdavila/git')
    expect(body.skill.changelog.version).toBe('1.0.8')
  })

  it('pins a catalog slug to the requested owner and skips the catalog overlay', async () => {
    const detailBody = await fixture('clawhub-detail.json')
    const versionBody = await fixture('clawhub-version-detail.json')
    const upstreamCalls: string[] = []
    stubUpstreams((url) => {
      upstreamCalls.push(url)
      if (url.includes('/versions/')) return { body: versionBody }
      const detail = JSON.parse(detailBody)
      detail.owner.handle = new URL(url).searchParams.get('owner')
      return { body: JSON.stringify(detail) }
    })

    const copy = await call('/api/market/skills/clawhub/git?owner=other')

    expect(copy.status).toBe(200)
    expect(upstreamCalls.length).toBeGreaterThan(0)
    expect(upstreamCalls.every((url) => new URL(url).searchParams.get('owner') === 'other')).toBe(true)
    expect(copy.body.skill.author.handle).toBe('other')
    expect(copy.body.skill.curated).toBeUndefined()
    expect(copy.body.skill.category).toBeUndefined()
    expect(copy.body.skill.pageUrl).toBe('https://clawhub.ai/other/git')

    // The owner-pinned detail is cached apart from the catalog owner's one.
    upstreamCalls.length = 0
    const curated = await call('/api/market/skills/clawhub/git')
    expect(upstreamCalls.length).toBeGreaterThan(0)
    expect(upstreamCalls.every((url) => new URL(url).searchParams.get('owner') === 'ivangdavila')).toBe(true)
    expect(curated.body.skill.curated).toBe(true)
  })

  it('ignores owner for SkillHub', async () => {
    const detailBody = await fixture('skillhub-detail.json')
    const upstreamCalls: string[] = []
    stubUpstreams((url) => {
      upstreamCalls.push(url)
      return url.includes('/files') ? { body: '{"count":0,"files":[]}' } : { body: detailBody }
    })

    const { status } = await call('/api/market/skills/skillhub/pe-compliance-expert-pro?owner=someone')

    expect(status).toBe(200)
    expect(upstreamCalls.some((url) => new URL(url).searchParams.has('owner'))).toBe(false)
  })

  it('rejects an invalid owner with 400', async () => {
    stubUpstreams(() => ({ status: 500, body: 'must not be called' }))
    expect((await call('/api/market/skills/clawhub/git?owner=a%2Fb')).status).toBe(400)
    expect((await call(`/api/market/skills/clawhub/git?owner=${'x'.repeat(65)}`)).status).toBe(400)
    expect((await call('/api/market/skills/clawhub/git/file?path=SKILL.md&owner=bad%20owner')).status).toBe(400)
    const install = await call('/api/market/install', {
      method: 'POST',
      body: JSON.stringify({ id: 'clawhub:git', owner: 42 }),
    })
    expect(install.status).toBe(400)
  })

  it('rejects an unknown source with 400', async () => {
    expect((await call('/api/market/skills/npm/git')).status).toBe(400)
  })

  it('rejects slugs with path traversal', async () => {
    expect((await call('/api/market/skills/clawhub/..%2Fetc')).status).toBe(400)
  })
})

describe('GET /api/market/skills/{source}/{slug}/file', () => {
  it('returns file content with language and size', async () => {
    stubUpstreams(() => ({ body: '# Hello world' }))

    const { status, body } = await call('/api/market/skills/clawhub/git/file?path=SKILL.md')

    expect(status).toBe(200)
    expect(body.file.content).toBe('# Hello world')
    expect(body.file.language).toBe('markdown')
    expect(body.file.truncated).toBe(false)
  })

  it('fetches a file for the requested owner and caches it per owner', async () => {
    const upstreamCalls: string[] = []
    stubUpstreams((url) => {
      upstreamCalls.push(url)
      return { body: `# by ${new URL(url).searchParams.get('owner')}` }
    })

    const copy = await call('/api/market/skills/clawhub/git/file?path=SKILL.md&owner=other')
    const curated = await call('/api/market/skills/clawhub/git/file?path=SKILL.md')

    expect(copy.body.file.content).toBe('# by other')
    expect(curated.body.file.content).toBe('# by ivangdavila')
    expect(upstreamCalls.length).toBe(2)
  })

  it('rejects unsafe paths', async () => {
    expect((await call('/api/market/skills/clawhub/git/file?path=../../etc/passwd')).status).toBe(400)
    expect((await call('/api/market/skills/clawhub/git/file?path=/etc/passwd')).status).toBe(400)
    expect((await call('/api/market/skills/clawhub/git/file')).status).toBe(400)
  })
})

describe('POST /api/market/install & uninstall', () => {
  it('rejects malformed review fields before looking up a skill', async () => {
    let calls = 0
    stubUpstreams(() => { calls++; return { status: 404, body: 'unexpected lookup' } })
    for (const fields of [{ reviewId: '' }, { reviewId: 42 }, { acknowledged: 'true' }]) {
      const result = await call('/api/market/install', {
        method: 'POST', body: JSON.stringify({ id: 'skillhub:demo', ...fields }),
      })
      expect(result.status).toBe(400)
    }
    expect(calls).toBe(0)
  })

  it('requires a review for an unknown scan and refreshes file previews after a release change', async () => {
    let version = '1.0'
    let previews = 0
    stubUpstreams(url => {
      if (url.includes('/file?')) {
        if (new URL(url).searchParams.get('path') !== 'notes.md') return { status: 404, body: 'unexpected download' }
        previews++
        return { body: version }
      }
      if (url.includes('/versions/')) {
        return { body: JSON.stringify({ version: { version, files: [
          { path: 'SKILL.md', size: 10 }, { path: 'notes.md', size: 3 },
        ] } }) }
      }
      return { body: JSON.stringify({
        skill: { slug: 'demo' }, owner: { handle: 'alice' }, latestVersion: { version },
      }) }
    })
    const url = '/api/market/skills/clawhub/demo'
    const file = url + '/file?owner=alice&path=notes.md'
    const detail = await call(url + '?owner=alice')
    expect((await call(file)).body.file.content).toBe('1.0')
    const install = { id: 'clawhub:demo', owner: 'alice' }
    const bare = await call('/api/market/install', { method: 'POST', body: JSON.stringify(install) })
    expect(bare.status).toBe(409)
    version = '2.0'
    const stale = await call('/api/market/install', {
      method: 'POST', body: JSON.stringify({ ...install, reviewId: detail.body.skill.reviewId, acknowledged: true }),
    })
    expect(stale.status).toBe(409)
    expect((await call(file)).body.file.content).toBe('2.0')
    expect(previews).toBe(2)
  })

  it('keeps a flagged SkillHub release out of verified results and rejects a bare install', async () => {
    let manifests = 0
    const item = { slug: 'demo', version: '1.0', ownerName: 'alice', verified: true }
    stubUpstreams(url => {
      if (url.includes('/api/skills?')) {
        return { body: JSON.stringify({ code: 0, data: { skills: [
          item, { ...item, ownerName: 'bob' }, { ...item, version: '2.0' },
        ], total: 3 } }) }
      }
      if (url.includes('/files')) {
        manifests++
        return { body: JSON.stringify({ version: item.version, files: [{ path: 'SKILL.md', size: 4 }] }) }
      }
      if (url.includes('/file?')) return { status: 404, body: 'no downloads' }
      return { body: JSON.stringify({ skill: item, securityReports: { first: { status: 'flagged' } } }) }
    })
    const list = '/api/market/skills?scope=market&source=skillhub'
    const cold = await call(list)
    const detail = await call('/api/market/skills/skillhub/demo')
    const flagged = await call(list + '&security=flagged')
    const install = await call('/api/market/install', { method: 'POST', body: JSON.stringify({ id: 'skillhub:demo' }) })
    expect(install.status).toBe(409)
    expect(install.body.error).toBe('MARKET_REVIEW_REQUIRED')
    expect(manifests).toBe(2) // Two detail reads, no install-time manifest or downloads.
    expect(cold.body.items[0]).toMatchObject({ verified: true, securityStatus: 'unknown' })
    expect(detail.body.skill.securityStatus).toBe('flagged')
    expect(flagged.body.items).toHaveLength(1)
    expect(flagged.body.items[0]).toMatchObject({ author: { handle: 'alice' }, version: '1.0' })
    expect((await call(list + '&security=verified')).body.items).toEqual([])
    await expect(fs.lstat(path.join(tmpHome, '.claude', 'skills'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('invalidates the previous check when the same publisher loses verification during a pending scan', async () => {
    let verified = true
    stubUpstreams(url => {
      if (url.includes('/files')) return { body: JSON.stringify({ files: [{ path: 'SKILL.md', size: 10 }] }) }
      if (url.includes('/file?')) return { status: 404, body: 'no downloads' }
      return { body: JSON.stringify({
        skill: { slug: 'demo', verified, ownerName: 'alice', version: '1.0' },
        securityReports: { scan: { status: 'queued' } },
      }) }
    })
    const detail = await call('/api/market/skills/skillhub/demo')
    expect(detail.body.skill.securityStatus).toBe('unknown')
    verified = false
    const result = await call('/api/market/install', {
      method: 'POST', body: JSON.stringify({
        id: 'skillhub:demo', reviewId: detail.body.skill.reviewId, acknowledged: true,
      }),
    })
    expect(result.status).toBe(409)
    expect(result.body.error).toBe('MARKET_REVIEW_REQUIRED')
  })

  it.each(['no check', 'no review', 'author', 'version', 'verdict', 'content', 'files', 'late manifest', 'offline'])(
    'rechecks the reviewed release before downloading (%s)', async change => {
      let lookups = 0
      let manifests = 0
      let downloads = 0
      stubUpstreams(url => {
        if (url.includes('/file?')) {
          downloads++
          return { status: 404, body: 'unexpected download' }
        }
        if (url.includes('/versions/')) {
          manifests++
          const changed = (change === 'files' && lookups > 1) || (change === 'late manifest' && manifests === 3)
          return { body: JSON.stringify({ version: {
            security: { status: change === 'verdict' && lookups === 1 ? 'clean' : 'suspicious' },
            files: [{ path: 'SKILL.md', size: 10, sha256: changed ? 'b'.repeat(64) : 'a'.repeat(64) }],
          } }) }
        }
        lookups++
        if (lookups > 1 && change === 'offline') return { status: 404, body: 'offline' }
        return { body: JSON.stringify({
          skill: { slug: 'demo', description: change === 'content' && lookups > 1 ? 'changed' : 'original' },
          owner: { handle: change === 'author' && lookups > 1 ? 'bob' : 'alice' },
          latestVersion: { version: change === 'version' && lookups > 1 ? '2.0' : '1.0' },
        }) }
      })
      const detail = await call('/api/market/skills/clawhub/demo')
      const result = await call('/api/market/install', {
        method: 'POST', body: JSON.stringify({
          id: 'clawhub:demo', acknowledged: change !== 'no check',
          reviewId: change === 'no review' ? undefined : detail.body.skill.reviewId,
        }),
      })
      expect(result.status).toBe(change === 'offline' ? 502 : 409)
      if (change !== 'offline') expect(result.body.error).toBe('MARKET_REVIEW_REQUIRED')
      expect(detail.body.skill.reviewId).toBeString()
      expect(lookups).toBe(2)
      expect(downloads).toBe(0)
      await expect(fs.lstat(path.join(tmpHome, '.claude', 'skills'))).rejects.toMatchObject({ code: 'ENOENT' })
    },
  )

  it.each(['clean', 'suspicious'])('allows a %s review through to a failing manifest read', async status => {
    let manifests = 0
    stubUpstreams(url => {
      if (url.includes('/file?')) return { status: 404, body: 'unexpected download' }
      if (url.includes('/versions/')) {
        if (++manifests === 3) return { status: 404, body: 'stop before download' }
        return { body: JSON.stringify({ version: {
          security: { status }, files: [{ path: 'SKILL.md', size: 10 }],
        } }) }
      }
      return { body: JSON.stringify({
        skill: { slug: 'demo' }, owner: { handle: 'alice' }, latestVersion: { version: '1.0' },
      }) }
    })
    const detail = await call('/api/market/skills/clawhub/demo?owner=alice')
    const review = status === 'clean' ? {} : { reviewId: detail.body.skill.reviewId, acknowledged: true }
    const result = await call('/api/market/install', {
      method: 'POST', body: JSON.stringify({ id: 'clawhub:demo', owner: 'alice', ...review }),
    })
    expect(result.status).toBe(502)
    expect(manifests).toBe(3)
    await expect(fs.lstat(path.join(tmpHome, '.claude', 'skills'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('stops a pinned install before file reads when the provider returns a different publisher', async () => {
    const reads: string[] = []
    stubUpstreams(url => {
      reads.push(url)
      return { body: JSON.stringify({
        skill: { slug: 'demo' }, owner: { handle: 'alice' }, latestVersion: { version: '1.0' },
      }) }
    })
    const result = await call('/api/market/install', {
      method: 'POST', body: JSON.stringify({ id: 'clawhub:demo', owner: 'bob' }),
    })
    expect(result.status).toBe(502)
    expect(reads).toHaveLength(1)
    expect(new URL(reads[0]!).searchParams.get('owner')).toBe('bob')
    await expect(fs.lstat(path.join(tmpHome, '.claude', 'skills', 'demo'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects a malformed id with 400', async () => {
    const bad = await call('/api/market/install', {
      method: 'POST',
      body: JSON.stringify({ id: 'no-colon' }),
    })
    expect(bad.status).toBe(400)

    const missing = await call('/api/market/install', { method: 'POST', body: '{}' })
    expect(missing.status).toBe(400)

    const badJson = await call('/api/market/install', { method: 'POST', body: 'not-json' })
    expect(badJson.status).toBe(400)
  })

  it('propagates typed install errors', async () => {
    process.env.HAHA_MARKET_DISABLE_PROVIDERS = 'clawhub,skillhub'

    const { status, body } = await call('/api/market/install', {
      method: 'POST',
      body: JSON.stringify({ id: 'clawhub:demo' }),
    })

    expect(status).toBe(502)
    expect(body.error).toContain('MARKET')
  })

  it('checks the requested owner before removal and refreshes only that publisher', async () => {
    const dir = path.join(tmpHome, '.claude', 'skills', 'demo')
    const marker = path.join(dir, '.market-meta.json')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'SKILL.md'), '# Alice')
    const meta = { id: 'clawhub:demo', source: 'clawhub', slug: 'demo', installedAt: 'x', fileCount: 1, future: { keep: true } }
    const requests: string[] = []
    stubUpstreams(url => {
      requests.push(url)
      if (url.includes('/versions/')) {
        return { body: JSON.stringify({ version: { files: [{ path: 'SKILL.md', size: 7 }] } }) }
      }
      return { body: JSON.stringify({
        skill: { slug: 'demo', displayName: 'Demo' }, owner: { handle: new URL(url).searchParams.get('owner') },
        latestVersion: { version: '1.0' },
      }) }
    })
    const remove = (owner?: string, uninstallToken?: string) => call('/api/market/uninstall', {
      method: 'POST', body: JSON.stringify({ id: meta.id, owner, uninstallToken }),
    })
    await fs.writeFile(marker, JSON.stringify({ ...meta, owner: 'alice' }))
    expect((await remove('bob')).status).toBe(409)
    expect(await fs.readFile(path.join(dir, 'SKILL.md'), 'utf8')).toBe('# Alice')
    for (const extra of [{}, { owner: null }, { owner: '../bad' }, { owner: 'alice', schemaVersion: 999 }]) {
      const original = JSON.stringify({ ...meta, ...extra })
      await fs.writeFile(marker, original)
      expect((await remove('alice')).status).toBe(409)
      expect(await fs.readFile(marker, 'utf8')).toBe(original)
    }
    await fs.writeFile(marker, JSON.stringify({ ...meta, owner: 'alice' }))
    expect((await remove()).status).toBe(409)
    expect((await remove('../alice')).status).toBe(400)
    expect(requests).toEqual([])
    const bob = await call('/api/market/skills/clawhub/demo?owner=bob')
    expect(bob.body.skill).toMatchObject({ installState: 'not-installable', notInstallableReason: 'name-conflict' })
    const selected = await call('/api/market/skills/clawhub/demo?owner=alice')
    const { uninstallToken } = selected.body.skill.installedInfo
    expect(uninstallToken).toMatch(/^[a-f0-9]{64}$/)
    expect((await remove('alice')).status).toBe(409)
    expect((await remove('bob', uninstallToken)).status).toBe(409)
    resetMarketCacheForTests()
    const alice = await remove('alice', uninstallToken)
    expect(alice.status).toBe(200)
    expect(alice.body.skill).toMatchObject({ author: { handle: 'alice' }, installState: 'installable' })
    expect((await remove('alice')).status).toBe(404)
  })

  it('keeps a completed uninstall successful when its owner-specific refresh fails', async () => {
    const dir = path.join(tmpHome, '.claude', 'skills', 'demo')
    const id = 'clawhub:demo'
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, '.market-meta.json'), JSON.stringify({
      id, source: 'clawhub', slug: 'demo', owner: 'alice', installedAt: 'x', fileCount: 1,
    }))
    await fs.writeFile(path.join(dir, 'SKILL.md'), '# Alice')
    stubUpstreams(url => url.includes('/versions/')
      ? { body: JSON.stringify({ version: { files: [{ path: 'SKILL.md', size: 7 }] } }) }
      : { body: JSON.stringify({ skill: { slug: 'demo' }, owner: { handle: 'alice' }, latestVersion: { version: '1' } }) })
    const selected = await call('/api/market/skills/clawhub/demo?owner=alice')
    const { uninstallToken } = selected.body.skill.installedInfo
    expect(uninstallToken).toMatch(/^[a-f0-9]{64}$/)
    resetMarketCacheForTests()
    const owners: (string | null)[] = []
    stubUpstreams(url => {
      owners.push(new URL(url).searchParams.get('owner'))
      return undefined
    })
    const result = await call('/api/market/uninstall', {
      method: 'POST', body: JSON.stringify({ id, owner: 'alice', uninstallToken }),
    })
    expect(result.body).toEqual({ ok: true, removedPath: dir, skill: null })
    expect(owners).toEqual(['alice'])
    await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('removes legacy SkillHub installations locally without an upstream refresh', async () => {
    const dir = path.join(tmpHome, '.claude', 'skills', 'demo')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, '.market-meta.json'), JSON.stringify({
      id: 'skillhub:demo', source: 'skillhub', slug: 'demo', installedAt: 'x', fileCount: 1,
    }))
    await fs.writeFile(path.join(dir, 'SKILL.md'), '# Legacy')
    const requests: string[] = []
    stubUpstreams(url => { requests.push(url); return undefined })
    const selected = await call('/api/skills/detail?source=user&name=demo')
    const { marketUninstallToken } = selected.body.detail
    expect(marketUninstallToken).toMatch(/^[a-f0-9]{64}$/)
    const response = await call('/api/market/uninstall?refresh=false', {
      method: 'POST', body: JSON.stringify({ id: 'skillhub:demo', local: true, uninstallToken: marketUninstallToken }),
    })
    expect(response.body).toEqual({ ok: true, removedPath: dir, skill: null })
    expect(requests).toEqual([])
    expect(await fs.stat(dir).catch(() => null)).toBeNull()
  })

  it('uninstall 404s when nothing is installed', async () => {
    const { status } = await call('/api/market/uninstall', {
      method: 'POST',
      body: JSON.stringify({ id: 'clawhub:ghost' }),
    })
    expect(status).toBe(404)
  })
})

describe('local market installation confirmation', () => {
  const legacy = { id: 'clawhub:demo', source: 'clawhub', slug: 'demo', version: '1.0', installedAt: '2025-01-01', fileCount: 1 }
  const remove = (body: unknown) => call('/api/market/uninstall-local', { method: 'POST', body: JSON.stringify(body) })
  const requests: string[] = []
  let dir: string
  let marker: string

  async function detail(name = 'demo') {
    const { req, url, segments } = request(`/api/skills/detail?source=user&name=${name}`)
    const res = await handleSkillsApi(req, url, segments)
    expect(res.status).toBe(200)
    return (await res.json()).detail
  }

  beforeEach(async () => {
    requests.length = 0
    stubUpstreams(url => { requests.push(url); return undefined })
    dir = path.join(tmpHome, '.claude', 'skills', 'demo')
    marker = path.join(dir, '.market-meta.json')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'SKILL.md'), '# Local copy')
    await fs.writeFile(marker, JSON.stringify(legacy))
  })

  it('removes the original ownerless install only with its local detail confirmation', async () => {
    const current = await detail()
    expect(current.marketMeta).toEqual(legacy)
    expect(current.localUninstall).toEqual({ dirName: 'demo', instanceId: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect((await detail()).localUninstall).toEqual(current.localUninstall)
    for (const owner of [undefined, 'alice', 'bob']) {
      const result = await call('/api/market/uninstall', { method: 'POST', body: JSON.stringify({ id: legacy.id, owner }) })
      expect(result.status).toBe(409)
    }
    for (const input of [
      { id: legacy.id }, { ...current.localUninstall, owner: 'alice' },
      { ...current.localUninstall, dirName: '../demo' }, { ...current.localUninstall, instanceId: '' },
    ]) expect((await remove(input)).status).toBe(400)
    expect((await remove({ ...current.localUninstall, instanceId: '0'.repeat(64) })).status).toBe(409)
    expect(await fs.readFile(marker, 'utf8')).toBe(JSON.stringify(legacy))
    const results = await Promise.all([remove(current.localUninstall), remove(current.localUninstall)])
    expect(results.map(result => result.status).sort()).toEqual([200, 409])
    expect((await remove(current.localUninstall)).status).toBe(409)
    await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(requests).toEqual([])
  })

  it('keeps an ownerless local installation unclaimed by either same-name publisher', async () => {
    const { localUninstall } = await detail()
    stubUpstreams(url => {
      if (url.includes('/versions/')) {
        return { body: JSON.stringify({ version: { files: [{ path: 'SKILL.md', size: 7 }] } }) }
      }
      return { body: JSON.stringify({
        skill: { slug: 'demo' }, owner: { handle: new URL(url).searchParams.get('owner') },
        latestVersion: { version: '1.0' },
      }) }
    })
    for (const owner of ['alice', 'bob']) {
      const { body } = await call(`/api/market/skills/clawhub/demo?owner=${owner}`)
      expect(body.skill).toMatchObject({
        author: { handle: owner }, installState: 'not-installable', notInstallableReason: 'name-conflict',
      })
      expect(body.skill.installedInfo).toBeUndefined()
      expect(body.skill.localUninstall).toBeUndefined()
    }
    expect((await detail()).localUninstall).toEqual(localUninstall)
    expect(await fs.readFile(marker, 'utf8')).toBe(JSON.stringify(legacy))
  })

  it('never treats a local condition as an unconditional market removal', async () => {
    const owned = JSON.stringify({ ...legacy, owner: 'alice' })
    await fs.writeFile(marker, owned)
    const { localUninstall } = await detail()
    await fs.rename(marker, path.join(tmpHome, 'previous-marker'))
    await fs.writeFile(marker, owned)
    const request = { id: legacy.id, owner: 'alice' }
    for (const condition of [localUninstall, { instanceId: localUninstall.instanceId }, { dirName: 'demo' }]) {
      const response = await call('/api/market/uninstall?refresh=false', {
        method: 'POST', body: JSON.stringify({ ...request, ...condition }),
      })
      expect(response.status).toBe(400)
      expect(await fs.readFile(marker, 'utf8')).toBe(owned)
    }
    expect(requests).toEqual([])
  })

  it.each(['directory', 'marker', 'metadata', 'entry'])('rejects a replaced %s even under the same name and version', async change => {
    const original = JSON.stringify({ ...legacy, owner: 'alice', extra: { keep: true } })
    await fs.writeFile(marker, original)
    const first = await detail()
    expect(first.localUninstall).toBeDefined()
    if (change === 'directory') {
      await fs.rename(dir, path.join(tmpHome, 'previous'))
      await fs.mkdir(dir)
      await fs.writeFile(path.join(dir, 'SKILL.md'), '# Local copy')
      await fs.writeFile(marker, original)
    } else if (change === 'marker') {
      await fs.rename(marker, path.join(tmpHome, 'previous-marker'))
      await fs.writeFile(marker, original)
    } else if (change === 'metadata') {
      await fs.writeFile(marker, original.replace('true', 'false'))
    } else {
      await fs.writeFile(path.join(dir, 'SKILL.md'), '# Replacement')
    }
    expect((await remove(first.localUninstall)).status).toBe(409)
    expect(await fs.readFile(marker, 'utf8')).toBe(change === 'metadata' ? original.replace('true', 'false') : original)
    const next = await detail()
    expect(next.localUninstall).not.toEqual(first.localUninstall)
    expect((await remove(next.localUninstall)).status).toBe(200)
    expect(requests).toEqual([])
  })

  it('rejects borrowed or invalid local markers and cannot switch the confirmed directory', async () => {
    const current = await detail()
    const other = path.join(path.dirname(dir), 'other')
    await fs.mkdir(other)
    await fs.writeFile(path.join(other, 'SKILL.md'), '# Other')
    await fs.writeFile(path.join(other, '.market-meta.json'), JSON.stringify({ ...legacy, id: 'clawhub:other', slug: 'other' }))
    expect((await remove({ ...current.localUninstall, dirName: 'other' })).status).toBe(409)
    expect(await fs.readFile(path.join(other, 'SKILL.md'), 'utf8')).toBe('# Other')
    for (const invalid of [{}, { ...legacy, schemaVersion: 999 }, { ...legacy, owner: '../x' }]) {
      await fs.writeFile(marker, JSON.stringify(invalid))
      expect((await detail()).localUninstall).toBeUndefined()
      expect((await remove(current.localUninstall)).status).toBe(409)
    }
    const external = path.join(tmpHome, 'external')
    await fs.rename(marker, external)
    await fs.writeFile(external, JSON.stringify(legacy))
    await fs.symlink(external, marker)
    expect((await detail()).localUninstall).toBeUndefined()
    expect((await remove(current.localUninstall)).status).toBe(409)
    expect(await fs.readFile(path.join(dir, 'SKILL.md'), 'utf8')).toBe('# Local copy')
    expect(requests).toEqual([])
  })
})

describe('GET /api/market/status & method guard', () => {
  it('returns per-source health', async () => {
    const { status, body } = await call('/api/market/status')

    expect(status).toBe(200)
    expect(body.sources.clawhub.status).toBeDefined()
    expect(body.sources.skillhub.status).toBeDefined()
  })

  it('405s on unknown routes', async () => {
    expect((await call('/api/market/nonsense')).status).toBe(405)
    expect((await call('/api/market/skills', { method: 'DELETE' })).status).toBe(405)
  })
})
