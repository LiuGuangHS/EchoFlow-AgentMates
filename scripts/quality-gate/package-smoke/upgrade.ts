#!/usr/bin/env bun

import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { classifyLocalIndexFailure } from '../../../src/server/services/localIndex/recovery'
import { LEGACY_ENV_PREFIXES, LEGACY_INTERNAL_DIRNAMES } from '../../../src/shared/brandCompatibility'
import { buildEchoFlowOwnershipMarker, getDefaultEchoFlowConfigDir } from '../../../src/utils/echoFlowConfigRoot'
import { PRODUCT_IDENTITY } from '../../../src/utils/productIdentity.generated'
import { sanitizePath } from '../../../src/utils/sessionStoragePortable'
import { createOfflineTestEnvironment } from '../../pr/test-environment'
import { buildSandboxLaneEnv, fingerprintUserState } from '../sandbox'

const legacyVersion = '0.7.7'

export async function sha256File(file: string) {
  const hash = new Bun.CryptoHasher('sha256')
  for await (const chunk of Bun.file(file).stream()) hash.update(chunk)
  return hash.digest('hex')
}

export function isSupportedPrevious(previous: string, candidate: string) {
  const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
  return stable.test(previous) && stable.test(candidate) &&
    Bun.semver.order(previous, legacyVersion) >= 0 && Bun.semver.order(previous, candidate) < 0 &&
    (candidate !== '0.8.0' || previous === legacyVersion)
}

export function installDmg(file: string, directory: string, version: string, run: (tool: string, args: string[]) => string) {
  const mount = join(directory, 'volume')
  mkdirSync(mount)
  const device = statSync(mount).dev
  const mounted = () => (statSync(mount, { throwIfNoEntry: false })?.dev ?? device) !== device
  const hdiutil = '/usr/bin/hdiutil'
  run(hdiutil, ['verify', file])
  let attached = false
  let app: string
  try {
    run(hdiutil, ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, file])
    attached = true
    const apps = readdirSync(mount, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name.endsWith('.app'))
    assert.equal(apps.length, 1, `Expected one application in ${basename(file)}`)
    app = join(directory, apps[0].name)
    run('/usr/bin/ditto', [join(mount, apps[0].name), app])
  } finally {
    // A timed-out attach can already have mounted the volume.
    if (attached || mounted()) {
      try {
        run(hdiutil, ['detach', mount])
      } catch (error) {
        if (!mounted()) throw error
        run(hdiutil, ['detach', '-force', mount])
      }
      assert(!mounted(), `DMG still mounted at ${mount}`)
    }
  }
  const contents = join(app, 'Contents')
  const plist = (key: string) => run('/usr/bin/plutil', ['-extract', key, 'raw', join(contents, 'Info.plist')])
  assert.equal(plist('CFBundleShortVersionString'), version, 'Unexpected DMG version')
  const executable = plist('CFBundleExecutable')
  assert(executable && basename(executable) === executable, 'Invalid bundle executable')
  const binary = join(contents, 'MacOS', executable)
  run('/usr/bin/lipo', [binary, '-verify_arch', process.arch === 'x64' ? 'x86_64' : 'arm64'])
  return [binary, '--use-mock-keychain']
}

function install(file: string, directory: string, env: NodeJS.ProcessEnv, version: string) {
  mkdirSync(directory)
  if (process.platform === 'linux') {
    const image = join(directory, 'desktop.AppImage')
    copyFileSync(file, image)
    chmodSync(image, 0o700)
    const command = [image, '--no-sandbox', '--password-store=basic']
    return env.DISPLAY ? command : ['xvfb-run', '-a', ...command]
  }

  return installDmg(file, directory, version, (tool, args) =>
    execFileSync(tool, args, { cwd: directory, env, encoding: 'utf8', timeout: 120_000 }).trim())
}

async function request(port: number, path: string, signal = AbortSignal.timeout(2000)) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    redirect: 'error', signal,
  })
  assert.equal(response.status, 200, `${path} returned HTTP ${response.status}`)
  return response.text()
}

export async function checkReady(log: string, state: string) {
  const snapshots = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert(snapshots.some(s => s.reason === 'after-final-show' && s.visible === true && s.destroyed === false),
    'Waiting for visible Electron window')
  const { lastPort } = JSON.parse(readFileSync(state, 'utf8'))
  assert(Number.isInteger(lastPort) && lastPort > 0 && lastPort <= 65535, 'Invalid server port')
  assert.equal(JSON.parse(await request(lastPort, '/health')).status, 'ok')
  assert.match(await request(lastPort, '/'), /<html\b/i)
  return lastPort
}

