import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RemoteSkillTransfer } from '../../../desktop/electron/services/remoteSkillTransfer.js'
import { createRemoteHostApi } from '../api/remoteHost.js'
import { REMOTE_HOST_HEADER, REMOTE_PROTOCOL_HEADER } from './remoteHostProtocol.js'
import { exportSkillBundle, recoverInterruptedSkillPublishes } from './remoteHostSkillSync.js'
import { applyRemoteSync, exportRemoteSync } from './remoteHostSync.js'

const signal = new AbortController().signal
const originalConfig = process.env.CLAUDE_CONFIG_DIR
const originalToken = process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN
let home: string
let source: string
let target: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'skill-sync-'))
  process.env.CLAUDE_CONFIG_DIR = home
  process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = 'fixture-local'
  source = join(home, 'skills', 'example')
  target = join(home, 'remote', 'skills', 'example')
  mkdirSync(join(source, 'scripts'), { recursive: true })
  writeFileSync(join(source, 'SKILL.md'), '# Example')
  writeFileSync(join(source, 'scripts', 'run'), '#!/bin/sh\necho fixture\n', { mode: 0o700 })
})

afterEach(() => {
  if (originalConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfig
  if (originalToken === undefined) delete process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN
  else process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = originalToken
  rmSync(home, { recursive: true, force: true })
})

test('verifies only the requested hidden skill on preview, without disclosing its contents or replaying writes', async () => {
  const content = '---\nuser-invocable: false\n---\nprivate fixture'
  const item = { kind: 'skill', name: 'hidden', data: content }
  const digest = createHash('sha256').update(content).digest('hex')
  const check = { ...item, data: { action: 'verify', digest } }
  const verify = () => applyRemoteSync(false, check, signal, signal)
  const folder = join(home, 'skills', item.name)
  const file = join(folder, 'SKILL.md')
  expect(await applyRemoteSync(false, check, signal)).toEqual({ status: 'unsupported' })
  expect(await applyRemoteSync(true, check, signal, signal)).toEqual({ status: 'unsupported' })
  expect(await applyRemoteSync(false, { ...check, name: '../hidden' }, signal, signal)).toEqual({ status: 'unsupported' })
  expect(await applyRemoteSync(false, { ...check, data: { ...check.data, replace: digest } }, signal, signal)).toEqual({ status: 'unsupported' })
  expect(await verify()).toEqual({ status: 'missing' })
  expect(existsSync(folder)).toBe(false)
  expect(await applyRemoteSync(true, item, signal, signal)).toEqual({ status: 'added' })
  expect(await verify()).toEqual({ status: 'matched' })
  expect(await applyRemoteSync(false, check, signal, AbortSignal.abort())).toEqual({ status: 'unsupported' })
  await expect(applyRemoteSync(false, check, AbortSignal.abort(), signal)).rejects.toThrow()
  writeFileSync(file, 'modified remotely')
  expect(await verify()).toEqual({ status: 'conflict' })
  expect(readFileSync(file, 'utf8')).toBe('modified remotely')
  writeFileSync(file, content)
  writeFileSync(join(folder, 'extra'), 'new file')
  expect(await verify()).toEqual({ status: 'conflict' })
  rmSync(folder, { recursive: true })
  expect(await verify()).toEqual({ status: 'missing' })
})

test('never treats linked, oversized or unreadable skill data as an absent installation', async () => {
  const file = join(source, 'SKILL.md')
  const digest = createHash('sha256').update('# Example').digest('hex')
  const item = { kind: 'skill', name: 'hidden', data: { action: 'verify', digest } }
  const verify = () => applyRemoteSync(false, item, signal, signal)
  const folder = join(home, 'skills', item.name)
  mkdirSync(folder)
  const targetFile = join(folder, 'SKILL.md')
  symlinkSync(file, targetFile)
  expect(await verify()).toEqual({ status: 'failed' })
  rmSync(targetFile)
  writeFileSync(targetFile, Buffer.alloc(512 * 1024 + 1))
  expect(await verify()).toEqual({ status: 'failed' })
  rmSync(folder, { recursive: true })
  symlinkSync(source, folder, 'dir')
  expect(await verify()).toEqual({ status: 'failed' })
  expect(readFileSync(file, 'utf8')).toBe('# Example')
})

test('exports, previews and verifies ClawHub installations only with their recorded author', async () => {
  const meta = { id: 'clawhub:example', source: 'clawhub', slug: 'example', installedAt: 'x', fileCount: 2, version: '1' }
  const item = { kind: 'skill', name: 'example', data: meta }
  const file = join(source, '.market-meta.json')
  const exported = async () => (await exportRemoteSync()).find(entry => entry.kind === 'skill' && entry.name === 'example')
  const verify = (owner?: string) => applyRemoteSync(false, {
    ...item, data: { action: 'verify', marketId: meta.id, version: meta.version, owner },
  }, signal, signal)
  writeFileSync(file, JSON.stringify(meta))
  expect((await exported())?.data).toBeNull()
  expect(await verify('alice')).toEqual({ status: 'conflict' })
  const recorded = { ...meta, owner: 'alice' }
  writeFileSync(file, JSON.stringify({ ...recorded, action: 'select', extra: 'local' }))
  expect((await exported())?.data).toEqual(recorded)
  expect(await verify()).toEqual({ status: 'conflict' })
  expect(await verify('bob')).toEqual({ status: 'conflict' })
  expect(await verify('alice')).toEqual({ status: 'matched' })
  const mixedCase = { ...recorded, id: 'clawhub:Example', slug: 'Example' }
  writeFileSync(file, JSON.stringify(mixedCase))
  expect(await applyRemoteSync(false, {
    ...item, data: { action: 'verify', marketId: mixedCase.id, owner: 'alice', version: '1' },
  }, signal, signal)).toEqual({ status: 'matched' })
  const borrowed = join(home, 'borrowed-marker')
  renameSync(file, borrowed)
  symlinkSync(borrowed, file)
  expect((await exported())?.data).toBeNull()
  process.env.CLAUDE_CONFIG_DIR = join(home, 'remote')
  expect(await applyRemoteSync(false, item, signal, signal)).toEqual({ status: 'unsupported' })
  expect(await applyRemoteSync(false, { ...item, data: recorded }, signal, signal)).toEqual({ status: 'ready' })
  expect(await applyRemoteSync(false, { ...item, data: mixedCase }, signal, signal)).toEqual({ status: 'ready' })
})

test('checks market installations against their source and version, not installation time or name alone', async () => {
  const meta = { id: 'skillhub:example', source: 'skillhub', slug: 'example', installedAt: 'yesterday', fileCount: 2 }
  const file = join(source, '.market-meta.json')
  const data = { action: 'verify', marketId: meta.id, version: '1.0' }
  const item = { kind: 'skill', name: 'example', data }
  const verify = () => applyRemoteSync(false, item, signal, signal)
  writeFileSync(file, JSON.stringify(meta))
  expect(await verify()).toEqual({ status: 'failed' })
  writeFileSync(file, JSON.stringify({ ...meta, version: '1.0' }))
  expect(await verify()).toEqual({ status: 'matched' })
  writeFileSync(join(source, '.unexpected'), 'added after the download')
  expect(await verify()).toEqual({ status: 'conflict' })
  rmSync(join(source, '.unexpected'))
  writeFileSync(file, JSON.stringify({ ...meta, version: '2.0' }))
  expect(await verify()).toEqual({ status: 'conflict' })
  writeFileSync(file, JSON.stringify({ ...meta, source: 'clawhub', id: 'clawhub:example', version: '1.0' }))
  expect(await verify()).toEqual({ status: 'conflict' })
})

test('sync upgrade reserves the same name for a live market writer while other skills can still be added', async () => {
  const { withInstallationLock } = await import('./market/installationIdentity.js')
  const [bundle] = await exportSkillBundle('example', true, signal)
  const single = { kind: 'skill', name: 'example', data: 'selected' }
  process.env.CLAUDE_CONFIG_DIR = join(home, 'remote')
  const apply = (item: unknown) => applyRemoteSync(true, item, signal, signal)
  const results = await withInstallationLock('example', async () => [
    await apply(single),
    await apply(bundle),
    await apply({ ...single, name: 'independent' }),
  ])
  expect(results).toEqual([{ status: 'failed' }, { status: 'failed' }, { status: 'added' }])
  expect(existsSync(target)).toBe(false)
  expect(await apply(bundle)).toMatchObject({ status: 'added' })
  expect(await apply(single)).toEqual({ status: 'conflict' })
  expect(readFileSync(join(target, 'SKILL.md'), 'utf8')).toBe('# Example')
})

test('a running host leaves live replacements alone and restores the skill after the writer exits', async () => {
  const original = await exportSkillBundle('example', true, signal)
  const storage = join(home, '.skill-sync')
  mkdirSync(storage)
  const workspace = mkdtempSync(join(storage, 'upload-'))
  const marker = (pid: number) => join(workspace, `pending-${pid}-old-${original[0]!.data.version}-example`)
  mkdirSync(join(workspace, 'new'))
  renameSync(source, join(workspace, 'old'))
  writeFileSync(marker(process.pid), '')
  const read = () => exportSkillBundle('example', true, signal)
  await expect(read()).rejects.toMatchObject({ code: 'ENOENT' })
  expect(existsSync(source)).toBe(false)

  const writer = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', 'await Bun.stdin.text()'], {
    cwd: home, env: { HOME: home, CLAUDE_CONFIG_DIR: home }, stdin: 'pipe', timeout: 8000,
  })
  try {
    renameSync(marker(process.pid), marker(writer.pid))
    await expect(read()).rejects.toMatchObject({ code: 'ENOENT' })
    expect(existsSync(source)).toBe(false)
    expect(readFileSync(join(workspace, 'old', 'SKILL.md'), 'utf8')).toBe('# Example')
  } finally {
    writer.stdin.end()
    await writer.exited
  }
  expect(writer.exitCode).toBe(0)
  expect(await read()).toEqual(original)
  expect(readdirSync(storage)).toEqual([])
})

