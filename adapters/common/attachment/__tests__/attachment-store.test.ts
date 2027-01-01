import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as fsSync from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { AttachmentStore } from '../attachment-store.js'

let tmpRoot: string

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'att-store-test-'))
})

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true })
})

function runWriter(script: string): string {
  const module = new URL('../attachment-store.ts', import.meta.url).href
  const child = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
    import { writeFileSync } from 'node:fs'
    import { AttachmentStore } from ${JSON.stringify(module)}
    const store = new AttachmentStore({ root: process.env.CLAUDE_CONFIG_DIR })
    ${script}
  `], { env: { HOME: tmpRoot, CLAUDE_CONFIG_DIR: tmpRoot } })
  expect(child.exitCode).toBe(0)
  return child.stdout.toString()
}

describe('AttachmentStore', () => {
  it('keeps default IM downloads inside the active storage directory', async () => {
    const previous = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = tmpRoot
    try {
      const store = new AttachmentStore()
      const target = store.resolvePath('feishu', 'session', 'fixture.png')
      expect(target).toBe(path.join(tmpRoot, 'im-downloads', 'feishu', 'session', 'fixture.png'))
      await store.write(target, Buffer.from('fixture'))
      expect(await fs.readFile(target, 'utf8')).toBe('fixture')
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previous
    }
  })

  it('writes a buffer and returns the absolute path', async () => {
    const store = new AttachmentStore({ root: tmpRoot, retentionMs: 60_000 })
    const target = store.resolvePath('feishu', 'sess-1', 'hello.png')
    const written = await store.write(target, Buffer.from('PNGDATA'))
    expect(path.isAbsolute(written)).toBe(true)
    const content = await fs.readFile(written)
    expect(content.toString()).toBe('PNGDATA')
  })

  it('writes under {root}/{platform}/{sessionId}/', async () => {
    const store = new AttachmentStore({ root: tmpRoot, retentionMs: 60_000 })
    const target = store.resolvePath('telegram', 'sess-42', 'foo.pdf')
    expect(target).toContain(path.join('telegram', 'sess-42'))
    expect(target.endsWith('foo.pdf')).toBe(true)
  })

  it('sanitizes unsafe filenames (strips path separators and ..)', async () => {
    const store = new AttachmentStore({ root: tmpRoot, retentionMs: 60_000 })
    const target = store.resolvePath('feishu', 'sess-1', '../../etc/passwd')
    // The resulting target must still live inside the store root.
    const root = path.resolve(tmpRoot)
    expect(path.resolve(target).startsWith(root)).toBe(true)
    expect(path.basename(target)).not.toContain('..')
    expect(path.basename(target)).not.toContain('/')
  })

  it('resolves an alternate name for an existing attachment', async () => {
    const store = new AttachmentStore({ root: tmpRoot, retentionMs: 60_000 })
    const a = store.resolvePath('feishu', 'sess-1', 'image.png')
    await store.write(a, Buffer.from('first'))
    const b = store.resolvePath('feishu', 'sess-1', 'image.png')
    expect(b).not.toBe(a)
    await store.write(b, Buffer.from('second'))
    const contentB = await fs.readFile(b)
    expect(contentB.toString()).toBe('second')
  })

  it('publishes same-millisecond writes from independent stores without replacing an earlier file', async () => {
    const stores = [new AttachmentStore({ root: tmpRoot }), new AttachmentStore({ root: tmpRoot })]
    const targets = stores.map(store => store.resolvePath('feishu', 'sess-1', 'report.pdf'))
    await fs.writeFile(targets[0], 'original')
    const clock = spyOn(Date, 'now').mockReturnValue(1700000000000)
    try {
      const results = await Promise.allSettled(stores.map((store, i) =>
        store.write(targets[i], Buffer.from(String(i))),
      ))
      expect(await fs.readFile(targets[0], 'utf8')).toBe('original')
      for (const [i, result] of results.entries()) {
        if (result.status === 'rejected') throw result.reason
        expect(path.extname(result.value)).toBe('.pdf')
        expect(await fs.readFile(result.value, 'utf8')).toBe(String(i))
      }
      expect(await fs.readdir(path.dirname(targets[0]))).toHaveLength(3)
    } finally {
      clock.mockRestore()
    }
  })

  it('removes a partial write on error and leaves unrelated files intact', async () => {
    const store = new AttachmentStore({ root: tmpRoot })
    const target = store.resolvePath('feishu', 'sess-1', 'report.pdf')
    const dir = path.dirname(target)
    await fs.writeFile(path.join(dir, 'other.part'), 'keep')
    const write = spyOn(fs, 'writeFile').mockImplementationOnce(async file => {
      fsSync.writeFileSync(String(file), 'partial')
      throw Error('disk full')
    })
    try {
      await expect(store.write(target, Buffer.from('data'))).rejects.toThrow('disk full')
      expect(await fs.readdir(dir)).toEqual(['other.part'])
    } finally {
      write.mockRestore()
    }
  })

  it('does not append staging or collision suffixes to a near-limit UTF-8 filename', async () => {
    const store = new AttachmentStore({ root: tmpRoot })
    const name = '图'.repeat(80) + '.pdf'
    for (const data of ['A', 'B']) {
      const target = store.resolvePath('feishu', 'sess-1', name)
      const file = await store.write(target, Buffer.from(data))
      expect(path.extname(file)).toBe('.pdf')
      expect(await fs.readFile(file, 'utf8')).toBe(data)
    }
  })

  it('keeps Windows device names, stream separators and trailing dots out of physical filenames', () => {
    const store = new AttachmentStore({ root: tmpRoot })
    for (const name of ['NUL.pdf', 'a:b?.pdf', 'a. ']) {
      const file = path.basename(store.resolvePath('feishu', 'sess-1', name))
      expect(file).not.toMatch(/^nul\.|[:?]|[. ]$/i)
    }
  })

  it('cleans up when publication fails without touching a pre-existing target', async () => {
    const store = new AttachmentStore({ root: tmpRoot })
    const target = store.resolvePath('telegram', 'sess-1', 'file.txt')
    await fs.writeFile(target, 'previous')
    const link = spyOn(fs, 'link').mockRejectedValueOnce(Object.assign(Error('publish failed'), { code: 'EIO' }))
    try {
      await expect(store.write(target, Buffer.from('new'))).rejects.toThrow('publish failed')
      expect(await fs.readFile(target, 'utf8')).toBe('previous')
      expect(await fs.readdir(path.dirname(target))).toEqual(['file.txt'])
    } finally {
      link.mockRestore()
    }
  })

  it('publishes to an exclusive path even on filesystems without hard links', async () => {
    const store = new AttachmentStore({ root: tmpRoot })
    const target = store.resolvePath('feishu', 'sess-1', 'archive.part')
    await fs.writeFile(target, 'previous')
    const link = spyOn(fs, 'link').mockRejectedValueOnce(Object.assign(Error('unsupported'), { code: 'ENOTSUP' }))
    try {
      const saved = await store.write(target, Buffer.from('new'))
      expect(await fs.readFile(target, 'utf8')).toBe('previous')
      expect(await fs.readFile(saved, 'utf8')).toBe('new')
      expect(path.extname(saved)).toBe('.part')
      const past = new Date(Date.now() - 11 * 60_000)
      await fs.utimes(saved, past, past)
      expect(await store.gc()).toEqual({ removed: 0, bytes: 0 })
      await fs.utimes(saved, 1, 1)
      expect(await store.gc()).toEqual({ removed: 1, bytes: 3 })
      expect(await fs.readdir(path.dirname(target))).toEqual(['archive.part'])
    } finally {
      link.mockRestore()
    }
  })

  it('gc() removes files older than retentionMs and reports counts', async () => {
    const store = new AttachmentStore({ root: tmpRoot, retentionMs: 50 })
    const target = store.resolvePath('feishu', 'sess-1', 'stale.png')
    await store.write(target, Buffer.from('STALE'))
    // Age the file manually
    const past = new Date(Date.now() - 10_000)
    await fs.utimes(target, past, past)
    const result = await store.gc()
    expect(result.removed).toBe(1)
    expect(result.bytes).toBe(5)
    await expect(fs.access(target)).rejects.toThrow()
  })

  it('gc() keeps fresh files', async () => {
    const store = new AttachmentStore({ root: tmpRoot, retentionMs: 60_000 })
    const target = store.resolvePath('feishu', 'sess-1', 'fresh.png')
    await store.write(target, Buffer.from('FRESH'))
    const result = await store.gc()
    expect(result.removed).toBe(0)
    await fs.access(target)
  })

  it('uses normal retention for .part attachments, including legacy numeric lookalikes', async () => {
    const store = new AttachmentStore({ root: tmpRoot })
    const current = await store.write(store.resolvePath('feishu', 'sess-1', 'archive.part'), Buffer.from('current'))
    const legacy = path.join(path.dirname(current), 'image.png.1234.5678.part')
    await fs.writeFile(legacy, 'legacy')
    const past = new Date(Date.now() - 11 * 60_000)
    await fs.utimes(current, past, past)
    await fs.utimes(legacy, past, past)
    expect(await store.gc()).toEqual({ removed: 0, bytes: 0 })
    expect(await fs.readFile(current, 'utf8')).toBe('current')
    expect(await fs.readFile(legacy, 'utf8')).toBe('legacy')
  })

  it('counts bytes only once when multiple platforms sweep the same root', async () => {
    const first = new AttachmentStore({ root: tmpRoot })
    const second = new AttachmentStore({ root: tmpRoot })
    const file = await first.write(first.resolvePath('qq', 'sess-1', 'archive.part'), Buffer.from('expired'))
    const past = new Date(Date.now() - 25 * 60 * 60_000)
    await fs.utimes(file, past, past)
    const [a, b] = await Promise.all([first.gc(), second.gc()])
    expect(a.removed + b.removed).toBe(1)
    expect(a.bytes + b.bytes).toBe(7)
  })

  it('keeps a replacement published by a second process during a sweep', async () => {
    const store = new AttachmentStore({ root: tmpRoot })
    const target = store.resolvePath('feishu', 'sess-1', 'report.pdf')
    await fs.writeFile(target, 'old')
    const past = new Date(Date.now() - 25 * 60 * 60_000)
    await fs.utimes(target, past, past)
    let saved = ''
    const unlink = spyOn(fs, 'unlink').mockImplementationOnce(async file => {
      saved = runWriter(`
        await store.gc()
        const target = store.resolvePath('feishu', 'sess-1', 'report.pdf')
        writeFileSync(1, await store.write(target, Buffer.from('new')))
      `)
      fsSync.unlinkSync(file)
    })
    try {
      expect(await store.gc()).toEqual({ removed: 1, bytes: 3 })
      expect(await fs.readFile(saved, 'utf8')).toBe('new')
    } finally {
      unlink.mockRestore()
    }
  })

  it('resolvePath under heavy collision pressure returns unique paths', () => {
    const store = new AttachmentStore({ root: tmpRoot, retentionMs: 60_000 })
    // First create a file so subsequent resolves hit the collision branch
    const a = store.resolvePath('feishu', 'sess-1', 'race.png')
    fsSync.writeFileSync(a, 'first')
    // Collect 50 resolved paths in a tight loop — none should clash
    const seen = new Set<string>()
    for (let i = 0; i < 50; i++) {
      seen.add(store.resolvePath('feishu', 'sess-1', 'race.png'))
    }
    expect(seen.size).toBe(50)
    for (const p of seen) {
      expect(p).not.toBe(a)
    }
  })

  it('gc() cleans orphan .part files after a short grace period', async () => {
    const store = new AttachmentStore({ root: tmpRoot, retentionMs: 10_000, orphanGraceMs: 50 })
    // Interrupt a real writer so a normal attachment cannot masquerade as an orphan.
    const orphan = runWriter(`
      import { spyOn } from 'bun:test'
      import * as fs from 'node:fs/promises'
      const target = store.resolvePath('feishu', 'sess-1', 'image.png')
      spyOn(fs, 'writeFile').mockImplementationOnce(file => {
        writeFileSync(file, 'ORPHAN')
        writeFileSync(1, file)
        process.exit(0)
      })
      await store.write(target, Buffer.from('data'))
    `)
    expect(await fs.readFile(orphan, 'utf8')).toBe('ORPHAN')
    // Age the orphan so gc considers it stale
    const past = new Date(Date.now() - 1000)
    await fs.utimes(orphan, past, past)
    const result = await store.gc()
    expect(result.removed).toBeGreaterThanOrEqual(1)
    await expect(fs.access(orphan)).rejects.toThrow()
  })
})