type SessionFixture = { sessionId: string; messageId: string; content: string; relative: string; data: string }
type UpgradeSessions = { profile: SessionFixture; shared?: SessionFixture }

// The original can serve JSONL before committing its index. Search starts later,
// and migration needs both databases. Only the installed application writes them.
function legacyIndexReady(root: string, session: SessionFixture) {
  const directory = join(root, LEGACY_INTERNAL_DIRNAMES[0], 'db')
  for (const name of ['index-v1.sqlite', 'search-index-v1.sqlite']) {
    const file = join(directory, name)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile() || !stat.size) return false
    try {
      using db = new Database(file, { readonly: true })
      if (!db.query('SELECT 1 FROM pragma_user_version WHERE user_version > 0').get()) return false
      if (name !== 'index-v1.sqlite') continue
      const entry = db.query(`
        SELECT 1 FROM sessions s
        JOIN source_files f ON f.path = s.transcript_path
        JOIN session_entries e ON e.transcript_path = s.transcript_path
        WHERE s.transcript_path = ? AND s.session_id = ? AND e.message_id = ? AND e.role = 'user'
          AND f.kind = 'transcript' AND f.state = 'ready' AND f.prefix_hash <> ''
          AND f.size_bytes = ? AND f.indexed_bytes = f.size_bytes
      `).get(join(root, session.relative), session.sessionId, session.messageId, Buffer.byteLength(session.data))
      if (!entry) return false
    } catch (error) {
      if (classifyLocalIndexFailure(error) === 'SQLITE_BUSY') return false
      throw error
    }
  }
  return true
}

export async function verifyLaunch(
  port: number, stage: string, version: string, signal: AbortSignal, root: string, { profile, shared }: UpgradeSessions,
) {
  const status = JSON.parse(await request(port, '/api/status'))
  const diagnostics = JSON.parse(await request(port, '/api/status/diagnostics'))
  assert.equal(status.status, 'ok')
  // The pinned original predates the desktop APP_VERSION injection.
  assert(status.version === version || (version === legacyVersion && status.version === '999.0.0-local'),
    `${stage} installed version mismatch: ${status.version}`)
  assert.equal(diagnostics.platform, process.platform, `${stage} platform mismatch`)
  assert.equal(diagnostics.arch, process.arch, `${stage} architecture mismatch`)
  const target = `${process.platform === 'darwin' ? 'macos' : 'linux'}-${process.arch}`
  console.log(`[upgrade] ${stage} ${target} installed ${version}, reported ${status.version}, window and server ready on port ${port}`)
  if (shared) assert.equal(diagnostics.configDir, root, `${stage} unexpected session root`)
  const legacy = version === legacyVersion
  const original = shared ?? profile
  const checkBoth = shared && !legacy
  const expected = checkBoth ? [original, profile] : [original]

  // 0.7.7 gives the primary index up to 30 seconds before starting search.
  const deadline = Date.now() + (legacy ? 45_000 : 10_000)
  while (true) {
    signal.throwIfAborted()
    // A cold 0.7.7 list can wait for the index writer. Bound each read by
    // the remaining index budget, including cancellation during the request.
    const remaining = Math.max(1, deadline - Date.now())
    const timeout = AbortSignal.timeout(Math.min(legacy ? 10_000 : 2000, remaining))
    const list = JSON.parse(await request(port, '/api/sessions', AbortSignal.any([signal, timeout])))
    let listed = 0
    for (const session of expected) {
      const matches = list.sessions.filter((item: { id: string }) => item.id === session.sessionId)
      assert(matches.length <= 1, `${stage} duplicate session ${session.sessionId}`)
      listed += matches.length
    }
    const indexed = !legacy || (Number.isSafeInteger(list.index?.indexed) && list.index.indexed > 0 && legacyIndexReady(root, original))
    if (listed === expected.length && indexed) break
    // The API samples index status after listing. Reconciliation of the retained
    // 0.7.7 source can finish while the list still contains just one fixture.
    const partialImport = checkBoth && listed === 1 && list.sessions.length === 1 &&
      list.index?.state === 'degraded' && list.index.lastErrorCode === 'LOCAL_INDEX_SOURCE_CHANGED'
    // An imported index can still report ready while reconciling its old paths.
    const reconciling = list.index?.state === 'building' || (checkBoth && list.index?.state === 'ready') || partialImport
    assert(Date.now() < deadline && (!indexed || reconciling),
      indexed ? `${stage} session list missing original session` : `${stage} original session or search index not ready`)
    await Bun.sleep(250)
  }
  async function reopen(session: SessionFixture) {
    signal.throwIfAborted()
    const history = JSON.parse(await request(port, `/api/sessions/${session.sessionId}/messages?mode=full`))
    const message = history.messages?.[0]
    assert(history.page?.historyComplete === true && Array.isArray(history.messages) && history.messages.length === 1 &&
      message?.type === 'user' && message.id === session.messageId && message.content === session.content,
      `${stage} message identity or content mismatch for ${session.sessionId}`)
    console.log(`[upgrade] ${stage} ${target} reopened session ${session.sessionId} and verified original message ${message.id}`)
    return { sessionId: session.sessionId, messageId: message.id, sessionReopened: true, contentVerified: true }
  }
  const history = await reopen(original)
  if (checkBoth) await reopen(profile)
  return { version: status.version, history }
}

