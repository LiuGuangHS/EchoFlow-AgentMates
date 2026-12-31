import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { ProviderService } from '../services/providerService.js'
import { handleModelsApi } from '../api/models.js'

const MODEL_MAPPING = {
  main: 'MiniMax-M3',
  haiku: 'MiniMax-M3',
  sonnet: 'MiniMax-M3',
  opus: 'MiniMax-M3',
}

describe('provider settings isolation', () => {
  let tmpDir: string
  let originalConfigDir: string | undefined
  let service: ProviderService

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-settings-isolation-'))
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = tmpDir
    service = new ProviderService()
  })

  afterEach(async () => {
    if (originalConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR
    } else {
      process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    }
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  async function readEchoFlowSettings(): Promise<Record<string, unknown>> {
    const raw = await fs.readFile(path.join(tmpDir, 'echoflow-code', 'settings.json'), 'utf-8')
    return JSON.parse(raw)
  }

  async function originalSettingsExists(): Promise<boolean> {
    try {
      await fs.access(path.join(tmpDir, 'settings.json'))
      return true
    } catch {
      return false
    }
  }

  async function addRelay(main: string) {
    return service.addProvider({
      name: 'Fixture', presetId: 'custom', baseUrl: 'https://relay.invalid', apiKey: 'fixture',
      models: { ...MODEL_MAPPING, main },
    })
  }

  async function currentModel(modelId?: string) {
    const url = new URL('http://fixture.invalid/api/models/current')
    const req = new Request(url, modelId ? { method: 'PUT', body: JSON.stringify({ modelId }) } : {})
    const res = await handleModelsApi(req, url, ['api', 'models', 'current'])
    expect(res.status).toBe(200)
    return res.json()
  }

  async function withFailedWrite(file: string, run: () => Promise<void>, beforeFailure?: () => Promise<unknown>) {
    const destination = path.join(tmpDir, file)
    const renameFile = fs.rename
    let concurrent: Promise<unknown> | undefined
    const fail = spyOn(fs, 'rename').mockImplementation(async (source, target) => {
      if (target === destination) {
        // Start the independent writer inside the failure window. It waits for
        // the pending receipt to be rolled back and the leases to be released.
        concurrent = beforeFailure?.()
        throw new Error('fixture write failed')
      }
      await renameFile(source, target)
    })
    try {
      await run()
      expect(fail.mock.calls.filter(([, to]) => to === destination)).toHaveLength(1)
    } finally {
      fail.mockRestore()
      await concurrent
    }
  }

  test('switching a saved provider replaces the previous explicit model and keeps the selected tier', async () => {
    const first = await addRelay('claude-a:1m')
    const second = await addRelay('vendor:family:0')
    await service.updateManagedSettings({ model: 'old', extra: { keep: true }, env: { EXTRA: 'keep' } })
    await service.activateProvider(first.id)
    expect(await readEchoFlowSettings()).toMatchObject({
      model: 'claude-a', modelContext: '1m', env: { ANTHROPIC_MODEL: 'claude-a:1m', CLAUDE_CODE_ATTRIBUTION_HEADER: '1' },
    })
    await service.activateProvider(second.id)
    const settings = await readEchoFlowSettings()
    expect(settings).toMatchObject({
      model: 'vendor:family:0', extra: { keep: true },
      env: { EXTRA: 'keep', ANTHROPIC_MODEL: 'vendor:family:0', CLAUDE_CODE_ATTRIBUTION_HEADER: '0' },
    })
    expect(settings).not.toHaveProperty('modelContext')
    expect(await currentModel()).toMatchObject({ model: { id: 'vendor:family:0' } })
    expect(await originalSettingsExists()).toBe(false)
  })

  test.each(['openai-official', 'grok-official', 'deepseek-account'])(
    'commits %s mapping, attribution and tier in one managed settings write', async id => {
      const models = { ...MODEL_MAPPING, main: 'vendor:family:1m' }
      await service.updateOfficialProviderModels(id, models)
      await service.updateManagedSettings({ other: true, env: { EXTRA: 'keep' } })
      const rename = spyOn(fs, 'rename')
      try {
        await service.activateProvider(id)
        const managed = path.join(tmpDir, 'echoflow-code', 'settings.json')
        expect(rename.mock.calls.filter(([, to]) => to === managed)).toHaveLength(1)
        expect(await readEchoFlowSettings()).toMatchObject({
          model: 'vendor:family', modelContext: '1m', other: true,
          env: { CLAUDE_CODE_ATTRIBUTION_HEADER: '0', EXTRA: 'keep' },
        })
        await service.updateOfficialProviderModels(id, { ...models, main: 'other[1m]' })
        const edited = await readEchoFlowSettings()
        expect(edited.model).toBe('other[1m]')
        expect(edited).not.toHaveProperty('modelContext')
        expect(rename.mock.calls.filter(([, to]) => to === managed)).toHaveLength(2)
      } finally {
        rename.mockRestore()
      }
    },
  )

  test('current model PUT preserves vendor colons and only splits the trailing context suffix', async () => {
    const provider = await addRelay('start')
    await service.activateProvider(provider.id)
    for (const id of ['vendor:tag:1m', 'vendor:tag:0', 'org/model:free', 'a:1m:beta', 'other[1m]']) {
      expect(await currentModel(id)).toEqual({ ok: true, model: id })
      const settings = await readEchoFlowSettings()
      if (id === 'vendor:tag:1m') {
        expect(settings).toMatchObject({ model: 'vendor:tag', modelContext: '1m' })
      } else {
        expect(settings.model).toBe(id)
        expect(settings).not.toHaveProperty('modelContext')
      }
      expect(await currentModel()).toMatchObject({ model: { id } })
    }
    await service.updateManagedSettings({ model: 'old', modelContext: 'tag:0' })
    expect(await currentModel()).toMatchObject({ model: { id: 'old:tag:0' } })
    await service.updateManagedSettings({ model: 'untouched', modelContext: 200000 })
    expect(await currentModel()).toMatchObject({ model: { id: 'untouched' } })
    expect((await readEchoFlowSettings()).modelContext).toBe(200000)
  })

  test('keeps an explicit managed account choice when only a secondary mapping changes', async () => {
    const id = 'openai-official'
    const mapping = await service.getOfficialProviderModels(id)
    await service.activateProvider(id)
    await currentModel('picked:1m')
    await service.updateOfficialProviderModels(id, { ...mapping, sonnet: 'new-secondary' })
    expect(await readEchoFlowSettings()).toMatchObject({
      model: 'picked', modelContext: '1m',
      env: { ANTHROPIC_MODEL: mapping.main, ANTHROPIC_DEFAULT_SONNET_MODEL: 'new-secondary' },
    })
  })

  test('preserves a Claude user pick across alias edits, including recovery after a failed write', async () => {
    const id = 'claude-official'
    const mapping = await service.getOfficialProviderModels(id)
    const file = path.join(tmpDir, 'settings.json')
    await fs.writeFile(file, JSON.stringify({ env: { OTHER: 'keep' }, future: { enabled: true } }))
    await currentModel('claude-picked:1m')
    const before = await fs.readFile(file, 'utf8')
    const edited = { ...mapping, main: ' ' + mapping.main + ' ', sonnet: 'claude-secondary' }
    await withFailedWrite('settings.json', async () => {
      await expect(service.updateOfficialProviderModels(id, edited)).rejects.toThrow('fixture write failed')
    })
    const reopened = new ProviderService()
    expect(await reopened.getOfficialProviderModels(id)).toEqual(mapping)
    expect(await fs.readFile(file, 'utf8')).toBe(before)
    await reopened.updateOfficialProviderModels(id, edited)
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({
      model: 'claude-picked', modelContext: '1m', future: { enabled: true },
      env: { OTHER: 'keep', ANTHROPIC_MODEL: mapping.main, ANTHROPIC_DEFAULT_SONNET_MODEL: edited.sonnet },
    })
  })

  test('selects the new Claude main and tier only on a main change or explicit activation', async () => {
    const id = 'claude-official'
    const mapping = { ...MODEL_MAPPING, main: 'claude-main:1m' }
    const read = async () => JSON.parse(await fs.readFile(path.join(tmpDir, 'settings.json'), 'utf8'))
    await service.updateOfficialProviderModels(id, mapping)
    expect(await read()).toMatchObject({ model: 'claude-main', modelContext: '1m', env: { ANTHROPIC_MODEL: mapping.main } })
    await currentModel('claude-picked')
    await service.updateOfficialProviderModels(id, { ...mapping, opus: 'claude-other' })
    expect((await read()).model).toBe('claude-picked')
    await service.activateOfficial()
    expect(await read()).toMatchObject({ model: 'claude-main', modelContext: '1m' })
    await service.updateOfficialProviderModels(id, { ...mapping, main: 'vendor:version:0' })
    const saved = await read()
    expect(saved.model).toBe('vendor:version:0')
    expect(saved).not.toHaveProperty('modelContext')
  })

  test('retains legacy user fields and follows the configured Claude main when the pick is empty', async () => {
    const id = 'claude-official'
    const mapping = await service.getOfficialProviderModels(id)
    const file = path.join(tmpDir, 'settings.json')
    await fs.writeFile(file, JSON.stringify({ model: '', modelContext: 'stale', theme: 'legacy' }))
    await service.updateOfficialProviderModels(id, { ...mapping, haiku: 'quick' })
    const saved = JSON.parse(await fs.readFile(file, 'utf8'))
    expect(saved).toMatchObject({ model: mapping.main, theme: 'legacy' })
    expect(saved).not.toHaveProperty('modelContext')
    await service.updateOfficialProviderModels(id, { ...mapping, main: 'claude-next' })
    expect(JSON.parse(await fs.readFile(file, 'utf8')).model).toBe('claude-next')
  })

  test('keeps a manual pick across unrelated edits until the saved main changes', async () => {
    const provider = await addRelay('default')
    await service.activateProvider(provider.id)
    await currentModel('claude-picked:1m')
    await service.updateProvider(provider.id, { models: { ...provider.models, opus: 'other' } })
    await service.updateProvider(provider.id, { notes: 'new' })
    expect(await readEchoFlowSettings()).toMatchObject({
      model: 'claude-picked', modelContext: '1m', env: { CLAUDE_CODE_ATTRIBUTION_HEADER: '1' },
    })
    await service.updateProvider(provider.id, { models: { ...provider.models, main: 'new-default' } })
    const settings = await readEchoFlowSettings()
    expect(settings).toMatchObject({ model: 'new-default', env: { CLAUDE_CODE_ATTRIBUTION_HEADER: '0' } })
    expect(settings).not.toHaveProperty('modelContext')
  })

  test.each(['settings.json', 'providers.json'])('recovers a failed switch on %s and permits an explicit retry', async file => {
    const a = await addRelay('old')
    const b = await addRelay('new:1m')
    await service.activateProvider(a.id)
    await currentModel('chosen')
    const previous = await readEchoFlowSettings()
    await withFailedWrite(path.join('echoflow-code', file), async () => {
      await expect(service.activateProvider(b.id)).rejects.toThrow('fixture write failed')
    })
    const reopened = new ProviderService()
    expect((await reopened.listProviders()).activeId).toBe(a.id)
    expect(await readEchoFlowSettings()).toEqual(previous)
    await reopened.activateProvider(b.id)
    expect((await reopened.listProviders()).activeId).toBe(b.id)
    expect(await readEchoFlowSettings()).toMatchObject({ model: 'new', modelContext: '1m' })
  })

  test('a failed managed write also restores the previous active mapping for a retry', async () => {
    const provider = await addRelay('initial')
    await service.activateProvider(provider.id)
    await currentModel('manual')
    const models = { ...provider.models, main: 'replacement' }
    await withFailedWrite('echoflow-code/settings.json', async () => {
      await expect(service.updateProvider(provider.id, { models })).rejects.toThrow('fixture write failed')
    })
    expect((await service.getProvider(provider.id)).models.main).toBe('initial')
    expect((await readEchoFlowSettings()).model).toBe('manual')
    await service.updateProvider(provider.id, { models })
    expect((await readEchoFlowSettings()).model).toBe('replacement')
  })

  test('recovers a failed switch without undoing an independent provider addition', async () => {
    const a = await addRelay('old')
    const b = await addRelay('new')
    await service.activateProvider(a.id)
    await withFailedWrite('echoflow-code/settings.json', async () => {
      await expect(service.activateProvider(b.id)).rejects.toThrow('fixture write failed')
    }, () => addRelay('independent'))
    const { providers, activeId } = await service.listProviders()
    expect(activeId).toBe(a.id)
    expect(providers.map(item => item.models.main)).toContain('independent')
  })

  test('restores managed env and selection if activating Claude fails to write user settings', async () => {
    const provider = await addRelay('main')
    await service.activateProvider(provider.id)
    await currentModel('manual')
    const before = await readEchoFlowSettings()
    await withFailedWrite('settings.json', async () => {
      await expect(service.activateOfficial()).rejects.toThrow('fixture write failed')
    }, () => service.updateManagedSettings({ env: { EXTRA: 'concurrent' } }))
    expect((await service.listProviders()).activeId).toBe(provider.id)
    expect(await readEchoFlowSettings()).toEqual({ ...before, env: { ...before.env as object, EXTRA: 'concurrent' } })
    expect(await originalSettingsExists()).toBe(false)
    await service.activateOfficial()
    expect((await service.listProviders()).activeId).toBeNull()
  })

  test.each([true, false])('rejects an external provider switch while staging a model pick (custom=%s)', async custom => {
    const provider = await addRelay('initial')
    if (custom) await service.activateProvider(provider.id)
    else await service.activateOfficial()
    const dir = path.join(tmpDir, 'echoflow-code')
    const index = path.join(dir, 'providers.json')
    const settings = path.join(custom ? dir : tmpDir, 'settings.json')
    const previous = await fs.readFile(settings)
    const saved = JSON.parse(await fs.readFile(index, 'utf8'))
    const external = JSON.stringify({ ...saved, activeId: custom ? null : provider.id })
    const writeFile = fs.writeFile
    const write = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      await writeFile(...args)
      if (String(args[0]).startsWith(settings + '.tmp.')) await writeFile(index, external)
    })
    try {
      const url = new URL('http://fixture.invalid/api/models/current')
      const put = new Request(url, { method: 'PUT', body: JSON.stringify({ modelId: 'stale-selection' }) })
      expect((await handleModelsApi(put, url, ['api', 'models', 'current'])).status).toBe(409)
    } finally {
      write.mockRestore()
    }
    expect(await fs.readFile(index, 'utf8')).toBe(external)
    expect(await fs.readFile(settings)).toEqual(previous)
    expect((await fs.readdir(path.dirname(settings))).filter(name => name.startsWith('settings.json.tmp.'))).toEqual([])
  })

  test('a rejected picker write preserves the current settings until an explicit retry', async () => {
    const provider = await addRelay('main')
    await service.activateProvider(provider.id)
    const previous = await readEchoFlowSettings()
    await withFailedWrite('echoflow-code/settings.json', async () => {
      const url = new URL('http://fixture.invalid/api/models/current')
      const put = new Request(url, { method: 'PUT', body: JSON.stringify({ modelId: 'retry' }) })
      expect((await handleModelsApi(put, url, ['api', 'models', 'current'])).status).toBe(500)
    })
    expect(await readEchoFlowSettings()).toEqual(previous)
    await currentModel('retry')
    expect((await readEchoFlowSettings()).model).toBe('retry')
  })

  test('publishes the selected provider last and carries forward independent imports and reorders', async () => {
    const first = await addRelay('first')
    const second = await addRelay('second')
    await service.activateProvider(first.id)
    const dir = path.join(tmpDir, 'echoflow-code')
    const renameFile = fs.rename
    const other = new ProviderService()
    let edits: Promise<void> | undefined
    const rename = spyOn(fs, 'rename').mockImplementation(async (source, target) => {
      if (target === path.join(dir, 'settings.json')) {
        const index = JSON.parse(await fs.readFile(path.join(dir, 'providers.json'), 'utf8'))
        expect(index.activeId).toBe(first.id)
        await expect(other.getManagedSettings()).rejects.toMatchObject({ statusCode: 409 })
        edits = addRelay('third').then(async third => {
          await other.reorderProviders([third.id, second.id, first.id])
        })
      }
      await renameFile(source, target)
    })
    try {
      await service.activateProvider(second.id)
    } finally {
      rename.mockRestore()
      await edits
    }
    const saved = await other.listProviders()
    expect(saved.providers.map(p => p.models.main)).toEqual(['third', 'second', 'first'])
    expect(saved.activeId).toBe(second.id)
    expect(await readEchoFlowSettings()).toMatchObject({ model: 'second', env: { ANTHROPIC_MODEL: 'second' } })
  })

  test('rejects an external index edit during a switch even if an independent import follows', async () => {
    const first = await addRelay('first')
    const second = await addRelay('second')
    await service.activateProvider(first.id)
    const dir = path.join(tmpDir, 'echoflow-code')
    const index = path.join(dir, 'providers.json')
    const managed = path.join(dir, 'settings.json')
    const previous = await fs.readFile(managed)
    const renameFile = fs.rename
    let addition: Promise<unknown> | undefined
    let replaced = false
    const rename = spyOn(fs, 'rename').mockImplementation(async (source, target) => {
      if (target === managed && !replaced) {
        replaced = true
        const data = JSON.parse(await fs.readFile(index, 'utf8'))
        await fs.writeFile(index, JSON.stringify({ ...data, external: true }))
        addition = addRelay('independent')
      }
      await renameFile(source, target)
    })
    try {
      await expect(service.activateProvider(second.id)).rejects.toMatchObject({ statusCode: 409 })
    } finally {
      rename.mockRestore()
      await addition
    }
    expect(JSON.parse(await fs.readFile(index, 'utf8'))).toMatchObject({ activeId: first.id, external: true })
    expect((await service.listProviders()).providers.map(p => p.models.main)).toContain('independent')
    expect(await fs.readFile(managed)).toEqual(previous)
  })

  test.each(['active selection', 'future schema', 'during rollback', 'malformed', 'duplicate key'])(
    'keeps the switch fenced when an outside writer changes the index %s',
    async edit => {
      const first = await addRelay('first')
      const second = await addRelay('second')
      await service.activateProvider(first.id)
      const dir = path.join(tmpDir, 'echoflow-code')
      const index = path.join(dir, 'providers.json')
      const managed = path.join(dir, 'settings.json')
      const original = await fs.readFile(index)
      const saved = JSON.parse(original.toString())
      let external = JSON.stringify({
        ...saved, external: true,
        ...(edit === 'future schema' ? { schemaVersion: 999 } : { activeId: null }),
      })
      if (edit === 'malformed') external = '{"schemaVersion":'
      if (edit === 'duplicate key') external = '{"activeId":null,' + original.toString().slice(1)
      const rename = fs.rename
      const write = fs.writeFile
      let published: Buffer<ArrayBuffer> | undefined
      const publication = spyOn(fs, 'rename').mockImplementation(async (source, target) => {
        if (target === index) throw new Error('fixture interrupted')
        await rename(source, target)
        if (target === managed && !published) {
          published = await fs.readFile(managed)
          if (edit !== 'during rollback') await write(index, external)
        }
      })
      const staging = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
        await write(...args)
        if (edit === 'during rollback' && published && String(args[0]).startsWith(managed + '.tmp.')) {
          await write(index, external)
        }
      })
      try {
        await expect(service.activateProvider(second.id)).rejects.toMatchObject({ statusCode: 409 })
      } finally {
        staging.mockRestore()
        publication.mockRestore()
      }
      expect(await fs.readFile(index, 'utf8')).toBe(external)
      if (!published) throw new Error('Expected managed settings to be published before the conflict')
      expect(await fs.readFile(managed)).toEqual(published)
      await expect(service.listProviders()).rejects.toMatchObject({ statusCode: 409 })
      expect(await fs.exists(index + '.pending')).toBe(true)
      await fs.writeFile(index, original)
      expect((await service.listProviders()).activeId).toBe(first.id)
      expect((await readEchoFlowSettings()).model).toBe('first')
      expect(await fs.exists(index + '.pending')).toBe(false)
    },
  )

  test('orders the picker and a provider switch across service instances', async () => {
    const first = await addRelay('first')
    const second = await addRelay('second')
    await service.activateProvider(first.id)
    const ready = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const renameFile = fs.rename
    const rename = spyOn(fs, 'rename').mockImplementation(async (source, target) => {
      if (target === path.join(tmpDir, 'echoflow-code', 'providers.json')) {
        ready.resolve()
        await release.promise
      }
      await renameFile(source, target)
    })
    const activation = service.activateProvider(second.id)
    try {
      await ready.promise
      const managed = path.join(tmpDir, 'echoflow-code', 'settings.json')
      const writes = () => rename.mock.calls.filter(([, to]) => to === managed).length
      expect(writes()).toBe(1)
      expect(await readEchoFlowSettings()).toMatchObject({ model: 'second', env: { ANTHROPIC_MODEL: 'second' } })
      const index = JSON.parse(await fs.readFile(path.join(tmpDir, 'echoflow-code', 'providers.json'), 'utf8'))
      expect(index.activeId).toBe(first.id)
      await expect(service.getManagedSettings()).rejects.toMatchObject({ statusCode: 409 })
      const choice = currentModel('explicit')
      await Bun.sleep(10)
      const earlyWrite = writes() !== 1
      release.resolve()
      await Promise.all([activation, choice])
      expect(earlyWrite).toBe(false)
      expect(writes()).toBe(2)
      expect((await service.listProviders()).activeId).toBe(second.id)
      expect(await readEchoFlowSettings()).toMatchObject({ model: 'explicit', env: { ANTHROPIC_MODEL: 'second' } })
    } finally {
      release.resolve()
      rename.mockRestore()
      await activation
    }
  })

  test('public cron history and task definitions use the default EchoFlow root without touching legacy sources', async () => {
    const child = Bun.spawn(['bun', '--no-env-file', '-e', `
      const fs = await import('node:fs/promises')
      const path = await import('node:path')
      const { getEchoFlowConfigDir } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../../utils/echoFlowConfigRoot.ts'))})
      const { CronService } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../services/cronService.ts'))})
      const { CronScheduler } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../services/cronScheduler.ts'))})
      const modern = getEchoFlowConfigDir()
      const legacy = path.join(process.env.HOME, '.claude')
      for (const [root, prefix] of [[modern, 'modern'], [legacy, 'legacy']]) {
        await fs.mkdir(root, { recursive: true })
        await fs.writeFile(path.join(root, 'scheduled_tasks_log.json'), JSON.stringify({ runs: [{ id: prefix + '-run', taskId: 'task', startedAt: '2026-01-01T00:00:00Z', status: 'success' }] }))
        await fs.writeFile(path.join(root, 'scheduled_tasks.json'), JSON.stringify({ tasks: [{ id: prefix + '-task', cron: '* * * * *', prompt: prefix, createdAt: 1 }] }))
      }
      const legacyTasks = await fs.readFile(path.join(legacy, 'scheduled_tasks.json'), 'utf8')
      const legacyRuns = await fs.readFile(path.join(legacy, 'scheduled_tasks_log.json'), 'utf8')
      const scheduler = new CronScheduler()
      const service = new CronService()
      const runs = await scheduler.getTaskRuns('task')
      const tasks = await service.listTasks()
      await service.createTask({ cron: '* * * * *', prompt: 'new-task' })
      console.log(JSON.stringify({ runs: runs.map(run => run.id), tasks: tasks.map(task => task.id), modernCount: JSON.parse(await fs.readFile(path.join(modern, 'scheduled_tasks.json'), 'utf8')).tasks.length, sourcesPreserved: legacyTasks === await fs.readFile(path.join(legacy, 'scheduled_tasks.json'), 'utf8') && legacyRuns === await fs.readFile(path.join(legacy, 'scheduled_tasks_log.json'), 'utf8') }))
    `], {
      env: { HOME: tmpDir, PATH: process.env.PATH, XDG_DATA_HOME: path.join(tmpDir, 'data') },
      stdout: 'pipe', stderr: 'pipe',
    })
    const output = await new Response(child.stdout).text()
    const stderr = await new Response(child.stderr).text()
    expect(await child.exited, stderr).toBe(0)
    expect(JSON.parse(output)).toEqual({ runs: ['modern-run'], tasks: ['modern-task'], modernCount: 2, sourcesPreserved: true })
  })

  test('startup lock recovery deletes only the default EchoFlow lock and retains the legacy sentinel', async () => {
    const child = Bun.spawn(['bun', '--no-env-file', '-e', `
      const fs = await import('node:fs/promises')
      const path = await import('node:path')
      const { getEchoFlowConfigDir } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../../utils/echoFlowConfigRoot.ts'))})
      const { ConversationService } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../services/conversationService.ts'))})
      const modern = path.join(getEchoFlowConfigDir(), '.lock', 'session-fixture')
      const legacy = path.join(process.env.HOME, '.claude', '.lock', 'session-fixture')
      for (const file of [modern, legacy]) {
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(file, file === modern ? 'modern-lock' : 'legacy-lock')
      }
      const service = new ConversationService()
      const clear = service.clearStaleLock.bind(service)
      const attempts = []
      service.clearStaleLock = id => { const cleared = clear(id); attempts.push(cleared); return cleared }
      let code
      try {
        await service.startSession('session-fixture', process.env.HOME, 'ws://127.0.0.1:1/sdk/fixture?token=fake-token')
      } catch (error) { code = error.code }
      await service.stopAllSessionsAndWait(1000)
      const { diagnosticsService } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../services/diagnosticsService.ts'))})
      await diagnosticsService.drainForMigration()
      console.log(JSON.stringify({ attempts, code, modernExists: await fs.exists(modern), legacy: await fs.readFile(legacy, 'utf8').catch(() => null) }))
    `], {
      env: {
        HOME: tmpDir, PATH: process.env.PATH, XDG_DATA_HOME: path.join(tmpDir, 'data'),
        ECHOFLOW_DISABLE_TERMINAL_SHELL_ENV: '1',
        CLAUDE_CLI_PATH: path.resolve(import.meta.dir, 'fixtures/mock-startup-exit-cli.ts'),
      },
      stdout: 'pipe', stderr: 'pipe',
    })
    const output = await new Response(child.stdout).text()
    const stderr = await new Response(child.stderr).text()
    expect(await child.exited, stderr).toBe(0)
    const result = JSON.parse(output.trim().split('\n').at(-1)!)
    expect(result).toEqual({ attempts: [true, false], code: 'CLI_START_FAILED', modernExists: false, legacy: 'legacy-lock' })
  })

  test('provider and CLI agree on the platform default root without CLAUDE_CONFIG_DIR', async () => {
    const child = Bun.spawn(['bun', '--no-env-file', '-e', `
      const { ProviderService } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../services/providerService.ts'))})
      const { getEchoFlowConfigDir, getEchoFlowInternalDir } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../../utils/echoFlowConfigRoot.ts'))})
      const { applySafeConfigEnvironmentVariables } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../../utils/managedEnv.ts'))})
      const { enableConfigs } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../../utils/config.ts'))})
      enableConfigs()
      const service = new ProviderService()
      const provider = await service.addProvider({ presetId: 'custom', name: 'Default root', apiKey: 'fake-default-token', baseUrl: 'http://127.0.0.1:9', models: ${JSON.stringify(MODEL_MAPPING)} })
      await service.activateProvider(provider.id)
      applySafeConfigEnvironmentVariables()
      console.log(JSON.stringify({ root: getEchoFlowConfigDir(), internal: getEchoFlowInternalDir(), token: process.env.ANTHROPIC_AUTH_TOKEN, activeId: (await service.listProviders()).activeId, id: provider.id }))
    `], {
      env: { HOME: tmpDir, PATH: process.env.PATH, XDG_DATA_HOME: path.join(tmpDir, 'data') },
      stdout: 'pipe', stderr: 'pipe',
    })
    const output = await new Response(child.stdout).text()
    const stderr = await new Response(child.stderr).text()
    expect(await child.exited, stderr).toBe(0)
    const result = JSON.parse(output)
    expect(result.root).toBe(path.join(tmpDir, 'data', 'echoflow-code'))
    expect(result.internal).toBe(path.join(result.root, 'echoflow-code'))
    expect(result.token).toBe('fake-default-token')
    expect(result.activeId).toBe(result.id)
  })

  test('activation reaches the CLI environment and loopback request through the EchoFlow index', async () => {
    const { mergeActiveProviderManagedEnv } = await import('../services/providerRuntimeEnv.js')
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch(request) {
        return Response.json({ authorization: request.headers.get('authorization') })
      },
    })
    try {
      const provider = await service.addProvider({
        presetId: 'custom', name: 'Loopback', apiKey: 'fake-loopback-token',
        baseUrl: server.url.origin, models: MODEL_MAPPING,
      })
      await service.activateProvider(provider.id)
      const index = JSON.parse(await fs.readFile(path.join(tmpDir, 'echoflow-code', 'providers.json'), 'utf8'))
      expect(index.activeId).toBe(provider.id)
      const settings = JSON.parse(await fs.readFile(path.join(tmpDir, 'echoflow-code', 'settings.json'), 'utf8'))
      const env = mergeActiveProviderManagedEnv(settings.env, tmpDir)
      expect(env.ANTHROPIC_MODEL).toBe(MODEL_MAPPING.main)
      const cli = Bun.spawn(['bun', '--no-env-file', '-e', `
        const { applySafeConfigEnvironmentVariables, applyConfigEnvironmentVariables } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../../utils/managedEnv.ts'))})
        const { enableConfigs } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../../utils/config.ts'))})
        enableConfigs()
        applySafeConfigEnvironmentVariables()
        applyConfigEnvironmentVariables()
        const response = await fetch(process.env.ANTHROPIC_BASE_URL, {
          headers: { authorization: 'Bearer ' + process.env.ANTHROPIC_AUTH_TOKEN },
        })
        console.log(JSON.stringify({ model: process.env.ANTHROPIC_MODEL, response: await response.json() }))
      `], {
        env: { HOME: tmpDir, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: tmpDir },
        stdout: 'pipe', stderr: 'pipe',
      })
      const output = await new Response(cli.stdout).text()
      const stderr = await new Response(cli.stderr).text()
      expect(await cli.exited, stderr).toBe(0)
      expect(JSON.parse(output)).toEqual({ model: MODEL_MAPPING.main, response: { authorization: 'Bearer fake-loopback-token' } })
      const { CronScheduler } = await import('../services/cronScheduler.js')
      const { ConversationService } = await import('../services/conversationService.js')
      for (const prototype of [CronScheduler.prototype, ConversationService.prototype]) {
        const reader = prototype as unknown as {
          shouldStripInheritedProviderEnv(): boolean
          shouldMarkManagedOAuth(): boolean
          getConfigDir(): string
        }
        expect(reader.shouldStripInheritedProviderEnv()).toBe(true)
        expect(reader.shouldMarkManagedOAuth()).toBe(false)
      }
      expect(await originalSettingsExists()).toBe(false)
      await service.activateOfficial()
      const cleared = JSON.parse(await fs.readFile(path.join(tmpDir, 'echoflow-code', 'settings.json'), 'utf8'))
      expect(mergeActiveProviderManagedEnv(cleared.env ?? {}, tmpDir).ANTHROPIC_AUTH_TOKEN).toBeUndefined()
      for (const prototype of [CronScheduler.prototype, ConversationService.prototype]) {
        const reader = prototype as unknown as { shouldMarkManagedOAuth(): boolean }
        expect(reader.shouldMarkManagedOAuth()).toBe(true)
      }
      expect(await fs.exists(path.join(tmpDir, 'cc-haha'))).toBe(false)
    } finally {
      server.stop(true)
    }
  })

  test('activating a provider writes only echoflow-code/settings.json', async () => {
    const minimax = await service.addProvider({
      presetId: 'minimax',
      name: 'MiniMax',
      baseUrl: 'https://api.minimaxi.com/anthropic',
      apiKey: 'sk-fake-test-key-for-testing-only',
      models: MODEL_MAPPING,
      notes: 'MiniMax official Anthropic-compatible endpoint',
    })

    await service.activateProvider(minimax.id)

    const settings = await readEchoFlowSettings()
    const env = settings.env as Record<string, string>
    expect(env.ANTHROPIC_BASE_URL).toBe('https://api.minimaxi.com/anthropic')
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-fake-test-key-for-testing-only')
    expect(env.ANTHROPIC_API_KEY).toBe('')
    expect(env.ANTHROPIC_MODEL).toBe('MiniMax-M3')
    expect(JSON.parse(env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS)).toMatchObject({
      'MiniMax-M3': 1000000,
      'MiniMax-M2.7': 204800,
      'MiniMax-M2.7-highspeed': 204800,
    })
    expect(await originalSettingsExists()).toBe(false)
  })

  test('switching providers replaces managed env without creating settings.json', async () => {
    const minimax = await service.addProvider({
      presetId: 'minimax',
      name: 'MiniMax',
      baseUrl: 'https://api.minimaxi.com/anthropic',
      apiKey: 'sk-api-test-minimax',
      models: MODEL_MAPPING,
    })
    const relay = await service.addProvider({
      presetId: 'custom',
      name: 'Relay',
      baseUrl: 'https://api.jiekou.ai/anthropic',
      apiKey: 'sk-fake-test-key-for-testing-only',
      models: {
        main: 'claude-opus-4-7',
        haiku: 'claude-haiku-4-5',
        sonnet: 'claude-sonnet-4-6',
        opus: 'claude-opus-4-7',
      },
    })

    await service.activateProvider(minimax.id)
    let settings = await readEchoFlowSettings()
    let env = settings.env as Record<string, string>
    expect(env.ANTHROPIC_BASE_URL).toBe('https://api.minimaxi.com/anthropic')
    expect(JSON.parse(env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS)).toMatchObject({
      'MiniMax-M3': 1000000,
      'MiniMax-M2.7': 204800,
      'MiniMax-M2.7-highspeed': 204800,
    })

    await service.activateProvider(relay.id)
    settings = await readEchoFlowSettings()
    env = settings.env as Record<string, string>
    expect(env.ANTHROPIC_BASE_URL).toBe('https://api.jiekou.ai/anthropic')
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-fake-test-key-for-testing-only')
    expect(env.ANTHROPIC_API_KEY).toBe('')
    expect(env.ANTHROPIC_MODEL).toBe('claude-opus-4-7')
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined()

    const list = await service.listProviders()
    expect(list.activeId).toBe(relay.id)
    expect(await originalSettingsExists()).toBe(false)
  })

  test('activation preserves unrelated EchoFlow settings and env', async () => {
    await fs.mkdir(path.join(tmpDir, 'echoflow-code'), { recursive: true })
    await fs.writeFile(
      path.join(tmpDir, 'echoflow-code', 'settings.json'),
      JSON.stringify({
        customField: 'should_be_preserved',
        env: {
          EXISTING_VAR: 'should_be_preserved',
        },
      }, null, 2),
    )

    const provider = await service.addProvider({
      presetId: 'custom',
      name: 'Relay',
      baseUrl: 'https://api.jiekou.ai/anthropic',
      apiKey: 'sk_test',
      models: {
        main: 'claude-opus-4-7',
        haiku: 'claude-haiku-4-5',
        sonnet: 'claude-sonnet-4-6',
        opus: 'claude-opus-4-7',
      },
    })
    await service.activateProvider(provider.id)

    const settings = await readEchoFlowSettings()
    const env = settings.env as Record<string, string>
    expect(env.ANTHROPIC_BASE_URL).toBe('https://api.jiekou.ai/anthropic')
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk_test')
    expect(env.ANTHROPIC_API_KEY).toBe('')
    expect(settings.customField).toBe('should_be_preserved')
    expect(env.EXISTING_VAR).toBe('should_be_preserved')
  })

  test('activateOfficial removes only provider-managed env', async () => {
    await fs.mkdir(path.join(tmpDir, 'echoflow-code'), { recursive: true })
    await fs.writeFile(
      path.join(tmpDir, 'echoflow-code', 'settings.json'),
      JSON.stringify({ env: { EXISTING_VAR: 'keep-me' } }, null, 2),
    )
    const provider = await service.addProvider({
      presetId: 'minimax',
      name: 'MiniMax',
      baseUrl: 'https://api.minimaxi.com/anthropic',
      apiKey: 'sk-test',
      models: MODEL_MAPPING,
    })

    await service.activateProvider(provider.id)
    await service.activateOfficial()

    const settings = await readEchoFlowSettings()
    const env = settings.env as Record<string, string> | undefined
    expect(env?.ANTHROPIC_BASE_URL).toBeUndefined()
    expect(env?.ANTHROPIC_API_KEY).toBeUndefined()
    expect(env?.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
    expect(env?.ANTHROPIC_MODEL).toBeUndefined()
    expect(env?.EXISTING_VAR).toBe('keep-me')
  })

  test('providers.json and echoflow-code/settings.json stay isolated from Claude settings.json', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'settings.json'),
      JSON.stringify({
        effortLevel: 'high',
        env: {
          ANTHROPIC_BASE_URL: 'https://original-claude-code.api.com',
          ANTHROPIC_API_KEY: 'original-key',
        },
      }, null, 2),
    )

    const provider = await service.addProvider({
      presetId: 'minimax',
      name: 'MiniMax',
      baseUrl: 'https://api.minimaxi.com/anthropic',
      apiKey: 'sk-haha-key',
      models: MODEL_MAPPING,
    })
    await service.activateProvider(provider.id)

    const original = JSON.parse(await fs.readFile(path.join(tmpDir, 'settings.json'), 'utf-8'))
    expect(original.env.ANTHROPIC_BASE_URL).toBe('https://original-claude-code.api.com')
    expect(original.env.ANTHROPIC_API_KEY).toBe('original-key')
    expect(original.effortLevel).toBe('high')

    const haha = await readEchoFlowSettings()
    const env = haha.env as Record<string, string>
    expect(env.ANTHROPIC_BASE_URL).toBe('https://api.minimaxi.com/anthropic')
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-haha-key')
    expect(env.ANTHROPIC_API_KEY).toBe('')
  })
})
