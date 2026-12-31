import { expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { offlineFetch } from '../../../src/server/__tests__/helpers/offlineFetch'
import { LEGACY_ENV_PREFIXES, LEGACY_INTERNAL_DIRNAMES } from '../../../src/shared/brandCompatibility'
import { PRODUCT_IDENTITY } from '../../../src/utils/productIdentity.generated'
import { checkReady, hasLiveGroup, installDmg, verifyLaunch } from './upgrade'
import { sha256File, upgradePackages } from './previous'
import { freezeUpgradeRelease, selectUpgradePackages, verifySmokeReports } from '../../../desktop/scripts/verify-desktop-upgrade'

const script = join(import.meta.dir, 'upgrade.ts')

const installers = [
  ['linux', 'x64', 'linux-x86_64.AppImage'], ['windows', 'x64', 'win-x64.exe'], ['macos', 'x64', 'mac-x64.dmg'],
  ['linux', 'arm64', 'linux-arm64.AppImage'], ['windows', 'arm64', 'win-arm64.exe'], ['macos', 'arm64', 'mac-arm64.dmg'],
] as const
const candidateSha = 'a'.repeat(40)
const priorSha = 'b'.repeat(40)
const stable = (version: string) => ({
  id: version === '1.8.0' ? 18 : 19, tag_name: 'v' + version, draft: false, prerelease: false,
  assets: installers.map(([, , suffix]) => ({
    name: 'EchoFlow-AgentMates-' + version + '-' + suffix, state: 'uploaded' as const,
    digest: 'sha256:' + new Bun.CryptoHasher('sha256').update(version).digest('hex'),
  })),
})

function historicalRelease() {
  return { ...stable('0.7.7'), assets: installers.map(([platform, arch]) => {
    const pkg = upgradePackages(platform === 'windows' ? 'win32' : platform === 'macos' ? 'darwin' : 'linux', arch)
    return { name: pkg.previous, state: 'uploaded' as const, digest: 'sha256:' + pkg.sha256 }
  }) }
}

test.skipIf(process.platform !== 'linux')('matrix workers ignore new releases after target three and never reselect on retry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'upgrade-drift-'))
  const prior = stable('1.8.0')
  const frozen = { ...prior, previous_release_sha: priorSha, candidate_sha: candidateSha, candidate_version: '1.10.0', run_id: 19 }
  const output = join(dir, 'output')
  try {
    const artifacts = join(dir, 'desktop/build-artifacts/electron')
    mkdirSync(artifacts, { recursive: true })
    symlinkSync(process.execPath, join(dir, 'bun'))
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\necho query >> "$HOME/queries"\nprintf %s "$PAGES"\n', { mode: 0o700 })
    writeFileSync(join(dir, 'curl'), `#!/bin/sh
while [ "$#" -gt 0 ] && [ "$1" != --output ]; do shift; done
case "$3" in */v1.8.0/*) printf 1.8.0 > "$2" ;; */v1.9.0/*) printf 1.9.0 > "$2" ;; *) exit 2 ;; esac
`, { mode: 0o700 })
    const suffix = process.arch === 'x64' ? 'linux-x86_64.AppImage' : 'linux-arm64.AppImage'
    writeFileSync(join(artifacts, 'EchoFlow-AgentMates-1.10.0-' + suffix), 'candidate')
    const run = (index: number, previous: unknown = frozen) => {
      writeFileSync(output, '')
      const pages = index < 3 ? [[prior]] : [[prior], [stable('1.9.0')]]
      const result = Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, 'previous.ts'), process.arch, '1.10.0', 'linux'], {
        cwd: dir, env: {
          HOME: dir, CLAUDE_CONFIG_DIR: join(dir, 'config'), PATH: dir, GITHUB_ACTIONS: 'true', RUNNER_TEMP: dir,
          GITHUB_OUTPUT: output, GITHUB_RUN_ID: '19', GITHUB_RUN_ATTEMPT: index === 6 ? '2' : '1',
          RELEASE_SHA: candidateSha, PREVIOUS_RELEASE: JSON.stringify(previous), PAGES: JSON.stringify(pages),
        },
      })
      return { result, output: readFileSync(output, 'utf8') }
    }
    const versions = Array.from({ length: 7 }, (_, index) => {
      const execution = run(index)
      expect(execution.result.exitCode, execution.result.stderr.toString()).toBe(0)
      return execution.output.match(/previous_version=(.+)/)?.[1]
    })
    expect(versions).toEqual(Array(7).fill('1.8.0'))
    for (const change of [null, { run_id: 20 }, { candidate_sha: priorSha }, { candidate_version: '1.10.1' },
      { assets: prior.assets.slice(1) }, { assets: [...prior.assets, prior.assets[0]] }]) {
      const execution = run(6, change && { ...frozen, ...change })
      expect(execution.result.exitCode).not.toBe(0)
      expect(execution.output).toBe('')
    }
    expect(existsSync(join(dir, 'queries'))).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('freezes only the latest eligible release and refuses an incomplete set instead of falling back', () => {
  const prior = stable('1.9.0')
  const inputs = [stable('1.8.0'), { ...stable('1.9.2'), draft: true }, { ...stable('1.9.3'), prerelease: true }]
  const freeze = (release: unknown, version = '1.10.0') =>
    freezeUpgradeRelease([...inputs, release], version, candidateSha, 19, tag => {
      expect(tag).toBe(version === '0.8.0' ? 'v0.7.7' : 'v1.9.0')
      return priorSha
    })
  const frozen = freeze({ ...prior, assets: [...prior.assets, { name: 'mobile.apk', state: 'uploaded', digest: null }] })
  expect(frozen).toMatchObject({ ...prior, candidate_sha: candidateSha, previous_release_sha: priorSha, run_id: 19 })
  for (const [platform, arch, suffix] of installers) {
    expect(selectUpgradePackages([frozen], '1.10.0', platform, arch).previous).toBe('EchoFlow-AgentMates-1.9.0-' + suffix)
  }
  for (const assets of [prior.assets.slice(1), [...prior.assets, prior.assets[0]],
    [...prior.assets.slice(1), { ...prior.assets[0], digest: null }]]) {
    expect(() => freeze({ ...prior, assets })).toThrow()
  }
  expect(() => freezeUpgradeRelease([prior, prior], '1.10.0', candidateSha, 19, () => priorSha)).toThrow('Duplicate')
  const draft = { ...stable('1.10.0'), id: prior.id, draft: true, assets: [] }
  expect(() => freezeUpgradeRelease([prior, draft], '1.10.0', candidateSha, 123, () => priorSha, draft.id))
    .toThrow('Candidate draft cannot be the previous release')
  const legacy = historicalRelease()
  expect(freeze(legacy, '0.8.0').assets).toEqual(legacy.assets)
  const direct = selectUpgradePackages([legacy, { ...stable('0.8.0'), draft: true }], '0.9.1', 'linux', 'x64')
  expect(direct.previousVersion).toBe('0.7.7')
  expect(direct.candidate).toBe('EchoFlow-AgentMates-0.9.1-linux-x86_64.AppImage')
  legacy.assets[0].digest = prior.assets[0].digest
  expect(() => freeze(legacy, '0.8.0')).toThrow('Original installer digest')
})