// Storage validation starts a separate group. Match only its leader and the private request path.
function validationGroups(root: string) {
  const requests = join(root, PRODUCT_IDENTITY.configDir, 'migrations')
  const rows = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,pgid=,command='], {
    encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024,
  })
  const groups: number[] = []
  for (const row of rows.split('\n')) {
    const match = row.match(/^\s*(\d+)\s+(\d+)\s+/)
    if (!match || match[1] !== match[2]) continue
    if (row.includes(` --echoflow-storage-validation-request=${requests}/`) && row.includes('/native-validation-')) {
      groups.push(Number(match[1]))
    }
  }
  return groups
}

export function hasLiveGroup(pid: number, listing: string) {
  for (const row of listing.trim().split('\n')) {
    const match = /^\s*(\d+)\s+(\S+)\s*$/.exec(row)
    assert(match, 'Incomplete process group evidence')
    if (Number(match[1]) === pid && !match[2].startsWith('Z')) return true
  }
  return false
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0) {
  assert(Number.isSafeInteger(pid) && pid > 1, 'Invalid process group')
  try {
    process.kill(-pid, signal)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    // Darwin may return EPERM during teardown. Verify group membership
    // independently before considering the detached Electron process gone.
    if (process.platform === 'darwin' && (error as NodeJS.ErrnoException).code === 'EPERM') {
      const listing = execFileSync('/bin/ps', ['-ax', '-o', 'pgid=,stat='], { encoding: 'utf8', timeout: 5000 })
      if (!hasLiveGroup(pid, listing)) return false
      if (signal === 0) return true
    }
    throw error
  }
}

async function stopGroup(pid: number) {
  // Electron handles SIGINT as a clean quit and releases its profile locks.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGKILL'] as const) {
    if (!signalGroup(pid, signal)) return
    for (let i = 0; i < 50; i++) {
      await Bun.sleep(100)
      if (!signalGroup(pid, 0)) return
    }
  }
  throw new Error(`Process group ${pid} survived cleanup`)
}

function diagnostics(stage: string, root: string, log: string, home: string) {
  const internal = stage === legacyVersion ? LEGACY_INTERNAL_DIRNAMES[0] : PRODUCT_IDENTITY.configDir
  const host = join(root, internal, 'diagnostics', 'electron-host.log')
  const tail = (file: string) => {
    try {
      return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-4).join('\n').slice(-1500).replaceAll(home, '[HOME]')
    } catch {
      return '(unavailable)'
    }
  }
  const markers = new Set([getDefaultEchoFlowConfigDir({ homeDir: home, env: {} })])
  if (process.platform === 'darwin') markers.add(join(home, 'Library', 'Application Support', PRODUCT_IDENTITY.storageName))
  for (const directory of markers) {
    try {
      const { owner, appId, schemaVersion } = JSON.parse(readFileSync(join(directory, 'app.json'), 'utf8'))
      console.error('[upgrade] Storage marker', basename(directory), JSON.stringify({ owner, appId, schemaVersion }))
    } catch {
      console.error('[upgrade] Missing or unreadable storage marker', basename(directory))
    }
  }
  console.error(`[upgrade] ${stage} window log: ${tail(log)}\nHost diagnostics: ${tail(host)}`)
}

