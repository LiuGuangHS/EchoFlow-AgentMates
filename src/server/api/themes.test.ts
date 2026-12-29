import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { crc32 } from 'node:zlib'
import { getEchoFlowInternalDir } from '../services/echoFlowConfigRoot.js'
import { handleThemesApi } from './themes.js'
import type { ThemeSnapshot } from '../services/themeSchema.js'

const theme = {
  schemaVersion: 1,
  name: 'Ink',
  baseGround: 'light',
  tokens: { '--cc-bg': '#fffefa', '--cc-t1': '#2a231b', '--cc-ac': '#84492a' },
}
let previous: string | undefined
let root: string
let path: string

beforeEach(async () => {
  previous = process.env.CLAUDE_CONFIG_DIR
  root = await mkdtemp(join(tmpdir(), 'echoflow-themes-'))
  process.env.CLAUDE_CONFIG_DIR = root
  path = join(getEchoFlowInternalDir(), 'themes.json')
})

afterEach(async () => {
  if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previous
  await rm(root, { recursive: true, force: true })
})

function request(action = '', data?: unknown) {
  const url = new URL('/api/themes' + action, 'http://localhost')
  const req = new Request(url, { method: data === undefined ? 'GET' : 'POST', body: JSON.stringify(data) })
  return handleThemesApi(req, url, url.pathname.slice(1).split('/'))
}

async function state(action = '', data?: unknown) {
  const response = await request(action, data)
  expect(response.status).toBe(200)
  return await response.json() as ThemeSnapshot
}

async function orphanStudio() {
  const owner = Bun.spawn([process.execPath, '-e', `
    import { createThemeStudioWorkspace } from '../services/themeStudioWorkspace.ts'
    console.log(await createThemeStudioWorkspace())
  `], { cwd: import.meta.dir, stdout: 'pipe', env: { ...process.env, CLAUDE_CONFIG_DIR: root } })
  const directory = (await new Response(owner.stdout).text()).trim()
  expect(await owner.exited).toBe(0)
  expect(dirname(directory)).toBe(join(getEchoFlowInternalDir(), 'tmp'))
  expect(directory).toContain('theme-studio-' + owner.pid + '-')
  return { directory, pid: owner.pid }
}

