import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as syncFs from 'node:fs'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { publishJsonFile, withJsonFileLease } from '../../../server/services/recoverableJsonFile.js'
import { getEchoFlowInternalDir } from '../../echoFlowConfigRoot.js'
import * as gitignore from '../../git/gitignore.js'
import { safeParseJSON } from '../../json.js'
import { consumeInternalWrite } from '../internalWrites.js'
import { getSettingsForSource, updateSettingsForSource } from '../settings.js'
import { resetSettingsCache } from '../settingsCache.js'

describe('CLI settings writeback', () => {
  let root: string
  let file: string
  const previousRoot = process.env.CLAUDE_CONFIG_DIR

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-writeback-'))
    process.env.CLAUDE_CONFIG_DIR = root
    file = path.join(root, 'settings.json')
    resetSettingsCache()
  })

  afterEach(async () => {
    resetSettingsCache()
    if (previousRoot === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousRoot
    await fs.rm(root, { recursive: true, force: true })
  })

  it('applies the effort patch to the latest server publication after a cached read', async () => {
    const before = Buffer.from('{"model":"previous","env":{"OLD":"1"}}')
    await fs.writeFile(file, before)
    expect(getSettingsForSource('userSettings')?.model).toBe('previous')
    const published = {
      model: 'current', env: { ANTHROPIC_MODEL: 'current', OTHER: 'retain' },
      permissions: { allow: ['Read'], future: { keep: true } }, extension: 'keep',
    }
    // Publish through the server writer without invalidating this CLI's caches.
    await withJsonFileLease(file, () => publishJsonFile(file, before, published))
    expect(updateSettingsForSource('userSettings', { effortLevel: 'high' }).error).toBeNull()
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ ...published, effortLevel: 'high' })
    expect(getSettingsForSource('userSettings')?.model).toBe('current')
    expect(updateSettingsForSource('userSettings', { effortLevel: undefined }).error).toBeNull()
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual(published)
  })

  it('edits the latest private settings snapshot under the writer lease', async () => {
    await fs.writeFile(file, '{"model":"cached"}')
    const cached = getSettingsForSource('userSettings')
    await fs.writeFile(file, '{"model":"current","future":{"id":9007199254740993}}')
    const result = updateSettingsForSource('userSettings', current => {
      expect(syncFs.existsSync(file + '.lock')).toBe(true)
      expect(current.model).toBe('current')
      current.model = 'edited'
      return true
    })
    expect(result.error).toBeNull()
    expect(cached?.model).toBe('cached')
    expect(getSettingsForSource('userSettings')?.model).toBe('edited')
    expect(await fs.readFile(file, 'utf8')).toContain('9007199254740993')
    expect(consumeInternalWrite(file, 10_000)).toBe(true)
  })

  it('discards a declined local edit without publishing, invalidating caches or updating gitignore', async () => {
    const local = path.join(root, '.claude', 'settings.local.json')
    const original = '{"model":"keep"}'
    await fs.mkdir(path.dirname(local))
    await fs.writeFile(local, original)
    await fs.writeFile(file, original)
    const cached = getSettingsForSource('userSettings')
    using ignore = spyOn(gitignore, 'addFileGlobRuleToGitignore').mockResolvedValue(undefined)
    const result = updateSettingsForSource('localSettings', current => {
      current.model = 'discard'
      return false
    }, root)
    expect(result.error).toBeNull()
    expect(await fs.readFile(local, 'utf8')).toBe(original)
    expect(getSettingsForSource('userSettings')).toBe(cached)
    expect(cached?.model).toBe('keep')
    expect(consumeInternalWrite(local, 10_000)).toBe(false)
    expect(ignore).not.toHaveBeenCalled()
    expect(await fs.readdir(path.dirname(local))).toEqual(['settings.local.json'])
  })

  it('declines the update while the server owns the settings lease', async () => {
    const before = '{"model":"keep"}'
    await fs.writeFile(file, before)
    await withJsonFileLease(file, async () => {
      expect(updateSettingsForSource('userSettings', { effortLevel: 'high' }).error).toBeInstanceOf(Error)
      expect(await fs.readFile(file, 'utf8')).toBe(before)
    })
    expect(updateSettingsForSource('userSettings', { effortLevel: 'high' }).error).toBeNull()
    expect(await fs.readdir(root)).toEqual(['settings.json'])
  })

  it('preserves pending provider recovery bytes even without a live writer', async () => {
    const before = '{"model":"pending"}'
    const dir = getEchoFlowInternalDir(root)
    await fs.mkdir(dir)
    await fs.writeFile(path.join(dir, 'providers.json.pending'), '{}')
    await fs.writeFile(file, before)
    expect(updateSettingsForSource('userSettings', { effortLevel: 'high' }).error).toBeInstanceOf(Error)
    expect(await fs.readFile(file, 'utf8')).toBe(before)
    expect(await fs.readFile(path.join(dir, 'providers.json.pending'), 'utf8')).toBe('{}')
  })

  it('keeps project and local patches independent of a pending user transaction', async () => {
    const pending = path.join(getEchoFlowInternalDir(root), 'providers.json.pending')
    await fs.mkdir(path.dirname(pending))
    await fs.writeFile(pending, '{}')
    const project = path.join(root, 'project')
    const dir = path.join(project, '.claude')
    await fs.mkdir(dir, { recursive: true })
    const projectFile = path.join(dir, 'settings.json')
    const localFile = path.join(dir, 'settings.local.json')
    const original = { model: 'old', extension: { keep: true } }
    await fs.writeFile(projectFile, JSON.stringify(original))
    using ignore = spyOn(gitignore, 'addFileGlobRuleToGitignore').mockResolvedValue(undefined)

    expect(updateSettingsForSource('projectSettings', { model: 'new' }, project).error).toBeNull()
    expect(updateSettingsForSource('localSettings', { model: 'local' }, project).error).toBeNull()
    expect(JSON.parse(await fs.readFile(projectFile, 'utf8'))).toEqual({ ...original, model: 'new' })
    expect(JSON.parse(await fs.readFile(localFile, 'utf8'))).toEqual({ model: 'local' })
    expect(ignore).toHaveBeenCalledWith(path.join('.claude', 'settings.local.json'), project)
    expect(await fs.exists(file)).toBe(false)
    expect(await fs.readFile(pending, 'utf8')).toBe('{}')
  })

  it('rejects a newly malformed file without mutating the cached settings or marking a write', async () => {
    await fs.writeFile(file, '{"model":"previous"}')
    const previous = getSettingsForSource('userSettings')
    expect(previous?.model).toBe('previous')
    await fs.writeFile(file, '{"model":')
    const result = updateSettingsForSource('userSettings', { model: 'new' })
    expect(result.error?.message).toBe(`Invalid JSON syntax in settings file at ${file}`)
    expect(await fs.readFile(file, 'utf8')).toBe('{"model":')
    expect(getSettingsForSource('userSettings')).toBe(previous)
    expect(previous?.model).toBe('previous')
    expect(consumeInternalWrite(file, 10_000)).toBe(false)
  })

  it('leaves damaged UTF-8 and non-object settings intact', async () => {
    for (const before of [Buffer.from('{"model":"\xff"}', 'latin1'), Buffer.from('[]')]) {
      await fs.writeFile(file, before)
      expect(updateSettingsForSource('userSettings', { effortLevel: 'high' }).error).toBeInstanceOf(Error)
      expect(await fs.readFile(file)).toEqual(before)
    }
  })

  it('retains precise numeric extensions without restoring explicitly edited settings', async () => {
    const original = '{"future":{"id":9007199254740993,"ratio":0.10000000000000001},"maxConcurrentSubagents":4}'
    await fs.writeFile(file, original)
    expect(updateSettingsForSource('userSettings', { maxConcurrentSubagents: 6 }).error).toBeNull()
    const saved = await fs.readFile(file, 'utf8')
    expect(saved).toContain('9007199254740993')
    expect(saved).toContain('0.10000000000000001')
    expect(JSON.parse(saved).maxConcurrentSubagents).toBe(6)
  })

  it('refuses duplicate settings keys even when one key uses a Unicode escape', async () => {
    const original = '{"permissions":{"allow":["Read"],"\\u0061llow":["Write"]}}'
    await fs.writeFile(file, original)
    expect(updateSettingsForSource('userSettings', { effortLevel: 'high' }).error).toBeInstanceOf(Error)
    expect(await fs.readFile(file, 'utf8')).toBe(original)
  })

  it('refuses an ambiguous rounded version without rewriting the original', async () => {
    const original = '{"schemaVersion":1.0000000000000001,"model":"keep"}'
    await fs.writeFile(file, original)
    expect(updateSettingsForSource('userSettings', { effortLevel: 'high' }).error).toBeInstanceOf(Error)
    expect(await fs.readFile(file, 'utf8')).toBe(original)
  })

  it('keeps precise extension rows separate when an unknown array repeats its display ID', async () => {
    const original = '{"extra":[{"id":"same","value":9007199254740995},{"id":"same","value":9007199254740997}]}'
    await fs.writeFile(file, original)
    expect(updateSettingsForSource('userSettings', { effortLevel: 'high' }).error).toBeNull()
    const saved = await fs.readFile(file, 'utf8')
    expect(saved.replace(/\s/g, '')).toContain(original.slice(1, -1))
  })

  it('preserves legacy encoded settings, file mode and relative symlinks', async () => {
    const linked = process.platform !== 'win32'
    const target = linked ? path.join(root, 'shared.json') : file
    if (linked) await fs.symlink(path.basename(target), file)
    const original = { env: { LABEL: '保留' }, permissions: { allow: ['Read', 'Write'], future: true } }
    for (const encoding of ['utf8', 'utf16le'] as const) {
      await fs.writeFile(target, '\uFEFF' + JSON.stringify(original), { encoding, mode: 0o640 })
      const mode = (await fs.stat(target)).mode
      expect(updateSettingsForSource('userSettings', { permissions: { allow: ['Read'] } }).error).toBeNull()
      expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual({
        env: original.env, permissions: { allow: ['Read'], future: true },
      })
      expect((await fs.stat(target)).mode).toBe(mode)
      if (linked) expect(await fs.readlink(file)).toBe(path.basename(target))
    }
  })

  it.skipIf(process.platform === 'win32')('publishes through a settings symlink chain in the final target directory', async () => {
    const dir = path.join(root, 'shared')
    const target = path.join(dir, 'real.json')
    const alias = path.join(root, 'alias')
    await fs.mkdir(dir)
    await fs.writeFile(target, '{"extension":true}', { mode: 0o640 })
    const mode = (await fs.stat(target)).mode
    await fs.symlink('shared/real.json', alias)
    await fs.symlink('alias', file)
    using stage = spyOn(syncFs, 'writeFileSync')

    expect(updateSettingsForSource('userSettings', { model: 'new' }).error).toBeNull()
    expect((await fs.lstat(alias)).isSymbolicLink()).toBe(true)
    expect(await fs.readlink(alias)).toBe('shared/real.json')
    expect(await fs.readlink(file)).toBe('alias')
    expect(path.dirname(String(stage.mock.calls[0]?.[0]))).toBe(await fs.realpath(dir))
    expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual({ extension: true, model: 'new' })
    expect((await fs.stat(target)).mode).toBe(mode)
  })

  it.skipIf(process.platform === 'win32')('creates a missing target through a relative settings symlink', async () => {
    const dir = path.join(root, 'shared')
    await fs.mkdir(dir)
    await fs.symlink('shared/new.json', file)

    expect(updateSettingsForSource('userSettings', { model: 'new' }).error).toBeNull()
    expect(await fs.readlink(file)).toBe('shared/new.json')
    expect(JSON.parse(await fs.readFile(path.join(dir, 'new.json'), 'utf8'))).toEqual({ model: 'new' })
  })

  it.skipIf(process.platform === 'win32')('preserves the intermediate alias of a dangling settings symlink chain', async () => {
    const alias = path.join(root, 'alias')
    await fs.symlink('missing.json', alias)
    await fs.symlink('alias', file)

    expect(updateSettingsForSource('userSettings', { model: 'new' }).error).toBeInstanceOf(Error)
    expect(await fs.readlink(file)).toBe('alias')
    expect(await fs.readlink(alias)).toBe('missing.json')
    expect(await fs.exists(path.join(root, 'missing.json'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('aborts when a settings symlink chain switches to an identical file during staging', async () => {
    const alias = path.join(root, 'alias')
    const original = '{"model":"original"}'
    const first = path.join(root, 'first.json')
    const second = path.join(root, 'second.json')
    await fs.writeFile(first, original)
    await fs.writeFile(second, original)
    await fs.symlink('first.json', alias)
    await fs.symlink('alias', file)
    const write = syncFs.writeFileSync
    using stage = spyOn(syncFs, 'writeFileSync').mockImplementationOnce((target, data, options) => {
      write(target, data, options)
      syncFs.unlinkSync(alias)
      syncFs.symlinkSync('second.json', alias)
    })

    const result = updateSettingsForSource('userSettings', { model: 'new' })
    expect(stage).toHaveBeenCalled()
    expect(result.error).toBeInstanceOf(Error)
    expect(await fs.readlink(file)).toBe('alias')
    expect(await fs.readlink(alias)).toBe('second.json')
    expect(await fs.readFile(first, 'utf8')).toBe(original)
    expect(await fs.readFile(second, 'utf8')).toBe(original)
    expect((await fs.readdir(root)).filter(name => name.includes('.tmp.'))).toEqual([])
  })

  it.each(['file', 'lease', 'pending receipt'])('aborts when another writer replaces the %s during staging', async replaced => {
    const original = '{"model":"original"}'
    const newer = '{"model":"newer","unknown":true}'
    const lock = file + '.lock'
    const pending = path.join(getEchoFlowInternalDir(root), 'providers.json.pending')
    await fs.writeFile(file, original)
    const write = syncFs.writeFileSync
    const stage = spyOn(syncFs, 'writeFileSync').mockImplementationOnce((target, data, options) => {
      write(target, data, options)
      if (replaced === 'file') write(file, newer)
      else if (replaced === 'pending receipt') {
        syncFs.mkdirSync(path.dirname(pending))
        write(pending, '{}')
      } else {
        if (syncFs.existsSync(lock)) syncFs.renameSync(lock, lock + '.retired')
        syncFs.mkdirSync(lock)
      }
    })
    try {
      const result = updateSettingsForSource('userSettings', { effortLevel: 'high' })
      expect(stage).toHaveBeenCalled()
      if (replaced === 'pending receipt') expect(await fs.readFile(pending, 'utf8')).toBe('{}')
      expect(result.error).toBeInstanceOf(Error)
      expect(await fs.readFile(file, 'utf8')).toBe(replaced === 'file' ? newer : original)
      expect(consumeInternalWrite(file, 10_000)).toBe(false)
      expect(await fs.exists(lock)).toBe(replaced === 'lease')
      expect((await fs.readdir(root)).filter(name => name.includes('.tmp.'))).toEqual([])
    } finally { stage.mockRestore() }
  })
})

// Merging a patch mutates the raw parse in place. It must never come from
// the shared safeParseJSON cache, even when schema validation would fail.
describe('updateSettingsForSource raw fallback', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'settings-raw-fallback-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('never poisons parses of byte-identical settings content (GH #1126 family)', async () => {
    const projectRoot = path.join(tmpDir, 'project')
    const settingsDir = path.join(projectRoot, '.claude')
    await fs.mkdir(settingsDir, { recursive: true })

    // Valid JSON that fails schema validation (hooks must be an object).
    const content = JSON.stringify({ hooks: 123, env: { FOO: '1' } })
    const settingsPath = path.join(settingsDir, 'settings.json')
    await fs.writeFile(settingsPath, content)

    // Warm the shared parse cache with this exact string, as any earlier
    // settings read would.
    safeParseJSON(content, false)

    const { error } = updateSettingsForSource('projectSettings', { model: 'haiku' }, projectRoot)
    expect(error).toBeNull()

    // The merge must have landed on disk…
    const onDisk = JSON.parse(await fs.readFile(settingsPath, 'utf8'))
    expect(onDisk.model).toBe('haiku')
    expect(onDisk.env).toEqual({ FOO: '1' })

    // …while a byte-identical file elsewhere still parses to its own content,
    // without the merged-in fields bleeding through the cache.
    const again = safeParseJSON(content, false) as Record<string, unknown>
    expect(again.model).toBeUndefined()
    expect(again).toEqual({ hooks: 123, env: { FOO: '1' } })
  })
})