async function launch(
  command: string[], version: string, env: Record<string, string>, signal: AbortSignal,
  sessions: UpgradeSessions, stage = version,
) {
  signal.throwIfAborted()
  const legacy = version === legacyVersion
  const root = legacy ? join(env.HOME, '.claude') : getDefaultEchoFlowConfigDir({ homeDir: env.HOME, env })
  const state = join(root, 'desktop-server-state.json')
  const log = join(env.HOME, `${stage}.jsonl`)
  const prefix = legacy ? LEGACY_ENV_PREFIXES[0] : 'ECHOFLOW_'
  rmSync(state, { force: true })
  const [executable, ...args] = command
  const child = spawn(executable, args, {
    cwd: env.HOME, detached: true, stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...env, [`${prefix}ELECTRON_WINDOW_SMOKE_LOG`]: log },
  })
  let failure: Error | undefined
  const closed = new Promise<void>(resolve => {
    child.once('close', () => resolve())
    child.once('error', error => { failure = error })
  })
  const deadline = Date.now() + 90_000
  try {
    while (true) {
      signal.throwIfAborted()
      if (failure) throw failure
      assert(child.exitCode === null && child.signalCode === null, `${stage} exited early: ${child.exitCode ?? child.signalCode}`)
      let port: number
      try {
        port = await checkReady(log, state)
      } catch (error) {
        if (Date.now() >= deadline) throw new Error(`${stage} readiness timed out`, { cause: error })
        await Bun.sleep(250)
        continue
      }
      const result = await verifyLaunch(port, stage, version, signal, root, sessions)
      if (child.exitCode === null && child.signalCode === null) return result
    }
  } catch (error) {
    diagnostics(stage, root, log, env.HOME)
    throw error
  } finally {
    if (child.pid) {
      try {
        await stopGroup(child.pid)
        await closed
      } finally {
        if (!legacy) {
          for (const group of validationGroups(root)) await stopGroup(group)
        }
      }
    }
  }
}