test.each(['verify', 'preview', 'single', 'bundle'])('an in-progress replacement is never a free skill name: %s', async action => {
  const [item] = await exportSkillBundle('example', true, signal)
  const storage = join(home, '.skill-sync')
  mkdirSync(storage)
  const workspace = mkdtempSync(join(storage, 'upload-'))
  mkdirSync(join(workspace, 'new'))
  renameSync(source, join(workspace, 'old'))
  writeFileSync(join(workspace, `pending-${process.pid}-old-${item.data.version}-example`), '')
  const single = { kind: 'skill', name: 'example', data: 'another skill' }
  const verify = { ...single, data: { action: 'verify', digest: item.data.version } }
  const input = action === 'verify' ? verify : action === 'bundle' ? item : single
  expect(await applyRemoteSync(action === 'single' || action === 'bundle', input, signal, signal)).toEqual({ status: 'failed' })
  expect(existsSync(source)).toBe(false)
  expect(readFileSync(join(workspace, 'old', 'SKILL.md'), 'utf8')).toBe('# Example')
  expect(await applyRemoteSync(false, { ...single, name: 'unrelated' }, signal, signal)).toEqual({ status: 'ready' })
})

test('ambiguous pending markers cannot consume another replacement workspace', async () => {
  const [item] = await exportSkillBundle('example', true, signal)
  const storage = join(home, '.skill-sync')
  mkdirSync(storage)
  const workspace = mkdtempSync(join(storage, 'upload-'))
  mkdirSync(join(workspace, 'new'))
  renameSync(source, join(workspace, 'old'))
  const writer = Bun.spawn([process.execPath, '--no-env-file', '-e', ''], {
    cwd: home, env: { HOME: home, CLAUDE_CONFIG_DIR: home },
  })
  await writer.exited
  for (const location of ['backup', 'old']) {
    writeFileSync(join(workspace, `pending-${writer.pid}-${location}-${item.data.version}-example`), '')
  }
  expect(await applyRemoteSync(true, item, signal, signal)).toEqual({ status: 'failed' })
  expect(existsSync(source)).toBe(false)
  expect(readFileSync(join(workspace, 'old', 'SKILL.md'), 'utf8')).toBe('# Example')
  // A different interrupted replacement must still be recovered on startup.
  const independent = mkdtempSync(join(storage, 'upload-'))
  mkdirSync(join(independent, 'new'))
  cpSync(join(workspace, 'old'), join(independent, 'old'), { recursive: true })
  writeFileSync(join(independent, `pending-${writer.pid}-old-${item.data.version}-other`), '')
  const host = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', `
    import assert from 'node:assert/strict'
    import { existsSync } from 'node:fs'
    const { applyRemoteSync } = await import(${JSON.stringify(new URL('./remoteHostSync.ts', import.meta.url).href)})
    const signal = new AbortController().signal
    const preview = { kind: 'skill', name: 'unrelated', data: { action: 'verify', digest: 'a'.repeat(64) } }
    assert.deepEqual(await applyRemoteSync(false, preview, signal, signal), { status: 'missing' })
    assert.ok(existsSync(${JSON.stringify(join(independent, 'old', 'SKILL.md'))}), 'first preview moved an unrelated skill')
    const { recoverInterruptedSkillPublishes } = await import(${JSON.stringify(new URL('./remoteHostSkillSync.ts', import.meta.url).href)})
    await recoverInterruptedSkillPublishes(signal)
  `], {
    cwd: home, env: { HOME: home, CLAUDE_CONFIG_DIR: home, PATH: process.env.PATH },
    stdout: 'pipe', stderr: 'pipe', timeout: 8000,
  })
  expect(await host.exited, await new Response(host.stderr).text()).toBe(0)
  expect(readFileSync(join(home, 'skills', 'other', 'SKILL.md'), 'utf8')).toBe('# Example')
  expect(existsSync(independent)).toBe(false)
  expect(readFileSync(join(workspace, 'old', 'SKILL.md'), 'utf8')).toBe('# Example')
})

test('a replacement missing both the displaced skill and target keeps its recovery evidence', async () => {
  const [item] = await exportSkillBundle('example', true, signal)
  const storage = join(home, '.skill-sync')
  mkdirSync(storage)
  const workspace = mkdtempSync(join(storage, 'upload-'))
  renameSync(source, join(workspace, 'new'))
  const writer = Bun.spawn([process.execPath, '--no-env-file', '-e', ''], {
    cwd: home, env: { HOME: home, CLAUDE_CONFIG_DIR: home },
  })
  await writer.exited
  const marker = join(workspace, `pending-${writer.pid}-backup-${item.data.version}-example`)
  writeFileSync(marker, '')
  expect(await applyRemoteSync(true, item, signal, signal)).toEqual({ status: 'failed' })
  expect(existsSync(marker)).toBe(true)
  expect(existsSync(source)).toBe(false)
  expect(readFileSync(join(workspace, 'new', 'SKILL.md'), 'utf8')).toBe('# Example')
  rmSync(join(home, 'skills'), { recursive: true })
  const verify = { ...item, data: { action: 'verify', digest: item.data.version } }
  expect(await applyRemoteSync(false, verify, signal, signal)).toEqual({ status: 'failed' })
  // Missing staging alone cannot prove publication when both copies are gone.
  renameSync(join(workspace, 'new'), join(home, 'saved-fixture'))
  await recoverInterruptedSkillPublishes(signal)
  expect(existsSync(marker)).toBe(true)
  expect(existsSync(join(home, 'skills'))).toBe(false)
  expect(await applyRemoteSync(false, verify, signal, signal)).toEqual({ status: 'failed' })
})

test('startup retains a replacement with an unexpected original beside the referenced backup', async () => {
  const [item] = await exportSkillBundle('example', true, signal)
  const storage = join(home, '.skill-sync')
  mkdirSync(storage)
  const workspace = mkdtempSync(join(storage, 'upload-'))
  cpSync(source, join(storage, 'example-' + item.data.version), { recursive: true })
  renameSync(source, join(workspace, 'old'))
  const old = join(workspace, 'old', 'SKILL.md')
  writeFileSync(old, 'unverified original')
  mkdirSync(join(workspace, 'new'))
  const marker = join(workspace, `pending-${process.pid}-backup-${item.data.version}-example`)
  writeFileSync(marker, '')
  await recoverInterruptedSkillPublishes(signal)
  expect(existsSync(source)).toBe(false)
  expect(readFileSync(old, 'utf8')).toBe('unverified original')
  expect(existsSync(marker)).toBe(true)
})

async function replacementFixture() {
  const [item] = await exportSkillBundle('example', true, signal)
  const config = join(home, 'remote')
  process.env.CLAUDE_CONFIG_DIR = config
  const document = join(target, 'SKILL.md')
  mkdirSync(target, { recursive: true })
  writeFileSync(document, 'original')
  const [original] = await exportSkillBundle('example', true, signal)
  const update = { ...item, data: { ...item.data, replace: original.data.version } }
  const storage = join(config, '.skill-sync')
  const backup = join(storage, 'example-' + original.data.version)
  const run = async (mode: 'kill' | 'busy' | 'retry' | 'recover' | 'recover-with-reused-pid' | 'cleanup' | 'revoke') => {
    const kill = mode === 'kill'
    const replacing = mode !== 'recover' && mode !== 'recover-with-reused-pid'
    const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', `
      import { mock } from 'bun:test'
      import * as fs from 'node:fs/promises'
      import { basename, join } from 'node:path'
      const rename = fs.rename
      const rm = fs.rm
      const writeFile = fs.writeFile
      const grant = new AbortController()
      let revoke = ${mode === 'revoke'}
      let busy = ${mode === 'busy' || mode === 'retry'}
      const update = ${JSON.stringify(update)}
      const signal = new AbortController().signal
      if (${mode === 'recover-with-reused-pid'}) {
        const storage = ${JSON.stringify(storage)}
        const workspace = join(storage, (await fs.readdir(storage)).find(name => name.startsWith('upload-')))
        const marker = (await fs.readdir(workspace)).find(name => name.startsWith('pending-'))
        await rename(join(workspace, marker), join(workspace, marker.replace(/^pending-[0-9]+-/, 'pending-' + process.pid + '-')))
      }
      if (${replacing}) mock.module('node:fs/promises', () => ({
        ...fs, writeFile: async (path, data, options) => {
          await writeFile(path, data, options)
          if (revoke && basename(path).startsWith('pending-')) grant.abort()
        }, rm: async (folder, options) => {
          if ((revoke || ${mode === 'cleanup'}) && folder.startsWith(${JSON.stringify(storage)})) throw new Error('cleanup busy')
          return rm(folder, options)
        }, rename: async (from, to) => {
          if (busy && to === ${JSON.stringify(target)}) {
            throw Object.assign(new Error('destination temporarily busy'), { code: 'EBUSY' })
          }
          await rename(from, to)
          if (${kill} && from === ${JSON.stringify(target)}) {
            // A second host starting in this process must leave the live writer alone.
            await recoverInterruptedSkillPublishes(signal)
            if (await Bun.file(${JSON.stringify(document)}).exists()) throw new Error('Live replacement was restored')
            await applyRemoteSync(false, update, signal, signal)
            process.kill(process.pid, 'SIGKILL')
          }
        }
      }))
      const { applyRemoteSync } = await import(${JSON.stringify(new URL('./remoteHostSync.ts', import.meta.url).href)})
      const { recoverInterruptedSkillPublishes } = await import(${JSON.stringify(new URL('./remoteHostSkillSync.ts', import.meta.url).href)})
      if (!${replacing}) await recoverInterruptedSkillPublishes(signal)
      if (!${kill}) await fs.access(${JSON.stringify(document)})
      const result = await applyRemoteSync(${replacing}, update, signal, grant.signal)
      console.log(result.status)
      if (${mode === 'retry' || mode === 'revoke'}) {
        busy = false
        revoke = false
        const preview = await applyRemoteSync(false, update, signal, signal)
        console.log(preview.status)
        const original = Bun.file(${JSON.stringify(document)})
        if (preview.status !== 'ready' || (grant.signal.aborted ? await original.text() !== 'original' : await original.exists())) {
          throw new Error('Desktop retry needs a read-only ready preview')
        }
        console.log((await applyRemoteSync(true, update, signal, signal)).status)
      }
    `], {
      cwd: home, env: { HOME: home, CLAUDE_CONFIG_DIR: config, PATH: process.env.PATH, ANTHROPIC_API_KEY: 'fixture' },
      stdout: 'pipe', stderr: 'pipe', timeout: 8000,
    })
    const [code, output, errors] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    if (kill) {
      expect(child.signalCode, errors + output).toBe('SIGKILL')
      expect(existsSync(target)).toBe(false)
    } else {
      expect(code, errors).toBe(0)
      return output.trim()
    }
  }
  return { run, document, storage, backup, original }
}

test('a fresh process recovers a killed replacement even when the writer PID is reused', async () => {
  const { run, document, storage } = await replacementFixture()
  for (const mode of ['recover', 'recover-with-reused-pid'] as const) {
    await run('kill')
    expect(await run(mode)).toBe('ready')
    expect(readFileSync(document, 'utf8')).toBe('original')
    expect(readdirSync(storage)).toEqual([])
  }
}, 30000)

test('a fresh process recovers a replacement after a busy destination blocks rollback', async () => {
  const { run, document, storage, backup } = await replacementFixture()
  // Both publishing and restoring the original fail while the destination
  // is busy. A new process must still be able to find the displaced skill.
  expect(await run('busy')).toBe('failed')
  expect(existsSync(target)).toBe(false)
  expect(readFileSync(join(backup, 'SKILL.md'), 'utf8')).toBe('original')
  expect(readdirSync(storage).filter(name => name.startsWith('upload-'))).toHaveLength(1)
  expect(await run('recover')).toBe('ready')
  expect(readFileSync(document, 'utf8')).toBe('original')
  expect(readdirSync(storage)).toEqual([])
}, 30000)

test('a fresh process recovers a killed replacement without overwriting an external edit', async () => {
  const { run, document, storage, backup, original } = await replacementFixture()
  mkdirSync(backup, { recursive: true })
  writeFileSync(join(backup, 'SKILL.md'), 'original')
  await run('kill')
  expect(await run('recover')).toBe('ready')
  expect(readFileSync(document, 'utf8')).toBe('original')
  await run('kill')
  mkdirSync(target)
  writeFileSync(document, 'external')
  expect(await run('recover')).toBe('conflict')
  expect(readFileSync(document, 'utf8')).toBe('external')
  expect(readFileSync(join(backup, 'SKILL.md'), 'utf8')).toBe('original')
  expect(readdirSync(storage)).toEqual(['example-' + original.data.version])
  writeFileSync(document, 'original')
  expect(await run('cleanup')).toBe('added')
  expect(readFileSync(document, 'utf8')).toBe('# Example')
  expect(await run('recover')).toBe('added')
  expect(readdirSync(storage)).toEqual(['example-' + original.data.version])
}, 30000)

test('replacement retries preserve the existing backup after a busy destination or revoked grant', async () => {
  const { run, document, storage, backup, original } = await replacementFixture()
  cpSync(target, backup, { recursive: true })
  for (const mode of ['retry', 'revoke'] as const) {
    rmSync(target, { recursive: true })
    cpSync(backup, target, { recursive: true })
    expect(await run(mode)).toBe('failed\nready\nadded')
    expect(readFileSync(document, 'utf8')).toBe('# Example')
    expect(readFileSync(join(backup, 'SKILL.md'), 'utf8')).toBe('original')
    expect(readdirSync(storage)).toEqual(['example-' + original.data.version])
  }
}, 30000)

function skillClient(skillRecovery?: () => Promise<void>, identity = () => 'fixture') {
  const device = new AbortController()
  const handler = createRemoteHostApi({
    skillRecovery,
    identity,
    diagnostics: async () => ({ headless: true, systemBrowser: false, chineseFonts: 'missing' }),
  })
  const context = {
    remoteBrowser: true, remoteDeviceId: 'desktop', remoteDeviceExpiresAt: Date.now() + 60000,
    remoteHostAccess: { signal: device.signal },
  }
  async function request(path: string, body?: unknown, local = false) {
    const url = new URL('https://fixture.test/api/remote-host' + path)
    const response = await handler(new Request(url, {
      method: path === '/grants' ? 'PUT' : body ? 'POST' : 'GET',
      headers: {
        Authorization: local ? 'Bearer fixture-local' : 'Bearer native_' + 'x'.repeat(43),
        [REMOTE_PROTOCOL_HEADER]: '1', [REMOTE_HOST_HEADER]: identity(),
      },
      body: JSON.stringify(body),
    }), url, local ? {} : context)
    expect(response.status).toBe(200)
    return response.json()
  }
  const grant = (enabled: boolean) => request('/grants', { deviceId: 'desktop', grant: 'extensions', enabled }, true)
  return { device, request, grant }
}

test('revoking an extension grant while startup recovery is pending stops that replacement request', async () => {
  const [item] = await exportSkillBundle('example', true, signal)
  process.env.CLAUDE_CONFIG_DIR = join(home, 'remote')
  const waiting = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const { device, request, grant } = skillClient(() => {
    waiting.resolve()
    return resume.promise
  })
  try {
    await request('')
    await grant(true)
    const pending = request('/sync/apply', item)
    await waiting.promise
    await grant(false)
    await grant(true)
    resume.resolve()
    expect(await pending).toEqual({ status: 'unsupported' })
    expect(existsSync(target)).toBe(false)
  } finally {
    resume.resolve()
    device.abort()
  }
})

test.each([false, true])('desktop previews the displaced original read-only and applies only the confirmed replacement (retry=%s)', async retry => {
  const items = await exportSkillBundle('example', true, signal)
  const config = join(home, 'remote')
  process.env.CLAUDE_CONFIG_DIR = config
  mkdirSync(target, { recursive: true })
  const original = '---\nuser-invocable: false\n---\nprivate fixture'
  const document = join(target, 'SKILL.md')
  writeFileSync(document, original)
  const [previous] = await exportSkillBundle('example', true, signal)
  const storage = join(config, '.skill-sync')
  mkdirSync(storage)
  const workspace = mkdtempSync(join(storage, 'upload-'))
  const backup = join(storage, 'example-' + previous.data.version)
  const writer = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', ''], {
    cwd: home, env: { HOME: home, CLAUDE_CONFIG_DIR: config },
  })
  expect(await writer.exited).toBe(0)
  const marker = join(workspace, `pending-${writer.pid}-backup-${previous.data.version}-example`)
  const { device, request, grant } = skillClient()
  try {
    await request('')
    await grant(true)
    const transfer = new RemoteSkillTransfer(async () => ({ items }), (path, input) => request(path, input), device.signal)
    const [{ id }] = transfer.list(['example'])
    expect((await transfer.run(id, 'upload')).status).toBe('conflict')
    mkdirSync(join(workspace, 'new'))
    writeFileSync(marker, '')
    renameSync(target, backup)
    const update = { ...items[0], data: { ...items[0].data, replace: previous.data.version } }
    const preview = () => request('/sync/preview', update)
    expect(await preview()).toEqual({ status: 'ready', next: 0 })
    expect(await request('/sync/preview', items[0])).toEqual({ status: 'conflict', version: previous.data.version })
    expect(await request('/sync/preview', previous)).toEqual({ status: 'ready', next: 0 })
    expect(existsSync(target)).toBe(false)
    expect(existsSync(marker)).toBe(true)
    expect(readFileSync(join(backup, 'SKILL.md'), 'utf8')).toBe(original)
    writeFileSync(join(backup, 'SKILL.md'), 'changed')
    expect(await preview()).toEqual({ status: 'failed' })
    if (retry) expect((await transfer.run(id, 'replace')).status).toBe('failed')
    expect(await request('/sync/apply', update)).toEqual({ status: 'failed' })
    expect(existsSync(target)).toBe(false)
    writeFileSync(join(backup, 'SKILL.md'), original)
    rmSync(join(config, 'skills'), { recursive: true })
    expect(await preview()).toEqual({ status: 'ready', next: 0 })
    expect(existsSync(join(config, 'skills'))).toBe(false)
    expect(await transfer.run(id, retry ? 'upload' : 'replace')).toMatchObject({ status: 'added', rollback: true })
    expect(readFileSync(document, 'utf8')).toBe('# Example')
    expect(readFileSync(join(backup, 'SKILL.md'), 'utf8')).toBe(original)
    expect(existsSync(workspace)).toBe(false)
    expect((await transfer.run(id, 'rollback')).status).toBe('restored')
    expect(readFileSync(document, 'utf8')).toBe(original)
  } finally {
    device.abort()
  }
})

test('confirmed directory transfers resume through remote-host routes and stop at grant revocation', async () => {
  const { device, request, grant } = skillClient()
  try {
    const binary = Buffer.alloc(800000, 255)
    writeFileSync(join(source, 'asset.bin'), binary)
    const list = await request('/sync/export', undefined, true)
    expect(list.items).toContainEqual({ kind: 'skill', name: 'example', data: { action: 'select' } })
    await expect(exportSkillBundle('example', false, signal)).rejects.toThrow()
    const [first, last] = await exportSkillBundle('example', true, signal)
    expect(first.data.count).toBe(2)
    process.env.CLAUDE_CONFIG_DIR = join(home, 'remote')
    await request('')
    expect(await request('/sync/apply', first)).toEqual({ status: 'unsupported' })
    await grant(true)
    expect(await request('/sync/preview', first)).toEqual({ status: 'ready', next: 0 })
    expect(await request('/sync/apply', first)).toEqual({ status: 'ready', next: 1 })
    await grant(false)
    await grant(true)
    expect(await request('/sync/apply', last)).toEqual({ status: 'ready', next: 0 })
    await request('/sync/apply', first)
    await request('/sync/apply', { ...first, data: { action: 'cancel', version: first.data.version } })
    expect(await request('/sync/preview', last)).toEqual({ status: 'ready', next: 0 })
    await request('/sync/apply', first)
    expect(await request('/sync/apply', first)).toEqual({ status: 'ready', next: 1 })
    expect(existsSync(target)).toBe(false)
    const damaged = { ...last, data: { ...last.data, content: 'AAAA' } }
    expect(await request('/sync/apply', damaged)).toEqual({ status: 'failed', next: 1 })
    expect(await request('/sync/preview', first)).toEqual({ status: 'ready', next: 1 })
    expect(await request('/sync/apply', last)).toEqual({ status: 'added', version: first.data.version })
    expect(await request('/sync/apply', last)).toEqual({ status: 'added', version: first.data.version })
    expect(readFileSync(join(target, 'asset.bin')).equals(binary)).toBe(true)
    expect((await exportSkillBundle('example', true, signal))[0].data.version).toBe(first.data.version)
    const original = first.data.version
    writeFileSync(join(target, 'SKILL.md'), 'updated')
    const replacement = await exportSkillBundle('example', true, signal)
    writeFileSync(join(target, 'SKILL.md'), '# Example')
    for (const item of replacement) {
      await request('/sync/apply', { ...item, data: { ...item.data, replace: original } })
    }
    const current = replacement[0].data.version
    await request('')
    expect(await request('/sync/preview', replacement[0])).toEqual({ status: 'added', version: current, previous: original })
    await grant(false)
    await grant(true)
    expect(await request('/sync/preview', replacement[0])).toEqual({ status: 'added', version: current })
    const rollback = { ...first, data: { action: 'rollback', confirmed: true, version: original, replace: current } }
    expect((await request('/sync/apply', rollback)).status).toBe('conflict')
    expect(readFileSync(join(target, 'SKILL.md'), 'utf8')).toBe('updated')
    if (process.platform !== 'win32') {
      expect(Bun.spawnSync([join(target, 'scripts', 'run')], { cwd: target }).stdout.toString()).toBe('fixture\n')
    }
  } finally {
    device.abort()
  }
})

test.each(['host', 'version'])('reconnecting after a %s change retires skill chunks and rollback receipts', async change => {
  const originalVersion = process.env.APP_VERSION
  let host = 'fixture'
  const { device, request, grant } = skillClient(undefined, () => host)
  try {
    const [update] = await exportSkillBundle('example', true, signal)
    writeFileSync(join(source, 'asset.bin'), Buffer.alloc(800000, 255))
    const [first, last] = await exportSkillBundle('example', true, signal)
    process.env.CLAUDE_CONFIG_DIR = join(home, 'remote')
    mkdirSync(target, { recursive: true })
    const document = join(target, 'SKILL.md')
    writeFileSync(document, 'original')
    const [original] = await exportSkillBundle('example', true, signal)
    const previous = original.data.version
    const version = update.data.version
    const rollback = { ...update, data: { action: 'rollback', confirmed: true, version: previous, replace: version } }
    await request('')
    await grant(true)
    const replacement = { ...update, data: { ...update.data, replace: previous } }
    expect(await request('/sync/apply', replacement)).toEqual({ status: 'added', version, previous })
    expect(await request('/sync/apply', { ...first, name: 'other' })).toEqual({ status: 'ready', next: 1 })
    await request('')
    const remaining = { ...last, name: 'other' }
    expect(await request('/sync/preview', remaining)).toEqual({ status: 'ready', next: 1 })
    expect(await request('/sync/preview', rollback)).toEqual({ status: 'ready', next: 0 })

    if (change === 'host') host = 'other-host'
    else process.env.APP_VERSION = 'updated-fixture'
    await request('')
    expect(await request('/sync/preview', remaining)).toEqual({ status: 'ready', next: 0 })
    expect(await request('/sync/apply', rollback)).toEqual({ status: 'conflict' })
    expect(readFileSync(document, 'utf8')).toBe('# Example')
  } finally {
    if (originalVersion === undefined) delete process.env.APP_VERSION
    else process.env.APP_VERSION = originalVersion
    device.abort()
  }
})

test('only the publishing grant can recover rollback with matching live and backup contents', async () => {
  const [item] = await exportSkillBundle('example', true, signal)
  const grant = new AbortController()
  const other = new AbortController()
  process.env.CLAUDE_CONFIG_DIR = join(home, 'remote')
  mkdirSync(target, { recursive: true })
  const document = join(target, 'SKILL.md')
  writeFileSync(document, 'original')
  const [original] = await exportSkillBundle('example', true, signal)
  const previous = original.data.version
  const version = item.data.version
  const backup = join(home, 'remote', '.skill-sync', 'example-' + previous, 'SKILL.md')
  const update = { ...item, data: { ...item.data, replace: previous } }
  const rollback = { ...item, data: { action: 'rollback', confirmed: true, version: previous, replace: version } }
  const preview = () => applyRemoteSync(false, item, new AbortController().signal, grant.signal)
  const installed = { status: 'added', version }
  const receipt = { ...installed, previous }
  expect(await applyRemoteSync(true, update, signal, grant.signal)).toEqual(receipt)
  expect(await preview()).toEqual(receipt)
  expect(await applyRemoteSync(false, item, signal, other.signal)).toEqual(installed)
  expect((await applyRemoteSync(true, rollback, signal, other.signal)).status).toBe('conflict')
  writeFileSync(document, 'changed')
  expect((await preview()).status).toBe('conflict')
  expect((await applyRemoteSync(true, rollback, signal, grant.signal)).status).toBe('conflict')
  expect(readFileSync(document, 'utf8')).toBe('changed')
  writeFileSync(document, '# Example')
  expect((await applyRemoteSync(false, rollback, signal, grant.signal)).status).toBe('ready')
  writeFileSync(backup, 'damaged')
  expect(await preview()).toEqual(installed)
  expect((await applyRemoteSync(true, rollback, signal, grant.signal)).status).toBe('conflict')
  expect(readFileSync(document, 'utf8')).toBe('# Example')
  rmSync(backup)
  expect(await preview()).toEqual(installed)
  writeFileSync(backup, 'original')
  expect((await applyRemoteSync(true, rollback, signal, grant.signal)).status).toBe('added')
  expect(readFileSync(document, 'utf8')).toBe('original')
  const restored = { status: 'added', version: previous }
  expect(await applyRemoteSync(false, original, signal, grant.signal)).toEqual(restored)
  const reverse = { ...rollback, data: { ...rollback.data, version, replace: previous } }
  expect((await applyRemoteSync(true, reverse, signal, grant.signal)).status).toBe('conflict')
})

test('preview binds replacement to current content and rollback restores the prior version', async () => {
  const [item] = await exportSkillBundle('example', true, signal)
  process.env.CLAUDE_CONFIG_DIR = join(home, 'remote')
  mkdirSync(target, { recursive: true })
  const document = join(target, 'SKILL.md')
  writeFileSync(document, 'original')
  const conflict = await applyRemoteSync(false, item, signal, signal)
  expect(conflict.status).toBe('conflict')
  const replace = 'version' in conflict && conflict.version
  const update = { ...item, data: { ...item.data, replace } }
  writeFileSync(document, 'changed')
  expect((await applyRemoteSync(true, update, signal, signal)).status).toBe('conflict')
  expect(readFileSync(document, 'utf8')).toBe('changed')
  writeFileSync(document, 'original')
  expect(await applyRemoteSync(true, update, signal, signal)).toMatchObject({ status: 'added', previous: replace })
  expect(readFileSync(document, 'utf8')).toBe('# Example')
  const rollback = { ...item, data: { action: 'rollback', confirmed: true, version: replace, replace: item.data.version } }
  expect((await applyRemoteSync(false, rollback, signal, signal)).status).toBe('ready')
  expect((await applyRemoteSync(true, rollback, signal, signal)).status).toBe('added')
  expect(readFileSync(document, 'utf8')).toBe('original')
  expect(readdirSync(target)).toEqual(['SKILL.md'])
  expect((await applyRemoteSync(true, rollback, signal, signal)).status).toBe('added')
  expect(readdirSync(join(home, 'remote', '.skill-sync')).some(name => name.startsWith('upload-'))).toBe(false)
})

test('rejects unsafe and oversized source trees and linked destinations', async () => {
  const [item] = await exportSkillBundle('example', true, signal)
  const extra = join(source, 'extra')
  symlinkSync(home, extra, 'junction')
  await expect(exportSkillBundle('example', true, signal)).rejects.toThrow()
  rmSync(extra)
  writeFileSync(extra, Buffer.alloc(4 * 1024 * 1024 + 1))
  await expect(exportSkillBundle('example', true, signal)).rejects.toThrow()
  rmSync(extra)
  for (let index = 0; index < 256; index++) writeFileSync(join(source, String(index)), '')
  await expect(exportSkillBundle('example', true, signal)).rejects.toThrow()
  process.env.CLAUDE_CONFIG_DIR = join(home, 'remote')
  mkdirSync(join(home, 'remote'))
  symlinkSync(home, join(home, 'remote', 'skills'), 'junction')
  expect((await applyRemoteSync(true, item, signal, signal)).status).toBe('failed')
  expect(existsSync(join(home, 'example'))).toBe(false)
})

test('rejects corruption, ambiguous entries and traversal even with a recalculated digest', async () => {
  const [item] = await exportSkillBundle('example', true, signal)
  process.env.CLAUDE_CONFIG_DIR = join(home, 'remote')
  const apply = (data: unknown) => applyRemoteSync(true, { ...item, data }, signal, signal)
  expect((await apply({ ...item.data, confirmed: false })).status).toBe('unsupported')
  expect((await apply({ ...item.data, content: 'AAAA' })).status).toBe('failed')
  for (const path of ['../escape', '/root', 'a\\b', 'C:/bad', 'NUL.txt', 'file.', 'SKILL.md', 'skill.MD', 'missing/sub']) {
    const files = JSON.parse(Buffer.from(item.data.content, 'base64').toString())
    files.push({ path, content: '', executable: false })
    files.sort((left: { path: string }, right: { path: string }) => left.path < right.path ? -1 : 1)
    const bytes = Buffer.from(JSON.stringify(files))
    const version = createHash('sha256').update(bytes).digest('hex')
    expect((await apply({ ...item.data, content: bytes.toString('base64'), version, chunkHash: version })).status).toBe('failed')
  }
  expect(existsSync(join(home, 'remote'))).toBe(false)
})