test('0.8.1 freezes the current 0.8.0 installers, not the pre-repair backups or the historical release', () => {
  const repaired = stable('0.8.0')
  for (const file of repaired.assets) {
    file.digest = 'sha256:' + new Bun.CryptoHasher('sha256').update(file.name).digest('hex')
  }
  const expected = new Map(repaired.assets.map(file => [file.name, file.digest.slice(7)]))
  expect(new Set(expected.values()).size).toBe(6)
  const backups = repaired.assets.flatMap(file => ['.original', '.before-workspace'].map(suffix => ({
    ...file, name: file.name + suffix, digest: 'sha256:' + 'f'.repeat(64),
  })))
  const freeze = (current: typeof repaired.assets) => freezeUpgradeRelease([
    historicalRelease(), { ...repaired, assets: [...backups, ...current] }, { ...stable('0.8.1'), draft: true },
  ], '0.8.1', candidateSha, 19, tag => {
    expect(tag).toBe('v0.8.0')
    return priorSha
  })
  const frozen = freeze(repaired.assets)
  expect(frozen.assets).toEqual(repaired.assets)
  for (const [platform, arch, suffix] of installers) {
    const previous = 'EchoFlow-AgentMates-0.8.0-' + suffix
    const sha256 = expected.get(previous)
    if (sha256 === undefined) throw new Error(`Missing expected digest for ${previous}`)
    expect(selectUpgradePackages([frozen], '0.8.1', platform, arch)).toEqual({
      previous, previousVersion: '0.8.0', candidate: 'EchoFlow-AgentMates-0.8.1-' + suffix, sha256,
    })
  }
  expect(() => freeze(repaired.assets.filter(file => !file.name.endsWith('win-arm64.exe')))).toThrow('win-arm64.exe')
})