function seedProfile(env: Record<string, string>, id: string, previousVersion: string) {
  const currentRoot = () => getDefaultEchoFlowConfigDir({ homeDir: env.HOME, env })
  const legacy = previousVersion === legacyVersion
  const previousRoot = legacy && process.platform === 'darwin'
    ? join(env.HOME, 'Library', 'Application Support', PRODUCT_IDENTITY.storageName)
    : currentRoot()
  const project = join(env.HOME, 'project')
  mkdirSync(project)
  const projectData = join('projects', sanitizePath(project))
  const startedAt = '2026-01-01T00:00:01Z'
  function sessionFixture(content: string): SessionFixture {
    const sessionId = crypto.randomUUID()
    const messageId = crypto.randomUUID()
    const relative = join(projectData, sessionId + '.jsonl')
    const data = JSON.stringify({
      type: 'user', sessionId, uuid: messageId, parentUuid: null, timestamp: startedAt,
      cwd: project, version: previousVersion, isSidechain: false, userType: 'external', message: { role: 'user', content },
    }) + '\n'
    return { sessionId, messageId, content, relative, data }
  }
  const profile = sessionFixture(id)
  // 0.7.7's REST chat endpoint only queues a turn. Seed the on-disk user
  // message before startup so the original sidecar discovers and indexes it.
  const shared = legacy ? sessionFixture(crypto.randomUUID()) : undefined
  const sharedRoot = join(env.HOME, '.claude')
  if (shared) {
    mkdirSync(join(sharedRoot, projectData), { recursive: true })
    writeFileSync(join(sharedRoot, shared.relative), shared.data, { mode: 0o600, flag: 'wx' })
  }
  const provider = {
    id, name: 'Upgrade fixture', presetId: 'custom', apiKey: 'fixture-only', baseUrl: 'http://127.0.0.1:1',
    models: { main: 'fixture', haiku: 'fixture', sonnet: 'fixture', opus: 'fixture' },
  }
  const task = {
    id, name: 'Fixture', cron: '0 0 1 1 *', prompt: 'offline', enabled: false, createdAt: 1767225600000,
    revision: 1, scheduleState: 'completed', completedAt: '2026-01-01T00:00:02Z',
  }
  const history = {
    id: crypto.randomUUID(), taskId: id, sessionId: profile.sessionId, taskName: task.name, prompt: task.prompt,
    startedAt, completedAt: task.completedAt, status: 'completed', output: id, exitCode: 0,
  }
  const preserved = {
    [profile.relative]: profile.data,
    [join(projectData, 'memory', 'MEMORY.md')]: '# Fixture\n' + id,
    'agents/fixture.md': '---\nname: fixture\ndescription: Offline agent\n---\n' + id,
    'skills/fixture/SKILL.md': '---\nname: fixture\ndescription: Offline skill\n---\n' + id,
    'custom/fixture.txt': id,
  }
  const files = {
    ...preserved,
    ...(!legacy && { 'app.json': buildEchoFlowOwnershipMarker() }),
    [join(legacy ? LEGACY_INTERNAL_DIRNAMES[0] : PRODUCT_IDENTITY.configDir, 'providers.json')]: {
      schemaVersion: 5, activeId: null, providers: [provider], providerOrder: [id], fixture: id,
    },
    'scheduled_tasks.json': { schemaVersion: 1, tasks: [task] },
    'scheduled_tasks_log.json': { runs: [history] },
  }
  for (const [name, value] of Object.entries(files)) {
    const file = join(previousRoot, name)
    mkdirSync(dirname(file), { recursive: true })
    const data = typeof value === 'string' ? value : JSON.stringify(value)
    writeFileSync(file, data, { mode: 0o600, flag: 'wx' })
  }

  function checkProfile(stage: string) {
    const previous = stage === previousVersion
    const root = previous ? previousRoot : currentRoot()
    const internal = previous && legacy ? LEGACY_INTERNAL_DIRNAMES[0] : PRODUCT_IDENTITY.configDir
    const json = (name: string) => JSON.parse(readFileSync(join(root, name), 'utf8'))
    const index = json(join(internal, 'providers.json'))
    const saved = index.providers.find((item: { id: string }) => item.id === id)
    assert(saved, `${stage} lost the legacy provider`)
    for (const [key, value] of Object.entries(provider)) {
      assert.deepEqual(saved[key], value, `${stage} changed provider ${key}`)
    }
    assert.equal(index.fixture, id, `${stage} lost the provider index extension`)
    const stored = json('scheduled_tasks.json').tasks.find((item: { id: string }) => item.id === id)
    assert(stored?.enabled === false && stored.scheduleState === 'completed', `${stage} changed the disabled task`)
    assert.deepEqual(json('scheduled_tasks_log.json').runs, [history], `${stage} changed task history`)
    for (const [name, data] of Object.entries(preserved)) {
      assert(readFileSync(join(root, name)).equals(Buffer.from(data)), `${stage} changed ${basename(name)}`)
    }
    if (shared) {
      const source = join(sharedRoot, shared.relative)
      const copy = join(root, shared.relative)
      const intact = (file: string) => {
        const stat = lstatSync(file, { throwIfNoEntry: false })
        return stat?.isFile() && stat.nlink === 1 && realpathSync(file) === file && readFileSync(file).equals(Buffer.from(shared.data))
      }
      assert(intact(source), `${stage} changed shared transcript`)
      if (previous) assert(!lstatSync(copy, { throwIfNoEntry: false }), 'Shared transcript already present before upgrade')
      else assert(intact(copy), `${stage} missing or changed migrated transcript`)
    }
  }
  return { checkProfile, sessions: { profile, shared } }
}