describe('theme library API', () => {
  it('removes only studio workspaces from exited owners when the desktop loads themes', async () => {
    const temporary = join(getEchoFlowInternalDir(), 'tmp')
    const owner = await orphanStudio()
    const unmarked = `theme-studio-${owner.pid}-abc123`
    const copied = `theme-studio-${owner.pid}-def456`
    const keep = [unmarked, copied, `theme-studio-${process.pid}-abc123`, 'theme-abc123', 'theme-studio-0-abc123', 'unrelated']
    for (const name of keep) await mkdir(join(temporary, name))
    const marker = '.echoflow-theme-studio'
    const source = join(owner.directory, marker)
    await copyFile(source, join(temporary, copied, marker))
    if (process.platform !== 'win32') {
      const link = `theme-studio-${owner.pid}-xyz123`
      await symlink(join(temporary, 'unrelated'), join(temporary, link))
      keep.push(link)
      const linked = `theme-studio-${owner.pid}-ghi789`
      await mkdir(join(temporary, linked))
      await symlink(source, join(temporary, linked, marker))
      keep.push(linked)
    }
    await state()
    expect((await readdir(temporary)).sort()).toEqual(keep.sort())
  })

  it('preserves a replacement directory even with the original studio marker at the same path', async () => {
    const { directory } = await orphanStudio()
    const original = directory + '-original'
    await rename(directory, original)
    await mkdir(directory)
    const marker = '.echoflow-theme-studio'
    await copyFile(join(original, marker), join(directory, marker))
    await writeFile(join(directory, 'keep'), 'other workspace')
    await state()
    expect(await readFile(join(directory, 'keep'), 'utf8')).toBe('other workspace')
  })

  it.skipIf(process.platform === 'win32')('never recovers through a redirected private temporary root', async () => {
    const { directory } = await orphanStudio()
    const temporary = dirname(directory)
    await rename(temporary, temporary + '-old')
    await symlink(temporary + '-old', temporary)
    await state()
    expect((await readdir(temporary + '-old')).length).toBe(1)
  })

  it('leaves a legacy installation untouched on read and supports save, apply, restore and delete', async () => {
    expect(await state()).toEqual({ schemaVersion: 1, revision: 0, activeId: null, themes: [] })
    expect(await Bun.file(path).exists()).toBe(false)
    const saved = await state('/save', { theme })
    const id = saved.themes[0]!.id
    expect(saved.activeId).toBeNull()
    expect((await state('/apply', { id, expectedRevision: 1 })).activeId).toBe(id)
    expect((await state('/apply', { id: null, expectedRevision: 2 })).activeId).toBeNull()
    await state('/apply', { id, expectedRevision: 3 })
    expect(await state('/delete', { id, expectedRevision: 4 })).toMatchObject({ revision: 5, themes: [], activeId: null })
    expect((await request('/apply', { id, expectedRevision: 5 })).status).toBe(404)
    expect((await request('/%zz', {})).status).toBe(404)
    expect((await request('/save')).status).toBe(405)
  })

  it('allocates independent IDs on concurrent imports including truncated, Unicode and reserved names', async () => {
    const long = 'a'.repeat(70)
    const names = ['state', '白纸', '白纸', long + 'b', long + 'c', 'dark', 'Ink', 'Ink']
    await Promise.all(names.map(name => state('/save', { theme: { ...theme, id: 'state', name } })))
    const saved = await state()
    const ids = saved.themes.map(entry => entry.id)
    expect(new Set(ids).size).toBe(names.length)
    expect(ids).not.toContain('state')
    expect(ids).not.toContain('dark')
    for (const id of ids) expect(id).toMatch(/^[a-z0-9-]{1,64}$/)
    const imported = await state('/save', { theme: { ...theme, id: ids[0] } })
    expect(imported.themes.length).toBe(names.length + 1)
    expect(imported.themes.slice(0, -1)).toEqual(saved.themes)
  })

  it('only updates an explicitly targeted version, retaining creation time and unowned fields', async () => {
    const saved = await state('/save', { theme, apply: true, expectedRevision: 0 })
    const entry = saved.themes[0]!
    expect(saved.activeId).toBe(entry.id)
    const extended = { ...entry, extra: 1, manifest: { ...entry.manifest, authorNote: 'keep' } }
    await writeFile(path, JSON.stringify({ ...saved, extension: 'keep', themes: [extended] }))
    const change = { theme: { ...theme, name: 'Revised' }, targetId: entry.id, expectedRevision: 1 }
    const responses = await Promise.all([request('/save', change), request('/save', change)])
    expect(responses.map(r => r.status).sort()).toEqual([200, 409])
    const bytes = await readFile(path, 'utf8')
    expect(JSON.parse(bytes)).toMatchObject({
      extension: 'keep', revision: 2, activeId: entry.id,
      themes: [{ id: entry.id, createdAt: entry.createdAt, extra: 1, manifest: { name: 'Revised', authorNote: 'keep' } }],
    })
    expect((await request('/delete', { id: entry.id, expectedRevision: 1 })).status).toBe(409)
    expect((await request('/save', { ...change, targetId: 'missing', expectedRevision: 2 })).status).toBe(404)
    expect(await readFile(path, 'utf8')).toBe(bytes)
  })

  it('rejects unreadable or future libraries without rewriting any bytes', async () => {
    await mkdir(dirname(path), { recursive: true })
    for (const bytes of ['{', '{"schemaVersion":2}', '{"schemaVersion":1,"themes":[{}]}']) {
      await writeFile(path, bytes)
      expect((await request('/save', { theme })).status).toBe(409)
      expect(await readFile(path, 'utf8')).toBe(bytes)
    }
  })

  it('decodes actual image pixels and preserves unowned visual metadata on a rename', async () => {
    const source = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='
    const wallpaper = { source, opacity: 0.12 }
    const withImage = { ...theme, visuals: { wallpaper } }
    const saved = await state('/save', { theme: withImage, apply: true, expectedRevision: 0 })
    const entry = saved.themes[0]!
    expect(entry.manifest.visuals?.wallpaper).toEqual(wallpaper)
    await writeFile(path, JSON.stringify({
      ...saved, themes: [{ ...entry, manifest: { ...entry.manifest, visuals: {
        wallpaper: { ...wallpaper, anchor: 'top' }, extension: { author: 'fixture' },
      } } }],
    }))
    await state('/save', { targetId: entry.id, theme: { ...withImage, name: 'Renamed' }, expectedRevision: 1 })
    const savedBytes = await readFile(path, 'utf8')
    const disk = JSON.parse(savedBytes)
    expect(disk.themes[0].manifest.visuals).toEqual({
      wallpaper: { ...wallpaper, anchor: 'top' }, extension: { author: 'fixture' },
    })
    const damaged = Buffer.from(source.split(',')[1]!, 'base64')
    // Keep the chunk checksum valid so only decoding the pixels finds the damage.
    const idat = damaged.indexOf('IDAT')
    const checksum = idat + 4 + damaged.readUInt32BE(idat - 4)
    damaged.fill(0, idat + 4, checksum)
    damaged.writeUInt32BE(crc32(damaged.subarray(idat, checksum)), checksum)
    const invalid = { ...theme, visuals: { wallpaper: { source: 'data:image/png;base64,' + damaged.toString('base64') } } }
    expect((await request('/save', { theme: invalid, apply: true, expectedRevision: 2 })).status).toBe(400)
    expect((await state()).revision).toBe(2)
    expect(await readFile(path, 'utf8')).toBe(savedBytes)
  })

  it('retains the active theme on invalid colors, images, unsupported versions and low text contrast', async () => {
    const saved = await state('/save', { theme, apply: true, expectedRevision: 0 })
    const malicious = [
      { schemaVersion: 2 }, { tokens: { '--cc-unknown': '#123456' } },
      { tokens: { '--cc-bg': 'url(https://invalid.example)' } },
      { tokens: { '--cc-t1': '#777777', '--cc-bg': '#ffffff' } },
      { tokens: { '--cc-t2': '#eeeeee' } }, { tokens: { '--cc-t3': '#aaaaaa' } },
      { tokens: { '--cc-on-ac': '#ffffff', '--cc-ac': '#eeeeee' } },
      { tokens: { '--cc-s0': '#242424', '--cc-t1': '#212121' } },
      { visuals: { wallpaper: { source: 'https://invalid.example' } } },
      { visuals: { mascot: { assetId: 'data:image/png;base64,ZmFrZQ==' } } },
    ]
    for (const patch of malicious) {
      const res = await request('/save', { theme: { ...theme, ...patch }, apply: true, expectedRevision: 1 })
      expect(res.status).toBe(400)
    }
    expect(await state()).toEqual(saved)
  })
})