test('smoke aggregation allows a single retry but rejects missing, duplicated or unrelated reports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'upgrade-reports-'))
  const candidate = { release_sha: candidateSha, run_id: 19, run_attempt: 2 }
  const prior = stable('1.9.0')
  const hash = (name: string) => new Bun.CryptoHasher('sha256').update(name).digest('hex')
  for (const file of prior.assets) file.digest = 'sha256:' + hash(file.name)
  const frozen = freezeUpgradeRelease([prior], '1.10.0', candidateSha, 19, () => priorSha)
  const hashes = new Map<string, string>()
  const verify = () => verifySmokeReports(dir, candidate, '1.10.0', hashes, '1.9.0', frozen)
  try {
    for (const [platform, arch, suffix] of installers) {
      const target = platform + '-' + arch
      const installerSha256 = hash('EchoFlow-AgentMates-1.10.0-' + suffix)
      hashes.set('EchoFlow-AgentMates-1.10.0-' + suffix, installerSha256)
      writeFileSync(join(dir, 'upgrade-' + target + '.json'), JSON.stringify({
        schemaVersion: 1, status: 'passed', nativeArch: arch, releaseSha: candidateSha, target, installerSha256,
        runId: 19, runAttempt: target === 'windows-x64' ? 2 : 1, upgradedVersion: '1.10.0', relaunchVersion: '1.10.0',
        previousVersion: '1.9.0', previousSha256: hash('EchoFlow-AgentMates-1.9.0-' + suffix),
        sessionId: crypto.randomUUID(), messageId: crypto.randomUUID(), sessionReopened: true, contentVerified: true,
      }))
    }
    verify()
    for (const [change, reason] of [
      [{ run_id: 18 }, 'run mismatch'], [{ candidate_version: '1.10.1' }, 'run mismatch'],
      [{ candidate_sha: priorSha }, 'run mismatch'], [{ candidate_sha: undefined }, 'candidate_sha'],
    ] as const) {
      expect(() => verifySmokeReports(dir, candidate, '1.10.0', hashes, '1.9.0', { ...frozen, ...change })).toThrow(reason)
    }
    const bound = { ...frozen, candidate_draft_id: 42 }
    const receipt = { ...candidate, tag: 'v1.10.0', release_id: 42, workflow_sha: 'c'.repeat(40) }
    verifySmokeReports(dir, receipt, '1.10.0', hashes, '1.9.0', bound)
    for (const [change, reason] of [
      [{ release_id: 43 }, 'candidate draft'], [{ tag: 'v1.10.1' }, 'tag'],
      [{ workflow_sha: 'short' }, 'workflow_sha'], [{ run_attempt: Number.MAX_SAFE_INTEGER + 1 }, 'run_attempt'],
    ] as const) {
      expect(() => verifySmokeReports(dir, { ...receipt, ...change }, '1.10.0', hashes, '1.9.0', bound)).toThrow(reason)
    }
    const path = join(dir, 'upgrade-windows-x64.json')
    const valid = JSON.parse(readFileSync(path, 'utf8'))
    const duplicate = join(dir, 'upgrade-windows-x64-copy.json')
    writeFileSync(duplicate, JSON.stringify(valid))
    expect(verify).toThrow('Unexpected upgrade reports')
    rmSync(duplicate)
    for (const change of [{ target: 'windows-arm64' }, { runId: 18 }, { runAttempt: 3 }, { releaseSha: priorSha },
      { runAttempt: 1, installerSha256: hash('EchoFlow-AgentMates-1.10.0-win-arm64.exe') },
      { runAttempt: 1, previousSha256: hash('EchoFlow-AgentMates-1.9.0-win-arm64.exe') },
      { nativeArch: 'arm64' }, { upgradedVersion: '1.10.1' }, { relaunchVersion: '1.9.0' },
      { previousVersion: '1.8.0' }, { previousSha256: 'a'.repeat(64) }, { installerSha256: 'b'.repeat(64) },
      { contentVerified: false }, { sessionReopened: false }]) {
      writeFileSync(path, JSON.stringify({ ...valid, ...change }))
      expect(verify).toThrow('windows-x64')
    }
    rmSync(path)
    expect(verify).toThrow('upgrade-windows-x64.json')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('macOS shutdown distinguishes a reaped group from a surviving child and incomplete evidence', () => {
  expect(hasLiveGroup(123, ' 123 Z+\n 777 S\n')).toBe(false)
  expect(hasLiveGroup(123, ' 777 R\n')).toBe(false)
  expect(hasLiveGroup(123, ' 123 Z\n 123 S+\n')).toBe(true)
  expect(() => hasLiveGroup(123, '')).toThrow()
  expect(() => hasLiveGroup(123, '123\n')).toThrow()
})

test('all six upgrade targets bind unique original digests and the correct candidate architecture', async () => {
  const digests = new Set<string>()
  for (const arch of ['arm64', 'x64']) {
    for (const [platform, suffix] of [
      ['darwin', `mac-${arch}.dmg`],
      ['linux', `linux-${arch === 'x64' ? 'x86_64' : arch}.AppImage`],
      ['win32', `win-${arch}.exe`],
    ]) {
      const pkg = upgradePackages(platform, arch)
      expect(pkg.previous.endsWith(`-0.7.7-${suffix}`)).toBe(true)
      expect(pkg.candidate).toBe(`EchoFlow-AgentMates-0.8.0-${suffix}`)
      expect(pkg.sha256).toMatch(/^[a-f0-9]{64}$/)
      digests.add(pkg.sha256)
    }
  }
  expect(digests.size).toBe(6)
  expect(upgradePackages('darwin', 'arm64').sha256).toBe('9963f83554f53fa0f7e0122cd01823233156e7629730c35ef9f7bcfacc0a37b1')
  expect(upgradePackages('darwin', 'x64').sha256).toBe('6d63c8965982e618ca402e8dad995e16c44330a8f5f308ac8302b7a8aa1bbb0b')
  expect(() => upgradePackages('linux', 'ia32')).toThrow('architecture')
  expect(() => upgradePackages('freebsd', 'arm64')).toThrow('platform')
  const { createHash } = await import('node:crypto')
  const bytes = await Bun.file(script).arrayBuffer()
  expect(await sha256File(script)).toBe(createHash('sha256').update(new Uint8Array(bytes)).digest('hex'))
})

test.each(['success', 'copy failure', 'wrong version', 'wrong architecture', 'detach failure'])('DMG installation: %s', scenario => {
  const dir = mkdtempSync(join(tmpdir(), 'upgrade dmg-'))
  const mount = join(dir, 'volume')
  const file = join(dir, 'candidate.dmg')
  const calls: string[][] = []
  const run = (tool: string, args: string[]) => {
    calls.push([tool, ...args])
    if (args[0] === 'attach') mkdirSync(join(mount, 'Desktop App.app'))
    if (tool === '/usr/bin/ditto' && scenario === 'copy failure') throw new Error('Copy failed')
    if (args[0] === 'detach' && scenario === 'detach failure') throw new Error('Detach failed')
    if (tool === '/usr/bin/lipo' && scenario === 'wrong architecture') throw new Error('Unsupported architecture')
    if (args[1] === 'CFBundleShortVersionString') return scenario === 'wrong version' ? '0.7.7' : '0.8.0'
    if (args[1] === 'CFBundleExecutable') return 'Desktop App'
    return ''
  }
  try {
    const install = () => installDmg(file, dir, '0.8.0', run)
    if (scenario === 'success') {
      expect(install()[0]).toBe(join(dir, 'Desktop App.app', 'Contents', 'MacOS', 'Desktop App'))
      expect(calls.at(-1)?.slice(2)).toEqual(['-verify_arch', process.arch === 'x64' ? 'x86_64' : 'arm64'])
    } else {
      expect(install).toThrow(/Copy failed|Detach failed|Unexpected DMG version|Unsupported architecture/)
    }
    expect(calls.slice(0, 4)).toEqual([
      ['/usr/bin/hdiutil', 'verify', file],
      ['/usr/bin/hdiutil', 'attach', '-readonly', '-nobrowse', '-mountpoint', mount, file],
      ['/usr/bin/ditto', join(mount, 'Desktop App.app'), join(dir, 'Desktop App.app')],
      ['/usr/bin/hdiutil', 'detach', mount],
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rejects non-CI execution before inspecting packages', () => {
  const result = Bun.spawnSync([process.execPath, 'run', script], { env: { CI: 'false' } })
  expect(result.exitCode).not.toBe(0)
  expect(result.stderr.toString()).toContain('requires CI')
})

test.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')('rejects lossy run identities before launching an upgrade', () => {
  const dir = mkdtempSync(join(tmpdir(), 'upgrade-identity-'))
  try {
    const extension = process.platform === 'linux' ? '.AppImage' : '.dmg'
    const previous = join(dir, 'previous' + extension)
    const candidate = join(dir, 'candidate' + extension)
    const report = join(dir, 'upgrade.json')
    writeFileSync(previous, 'old')
    writeFileSync(candidate, 'new')
    for (const field of ['GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT']) {
      const result = Bun.spawnSync([process.execPath, '--no-env-file', script, previous, candidate, process.arch, '1.9.0', '1.10.0'], {
        env: {
          CI: 'true', HOME: dir, CLAUDE_CONFIG_DIR: dir, TMPDIR: join(dir, 'absent'), PATH: process.env.PATH,
          UPGRADE_REPORT: report, RELEASE_SHA: candidateSha, GITHUB_RUN_ID: '19', GITHUB_RUN_ATTEMPT: '2',
          [field]: '9007199254740993',
        },
      })
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr.toString()).toContain('Invalid upgrade run')
      expect(existsSync(report)).toBe(false)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('requires a visible window, healthy sidecar and HTML from the recorded port', async () => {
  let status = 'starting'
  let page = 'starting'
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: req => new URL(req.url).pathname === '/health' ? Response.json({ status }) : new Response(page),
  })
  const dir = mkdtempSync(join(tmpdir(), 'upgrade-probe-'))
  const log = join(dir, 'window')
  const state = join(dir, 'state')
  try {
    writeFileSync(state, JSON.stringify({ lastPort: server.port }))
    const show = (visible: boolean) => writeFileSync(log, JSON.stringify({ reason: 'after-final-show', visible, destroyed: false }))
    show(false)
    await expect(checkReady(log, state)).rejects.toThrow('visible')
    show(true)
    await expect(checkReady(log, state)).rejects.toThrow()
    status = 'ok'
    await expect(checkReady(log, state)).rejects.toThrow()
    page = '<html></html>'
    expect(await checkReady(log, state)).toBe(server.port)
  } finally {
    server.stop(true)
    rmSync(dir, { recursive: true, force: true })
  }
})

test.each(['reconciled', 'still missing', 'other failure', 'unrelated row', 'duplicate'] as const)(
  'checks both upgraded sessions after a degraded index snapshot: %s', async variant => {
    const fixture = (sessionId: string) => ({
      sessionId, messageId: sessionId + '-message', content: sessionId + '-content', relative: sessionId + '.jsonl', data: '',
    })
    const shared = fixture('shared')
    const profile = fixture('profile')
    const opened: string[] = []
    let polls = 0
    let now = 0
    using clock = spyOn(Date, 'now').mockImplementation(() => now)
    using request = spyOn(globalThis, 'fetch').mockImplementation(offlineFetch(async input => {
      const url = new URL(String(input))
      const path = url.pathname + url.search
      if (path === '/api/status') return Response.json({ status: 'ok', version: '0.9.1' })
      if (path === '/api/status/diagnostics') return Response.json({ platform: process.platform, arch: process.arch, configDir: tmpdir() })
      if (path === '/api/sessions') {
        polls++
        if (variant === 'still missing' && polls === 2) now += 10_000
        const index = { state: 'degraded', indexed: 3, lastErrorCode: variant === 'other failure' ? 'SQLITE_CORRUPT' : 'LOCAL_INDEX_SOURCE_CHANGED' }
        const sessions = [{ id: variant === 'unrelated row' ? 'foreign' : profile.sessionId }]
        if (polls > 1 && variant !== 'still missing') sessions.push({ id: shared.sessionId })
        if (variant === 'duplicate') sessions.push({ id: profile.sessionId })
        return Response.json({ sessions, index })
      }
      const session = [shared, profile].find(item => path === '/api/sessions/' + item.sessionId + '/messages?mode=full')
      if (!session) throw new Error('Unexpected request ' + path)
      opened.push(session.sessionId)
      return Response.json({ messages: [{ type: 'user', id: session.messageId, content: session.content }], page: { historyComplete: true } })
    }))
    const result = verifyLaunch(32222, '0.9.1', '0.9.1', new AbortController().signal, tmpdir(), { shared, profile })
    if (variant === 'reconciled') {
      expect((await result).history.messageId).toBe(shared.messageId)
      expect(opened).toEqual(['shared', 'profile'])
    } else {
      await expect(result).rejects.toThrow(variant === 'duplicate' ? 'duplicate session' : 'session list missing original session')
      expect(opened).toEqual([])
    }
    expect(polls).toBe(variant === 'reconciled' || variant === 'still missing' ? 2 : 1)
  },
)

function upgradeCli(dir: string) {
  const temp = join(dir, 'tmp')
  mkdirSync(temp)
  const previous = join(dir, 'previous.AppImage')
  const candidate = join(dir, 'candidate.AppImage')
  const report = join(dir, 'upgrade.json')
  const run = (from = '0.7.7', to = '0.9.1') => {
    rmSync(report, { force: true })
    const result = Bun.spawnSync([process.execPath, '--no-env-file', script, previous, candidate, process.arch, from, to], {
      env: { CI: 'true', HOME: dir, TMPDIR: temp, DISPLAY: ':fixture', PATH: process.env.PATH, CLAUDE_CONFIG_DIR: dir,
        UPGRADE_REPORT: report, RELEASE_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '19', GITHUB_RUN_ATTEMPT: '2' },
      timeout: 15_000,
    })
    if (result.exitCode !== 0) expect(existsSync(report)).toBe(false)
    return result
  }
  type Damage = 'settings' | 'provider' | 'memory' | 'history' | 'version' | 'platform' | 'arch' | 'session' | 'content' | 'message' | 'partial'
    | 'root' | 'source' | 'copy' | 'fallback' | 'profile-message' | 'duplicate' | 'delayed-index'
  function fixture(file: string, damage?: Damage, from = '0.7.7', to = '0.9.1', damageAt = 2) {
    const old = file === previous
    const legacy = old && from === '0.7.7'
    const prefix = legacy ? LEGACY_ENV_PREFIXES[0] : 'ECHOFLOW_'
    writeFileSync(file, `#!/bin/sh
exec bun -e '
const fs = require("node:fs")
const env = process.env
const home = env.HOME
const log = env.${prefix}ELECTRON_WINDOW_SMOKE_LOG
if (env.CI || env.CLAUDE_CONFIG_DIR || !log || home !== process.cwd()) process.exit(2)
const shared = home + "/.claude"
const profile = env.XDG_DATA_HOME + "/${PRODUCT_IDENTITY.configDir}"
if (${from !== '0.7.7'}) {
  const marker = JSON.parse(fs.readFileSync(profile + "/app.json"))
  if (marker.appId !== "${PRODUCT_IDENTITY.appId}" || marker.owner !== "${PRODUCT_IDENTITY.name}") process.exit(6)
}
const root = ${legacy ? 'shared' : 'profile'}
fs.mkdirSync(root, { recursive: true })
const state = root + "/desktop-server-state.json"
if (fs.existsSync(state) || fs.existsSync(log)) process.exit(3)
const marker = home + "/launches"
const count = fs.existsSync(marker) ? Number(fs.readFileSync(marker)) : 0
if ((count === 0) !== ${old}) process.exit(4)
fs.writeFileSync(marker, String(count + 1))
console.log("fixture-pid=" + process.pid)
const historyDamage = count === ${damageAt} ? "${damage ?? ''}" : ""
function transcripts(dir) {
  const projects = dir + "/projects/"
  if (!fs.existsSync(projects)) return []
  const folder = projects + fs.readdirSync(projects)[0] + "/"
  return fs.readdirSync(folder).filter(name => name.endsWith(".jsonl")).map(name => {
    const file = folder + name
    const entry = JSON.parse(fs.readFileSync(file))
    if (entry.version !== "${from}" || name !== entry.sessionId + ".jsonl") process.exit(5)
    return { ...entry, file }
  })
}
const [source] = transcripts(shared)
const db = shared + "/${LEGACY_INTERNAL_DIRNAMES[0]}/db/"
if (${legacy}) {
  const [local] = transcripts(profile)
  if (!source || source.sessionId === local.sessionId || source.uuid === local.uuid ||
      source.message.content === local.message.content || fs.existsSync(db)) process.exit(7)
}
if (count === 1) {
  const internal = profile + "/${PRODUCT_IDENTITY.configDir}"
  if (${from === '0.7.7'}) {
    fs.renameSync(profile + "/${LEGACY_INTERNAL_DIRNAMES[0]}", internal)
    if (historyDamage !== "fallback") fs.copyFileSync(source.file, source.file.replace(shared, profile), fs.constants.COPYFILE_EXCL)
  }
  if (${damage === 'provider'}) {
    const file = internal + "/providers.json"
    const index = JSON.parse(fs.readFileSync(file, "utf8"))
    index.providers[0].models.main = "lost"
    fs.writeFileSync(file, JSON.stringify(index))
  }
}
if (count === 2 && ${damage === 'settings'}) fs.writeFileSync(shared + "/settings.json", "{}")
if (count === 2 && ${damage === 'memory'}) {
  const projects = profile + "/projects/"
  fs.writeFileSync(projects + fs.readdirSync(projects)[0] + "/memory/MEMORY.md", "lost")
}
if (count === 2 && ${damage === 'history'}) {
  fs.writeFileSync(profile + "/scheduled_tasks_log.json", JSON.stringify({ runs: [] }))
}
const entries = transcripts(root)
if (historyDamage === "fallback") entries.push(source)
if (historyDamage === "source") fs.appendFileSync(source.file, " ")
if (historyDamage === "copy") fs.appendFileSync(source.file.replace(shared, profile), " ")
const version = "${legacy ? '999.0.0-local' : old ? from : to}"
let building = ${from === '0.8.0'}
let polls = 0
const delayed = ${damage === 'delayed-index'}
let reconciling = delayed && count === 1
function originalIndex() {
  const { Database } = require("bun:sqlite")
  polls++
  if (polls === 1) {
    // The first 0.7.7 list request can wait on a cold SQLite commit.
    if (delayed) Bun.sleepSync(2100)
    fs.mkdirSync(db, { recursive: true })
    const index = new Database(db + "index-v1.sqlite")
    index.exec("BEGIN")
    index.exec("CREATE TABLE sessions(transcript_path, session_id)")
    index.exec("CREATE TABLE source_files(path, kind, size_bytes, indexed_bytes, prefix_hash, state)")
    index.exec("CREATE TABLE session_entries(transcript_path, message_id, role)")
    index.exec("PRAGMA user_version = 8")
    const size = fs.statSync(source.file).size
    index.run("INSERT INTO sessions VALUES (?, ?)", source.file, source.sessionId)
    index.run("INSERT INTO source_files VALUES (?, ?, ?, ?, ?, ?)", source.file, "transcript", size, size, "fixture", "ready")
    index.run("INSERT INTO session_entries VALUES (?, ?, ?)", source.file, source.uuid, "user")
    index.exec("COMMIT")
    index.close()
  }
  // The list is visible through fallback throughout. First search is missing,
  // then empty, then the locator and finally the public count lag behind.
  if (delayed && polls === 2) fs.writeFileSync(db + "search-index-v1.sqlite", "")
  if (polls === (delayed ? 3 : 1)) {
    const search = new Database(db + "search-index-v1.sqlite")
    search.exec("PRAGMA user_version = 1")
    search.close()
  }
  if (delayed && (polls === 3 || polls === 4)) {
    const index = new Database(db + "index-v1.sqlite")
    index.run("UPDATE session_entries SET message_id = ?", polls === 3 ? "other" : source.uuid)
    index.close()
  }
  return { indexed: delayed && polls === 4 ? 0 : 1 }
}
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => {
  if (req.method !== "GET") return new Response("read only", { status: 405 })
  const path = new URL(req.url).pathname
  if (path === "/health") return Response.json({status:"ok"})
  if (path === "/") return new Response("<html>")
  if (path === "/api/status") return Response.json({ status: "ok", version: count === 2 && ${damage === 'version'} ? "${from}" : version })
  if (path === "/api/status/diagnostics") return Response.json({
    configDir: historyDamage === "root" ? home : root,
    platform: count === 2 && ${damage === 'platform'} ? "darwin" : process.platform,
    arch: count === 2 && ${damage === 'arch'} ? "ia32" : process.arch,
  })
  if (path === "/api/sessions") {
    if (!fs.existsSync(root + "/projects/")) return Response.json({ sessions: [] })
    if (building) {
      building = false
      return Response.json({ sessions: [], index: { state: "building" } })
    }
    if (reconciling) {
      reconciling = false
      return Response.json({ sessions: [{ id: source.sessionId }], index: { state: "ready" } })
    }
    const sessions = entries.map(entry => ({ id: entry.sessionId }))
    if (historyDamage === "session") sessions.find(item => !source || item.id === source.sessionId).id = "wrong"
    if (historyDamage === "duplicate") sessions.push({ id: source.sessionId })
    return Response.json({ sessions, index: ${legacy} ? originalIndex() : undefined })
  }
  const entry = entries.find(item => path === "/api/sessions/" + item.sessionId + "/messages")
  if (entry && new URL(req.url).search === "?mode=full") {
    if (${legacy} && delayed && polls < 5) return new Response("Index not committed", { status: 409 })
    const kind = entry.sessionId === source?.sessionId ? "shared" : "profile"
    console.log("opened-session-on-launch=" + count, kind, entry.sessionId, entry.uuid)
    let damage = historyDamage
    if (kind === "profile" && source) damage = historyDamage === "profile-message" ? "message" : ""
    return Response.json({ messages: [{ type: "user", id: damage === "message" ? "wrong" : entry.uuid,
      content: damage === "content" ? "different" : entry.message.content }], page: { historyComplete: damage !== "partial" } })
  }
  return new Response("unknown route", { status: 404 })
} })
fs.writeFileSync(state, JSON.stringify({ lastPort: server.port }))
fs.writeFileSync(log, JSON.stringify({ reason: "after-final-show", visible: true, destroyed: false }))
'
`)
  }
  return { temp, previous, candidate, report, fixture, run }
}

test.skipIf(process.platform !== 'linux')('CLI binds the 0.9.1 receipt to the shared history read by 0.7.7 and both candidate launches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'upgrade-cli-'))
  try {
    const { previous, candidate, report, fixture, run } = upgradeCli(dir)
    fixture(previous, 'delayed-index')
    fixture(candidate, 'delayed-index')
    const result = run()
    const output = result.stdout.toString()
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    const proof = JSON.parse(readFileSync(report, 'utf8'))
    expect(proof).toMatchObject({
      previousVersion: '0.7.7', previousReportedVersion: '999.0.0-local',
      upgradedVersion: '0.9.1', relaunchVersion: '0.9.1', sessionReopened: true, contentVerified: true,
    })
    for (const count of [0, 1, 2]) {
      expect(output).toContain(`opened-session-on-launch=${count} shared ${proof.sessionId} ${proof.messageId}`)
    }
    expect(output).toContain('opened-session-on-launch=1 profile')
    expect(output).toContain('opened-session-on-launch=2 profile')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)

test.skipIf(process.platform !== 'linux').each([
  [0, 'message', '1.9.0', 'message identity or content mismatch'],
  [0, 'message', '0.7.7', 'message identity or content mismatch'],
  [0, 'root', '0.7.7', 'unexpected session root'],
  [1, 'session', '0.7.7', 'session list missing original session'],
  [1, 'message', '0.7.7', 'message identity or content mismatch'],
  [1, 'content', '0.7.7', 'message identity or content mismatch'],
  [1, 'partial', '0.7.7', 'message identity or content mismatch'],
  [1, 'profile-message', '0.7.7', 'message identity or content mismatch'],
  [1, 'fallback', '0.7.7', 'missing or changed migrated transcript'],
  [1, 'source', '0.7.7', 'changed shared transcript'],
  [2, 'duplicate', '0.7.7', 'duplicate session'],
  [2, 'content', '0.7.7', 'message identity or content mismatch'],
  [2, 'copy', '0.7.7', 'missing or changed migrated transcript'],
  [2, 'profile-message', '0.7.7', 'message identity or content mismatch'],
] as const)('CLI rejects history damage on launch %i only: %s from %s', (launch, damage, from, reason) => {
  const dir = mkdtempSync(join(tmpdir(), 'upgrade-cli-'))
  try {
    const { previous, candidate, fixture, run } = upgradeCli(dir)
    const to = from === '1.9.0' ? '1.10.0' : '0.9.1'
    fixture(previous, damage, from, to, launch)
    fixture(candidate, damage, from, to, launch)
    const failed = run(from, to)
    expect(failed.exitCode, failed.stdout.toString()).not.toBe(0)
    const stage = [from, to, to + '-relaunch'][launch]
    expect(failed.stderr.toString()).toContain(`${stage} ${reason}`)
    expect(failed.stdout.toString().match(/fixture-pid=/g)).toHaveLength(launch + 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)

test.skipIf(process.platform !== 'linux')('CLI runs both generations in one isolated home and detects relaunch data loss', () => {
  const dir = mkdtempSync(join(tmpdir(), 'upgrade-cli-'))
  try {
    const { temp, previous, candidate, report, fixture, run } = upgradeCli(dir)
    fixture(previous)
    fixture(candidate)
    const result = run()
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(result.stdout.toString()).toContain('0.9.1-relaunch')
    expect(result.stdout.toString()).toContain('opened-session-on-launch=1')
    expect(result.stdout.toString()).toContain('opened-session-on-launch=2')
    const pids = [...result.stdout.toString().matchAll(/fixture-pid=(\d+)/g)]
    expect(pids).toHaveLength(3)
    for (const [, pid] of pids) expect(() => process.kill(Number(pid), 0)).toThrow('ESRCH')
    for (const [damage, field] of [
      ['settings', 'shared settings'],
      ['provider', 'provider models'],
      ['memory', 'MEMORY.md'],
      ['history', 'task history'],
    ] as const) {
      fixture(candidate, damage)
      const failed = run()
      const stage = damage === 'provider' ? '0.9.1' : '0.9.1-relaunch'
      expect(failed.exitCode).not.toBe(0)
      expect(failed.stdout.toString()).toContain(stage)
      expect(failed.stderr.toString()).toContain(`${stage} changed ${field}`)
    }
    writeFileSync(previous, `#!/bin/sh
echo '{"reason":"renderer-load-failed"}' > "$${LEGACY_ENV_PREFIXES[0]}ELECTRON_WINDOW_SMOKE_LOG"
exit 9
`)
    const exited = run()
    expect(exited.exitCode).not.toBe(0)
    expect(exited.stderr.toString()).toContain('renderer-load-failed')
    expect(exited.stderr.toString()).toContain('0.7.7 exited early: 9')
    for (const [from, to] of [['0.8.0', '0.8.1'], ['1.9.0', '1.10.0']]) {
      fixture(previous, undefined, from, to)
      fixture(candidate, undefined, from, to)
      const upgraded = run(from, to)
      expect(upgraded.exitCode, upgraded.stderr.toString()).toBe(0)
      expect(upgraded.stdout.toString()).toContain(`${to}-relaunch`)
      expect(upgraded.stdout.toString()).toContain('opened-session-on-launch=0')
      expect(upgraded.stdout.toString()).toContain('opened-session-on-launch=1')
      expect(upgraded.stdout.toString()).toContain('opened-session-on-launch=2')
      expect(upgraded.stdout.toString()).toContain(`linux-${process.arch}`)
      const proof = JSON.parse(readFileSync(report, 'utf8'))
      const hash = (file: string) => new Bun.CryptoHasher('sha256').update(readFileSync(file)).digest('hex')
      expect(proof).toMatchObject({
        schemaVersion: 1, status: 'passed', target: 'linux-' + process.arch, nativeArch: process.arch,
        releaseSha: 'a'.repeat(40), runId: 19, runAttempt: 2, previousVersion: from,
        previousSha256: hash(previous), installerSha256: hash(candidate), upgradedVersion: to, relaunchVersion: to,
        sessionReopened: true, contentVerified: true,
      })
      expect(upgraded.stdout.toString()).toContain(`reopened session ${proof.sessionId} and verified original message ${proof.messageId}`)
    }
    for (const [damage, reason] of [
      ['version', 'installed version'], ['platform', 'platform'], ['arch', 'architecture'],
      ['session', 'session list'], ['content', 'message'], ['message', 'message'], ['partial', 'message'],
    ] as const) {
      fixture(candidate, damage, '1.9.0', '1.10.0')
      const failed = run('1.9.0', '1.10.0')
      expect(failed.exitCode).not.toBe(0)
      expect(failed.stderr.toString()).toContain(`1.10.0-relaunch ${reason}`)
    }
    for (const from of ['1.10.0', '1.11.0', '1.8.0-beta', '0.7.6']) {
      expect(run(from, '1.10.0').stderr.toString()).toContain('older')
    }
    expect(readdirSync(temp)).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 35_000)