async function main(args: string[]) {
  assert(process.env.CI === 'true', 'Upgrade smoke requires CI')
  const [previous, candidate, arch, previousVersion, candidateVersion] = args
  assert(args.length === 5 && (arch === 'arm64' || arch === 'x64') && arch === process.arch,
    'Expected previousFile candidateFile nativeArch previousVersion candidateVersion')
  assert(isSupportedPrevious(previousVersion, candidateVersion), 'Expected a supported previous version older than the candidate')
  assert(process.platform === 'darwin' || process.platform === 'linux', 'Expected macOS or Linux')
  const extension = process.platform === 'linux' ? '.AppImage' : '.dmg'
  assert(previous.endsWith(extension) && candidate.endsWith(extension), `Expected ${extension} files`)
  assert(realpathSync(previous) !== realpathSync(candidate), 'Expected distinct packages')
  const { UPGRADE_REPORT, RELEASE_SHA, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = process.env
  const previousSha256 = await sha256File(previous)
  const installerSha256 = await sha256File(candidate)
  assert.notEqual(previousSha256, installerSha256, 'Expected distinct installer digests')
  const runId = Number(GITHUB_RUN_ID)
  const runAttempt = Number(GITHUB_RUN_ATTEMPT)
  if (UPGRADE_REPORT) {
    assert(RELEASE_SHA && /^[0-9a-f]{40}$/.test(RELEASE_SHA), 'Missing upgrade candidate SHA')
    assert([GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT].every(value => value && /^[1-9]\d*$/.test(value)), 'Missing upgrade run')
    assert(Number.isSafeInteger(runId) && Number.isSafeInteger(runAttempt), 'Invalid upgrade run')
  }

  const profiles = process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support')
    : process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  const protectedRoots = [join(homedir(), '.claude'), getDefaultEchoFlowConfigDir(),
    ...PRODUCT_IDENTITY.legacyDesktopNames.map(name => join(profiles, name))]
  const snapshot = () => protectedRoots.map(root => fingerprintUserState(root))
  const before = snapshot()
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-upgrade-')))
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  for (const signal of signals) process.on(signal, cancel)
  let report: string
  try {
    const env = buildSandboxLaneEnv(home, { CFFIXED_USER_HOME: home, NO_PROXY: '127.0.0.1,localhost' }, createOfflineTestEnvironment({}))
    delete env.CLAUDE_CONFIG_DIR
    delete env.CI
    delete env.GITHUB_ACTIONS
    if (process.platform === 'linux' && process.env.DISPLAY) {
      env.DISPLAY = process.env.DISPLAY
      if (process.env.XAUTHORITY) env.XAUTHORITY = process.env.XAUTHORITY
    }

    const shared = join(home, '.claude')
    mkdirSync(shared)
    const settings = join(shared, 'settings.json')
    const sentinel = { id: crypto.randomUUID(), values: [true, 42] }
    writeFileSync(settings, JSON.stringify({ upgradeUnknown: sentinel }), { flag: 'wx', mode: 0o600 })
    const checkSettings = (stage: string) => assert.deepEqual(
      JSON.parse(readFileSync(settings, 'utf8')).upgradeUnknown, sentinel, `${stage} changed shared settings`)
    const { checkProfile, sessions } = seedProfile(env, sentinel.id, previousVersion)
    const old = install(resolve(previous), join(home, 'previous'), env, previousVersion)
    const original = await launch(old, previousVersion, env, controller.signal, sessions)
    checkSettings(previousVersion)
    checkProfile(previousVersion)
    controller.signal.throwIfAborted()
    const next = install(resolve(candidate), join(home, 'candidate'), env, candidateVersion)
    const installed = await launch(next, candidateVersion, env, controller.signal, sessions)
    assert.deepEqual(installed.history, original.history, 'Upgrade reopened different history')
    checkSettings(candidateVersion)
    checkProfile(candidateVersion)
    const relaunchStage = candidateVersion + '-relaunch'
    const restarted = await launch(next, candidateVersion, env, controller.signal, sessions, relaunchStage)
    assert.deepEqual(restarted.history, original.history, 'Relaunch reopened different history')
    checkSettings(relaunchStage)
    checkProfile(relaunchStage)
    controller.signal.throwIfAborted()
    assert(restarted.history, 'Missing reopened session evidence')
    report = JSON.stringify({
      schemaVersion: 1, status: 'passed', target: `${process.platform === 'darwin' ? 'macos' : 'linux'}-${arch}`,
      nativeArch: process.arch, releaseSha: RELEASE_SHA, runId, runAttempt,
      previousVersion, previousReportedVersion: original.version, previousSha256, installerSha256,
      upgradedVersion: installed.version, relaunchVersion: restarted.version, ...restarted.history,
    })
  } finally {
    for (const signal of signals) process.off(signal, cancel)
    for (const stage of ['previous', 'candidate']) {
      const mount = join(home, stage, 'volume')
      const volume = statSync(mount, { throwIfNoEntry: false })
      assert(!volume || volume.dev === statSync(home).dev, `Cannot clean up a mounted DMG: ${mount}`)
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
    assert.deepEqual(snapshot(), before, 'Real user state changed')
  }
  if (UPGRADE_REPORT) writeFileSync(UPGRADE_REPORT, report + '\n', { flag: 'wx' })
  console.log('[upgrade] Shared settings preserved across upgrade and relaunch')
}

if (import.meta.main) await main(process.argv.slice(2))
