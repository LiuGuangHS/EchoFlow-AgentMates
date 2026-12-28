import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LEGACY_ENV_PREFIXES, LEGACY_INTERNAL_DIRNAMES } from '../../../src/shared/brandCompatibility'
import { PRODUCT_IDENTITY } from '../../../src/utils/productIdentity.generated'
import { checkReady, hasLiveGroup, installDmg } from './upgrade'
import { sha256File, upgradePackages } from './previous'

const script = join(import.meta.dir, 'upgrade.ts')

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

test.skipIf(process.platform !== 'linux')('CLI runs both generations in one isolated home and detects relaunch data loss', () => {
  const dir = mkdtempSync(join(tmpdir(), 'upgrade-cli-'))
  const temp = join(dir, 'tmp')
  const previous = join(dir, 'previous.AppImage')
  const candidate = join(dir, 'candidate.AppImage')
  const report = join(dir, 'upgrade.json')
  const run = (from = '0.7.7', to = '0.8.0') => {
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
  function fixture(file: string, damage?: Damage, from = '0.7.7', to = '0.8.0') {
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
if (count === 1) {
  const internal = profile + "/${PRODUCT_IDENTITY.configDir}"
  if (${from === '0.7.7'}) fs.renameSync(profile + "/${LEGACY_INTERNAL_DIRNAMES[0]}", internal)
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
const projects = profile + "/projects/"
const folder = projects + fs.readdirSync(projects)[0] + "/"
const entry = JSON.parse(fs.readFileSync(folder + fs.readdirSync(folder).find(name => name.endsWith(".jsonl"))))
if (entry.version !== "${from}") process.exit(5)
const version = "${legacy ? '999.0.0-local' : old ? from : to}"
let building = ${from === '0.8.0'}
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => {
  const path = new URL(req.url).pathname
  if (path === "/health") return Response.json({status:"ok"})
  if (path === "/") return new Response("<html>")
  if (path === "/api/status") return Response.json({ status: "ok", version: count === 2 && ${damage === 'version'} ? "${from}" : version })
  if (path === "/api/status/diagnostics") return Response.json({
    platform: count === 2 && ${damage === 'platform'} ? "darwin" : process.platform,
    arch: count === 2 && ${damage === 'arch'} ? "ia32" : process.arch,
  })
  if (path === "/api/sessions") {
    if (building) {
      building = false
      return Response.json({ sessions: [], index: { state: "building" } })
    }
    return Response.json({ sessions: [{ id: ${damage === 'session'} ? "wrong" : entry.sessionId }] })
  }
  if (path === "/api/sessions/" + entry.sessionId + "/messages" && new URL(req.url).search === "?mode=full") {
    console.log("opened-session-on-launch=" + count)
    return Response.json({ messages: [{ type: "user", id: ${damage === 'message'} ? "wrong" : entry.uuid,
      content: ${damage === 'content'} ? "different" : entry.message.content }], page: { historyComplete: ${damage !== 'partial'} } })
  }
  return new Response("unknown route", { status: 404 })
} })
fs.writeFileSync(state, JSON.stringify({ lastPort: server.port }))
fs.writeFileSync(log, JSON.stringify({ reason: "after-final-show", visible: true, destroyed: false }))
'
`)
  }
  try {
    mkdirSync(temp)
    fixture(previous)
    fixture(candidate)
    const result = run()
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(result.stdout.toString()).toContain('0.8.0-relaunch')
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
      const stage = damage === 'provider' ? '0.8.0' : '0.8.0-relaunch'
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
