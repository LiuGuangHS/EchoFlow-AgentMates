import { describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../pr/test-environment'
import {
  buildDesktopSmokeBrowserEnv,
  DESKTOP_SMOKE_COMPOSER_SELECTOR,
  DESKTOP_SMOKE_RUN_SELECTOR,
  desktopSmokeAppUrl,
  desktopSmokeTextShowsProject,
  executeDesktopSmoke,
  getDesktopSmokePorts,
  resolveAgentBrowserExecutable,
  resolveDesktopSmokeRuntimeSelection,
  resolveDesktopViteExecutable,
  waitForHttp,
} from './execute'

test('allocates distinct server and Vite ports and releases both for startup', async () => {
  const { serverPort, vitePort } = await getDesktopSmokePorts()
  expect(serverPort).not.toBe(vitePort)
  for (const port of [serverPort, vitePort]) {
    expect(port).toBeGreaterThan(0)
    const server = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response() })
    await server.stop(true)
  }
})

test('rejects missing, invalid or identical TCP ports and closes both reservation sockets', async () => {
  for (const pair of [[undefined, 4100], [4100, 0], [4100, 4100], [-1, 4100], [4100, 65536], [4100, 1.5]]) {
    const closed: number[] = []
    let next = 0
    const sockets: { serve(options: { port: number; fetch(): Response }): Pick<Bun.Server<unknown>, 'port' | 'stop'> } = Bun
    const listen = spyOn(sockets, 'serve').mockImplementation(() => {
      const index = next++
      return {
        port: pair[index],
        async stop(force) {
          if (force) closed.push(index)
        },
      }
    })
    try {
      await expect(getDesktopSmokePorts()).rejects.toThrow('two distinct loopback TCP ports')
      expect(closed.sort()).toEqual([0, 1])
    } finally {
      listen.mockRestore()
    }
  }
})

test('a second bind failure releases the first reservation and leaves the occupying listener alone', async () => {
  const serve = Bun.serve
  const bind = (port: number) => serve({ hostname: '127.0.0.1', port, fetch: () => new Response() })
  const occupied = bind(0)
  const first = bind(0)
  try {
    const firstPort = first.port
    const occupiedPort = occupied.port
    if (!firstPort || !occupiedPort) throw new Error('Expected two bound TCP ports')
    const listen = spyOn(Bun, 'serve').mockReturnValueOnce(first).mockImplementationOnce(options => {
      if (options.port !== 0) throw new Error('Expected a dynamic TCP port reservation')
      options.port = occupiedPort
      return serve(options)
    })
    try {
      await expect(getDesktopSmokePorts()).rejects.toMatchObject({ code: 'EADDRINUSE' })
    } finally {
      listen.mockRestore()
    }
    const rebindOccupied = async () => bind(occupiedPort).stop(true)
    await expect(rebindOccupied()).rejects.toMatchObject({ code: 'EADDRINUSE' })
    await bind(firstPort).stop(true)
  } finally {
    await Promise.all([first.stop(true), occupied.stop(true)])
  }
})

test('health probes time out even if a late response succeeds', async () => {
  let now = 1000
  const clock = spyOn(Date, 'now').mockImplementation(() => now)
  let signal: AbortSignal | null | undefined
  const network: { fetch(url: string, options?: RequestInit): Promise<Response> } = globalThis
  const request = spyOn(network, 'fetch').mockImplementation(async (_input, options) => {
    signal = options?.signal
    now += 31_000
    return new Response('ready')
  })
  try {
    await expect(waitForHttp('http://127.0.0.1/health', 30_000)).rejects.toThrow('Timed out waiting')
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(request).toHaveBeenCalledTimes(1)
  } finally {
    request.mockRestore()
    clock.mockRestore()
  }
})

const startupFailures = {
  'listener failure': /reservation failed/,
  'server spawn': /server spawn failed/,
  'Vite spawn': /Vite spawn failed/,
  'occupied server': /server exited.*23/,
  'occupied Vite': /Vite exited.*23/,
  'server exit': /server exited.*0/,
  'late server': /Timed out waiting for http:\/\/127\.0\.0\.1:.*\/health/,
  'late Vite': /Timed out waiting for http:\/\/localhost:/,
  'session failure': /POST .*\/api\/sessions failed with HTTP 500/,
  'restore failure': /POST .*\/api\/sessions failed with HTTP 500/,
}

// IPC orders the bind failure and the early exit relative to the probes.
const smokeChild = `
  try {
    setTimeout(() => process.exit(25), 5000)
    if (process.env.TEST_WAIT_FOR_PROBE === '1') {
      await new Promise(resolve => {
        process.once('message', resolve)
        process.send('waiting')
      })
    }
    const server = Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.TEST_PORT), fetch: () => new Response() })
    if (process.env.TEST_IGNORE_TERM === '1') process.on('SIGTERM', () => {})
    process.on('message', () => process.exit(0))
    const address = 'http://127.0.0.1:' + server.port
    if (process.env.TEST_CHILD === 'server') console.log('[Server] Test API server running at ' + address)
    else console.log('  Local:   http://127.0.0.1:\\x1b[1m' + server.port + '\\x1b[22m/')
  } catch (error) {
    console.error(error.code)
    process.exit(error.code === 'EADDRINUSE' ? 23 : 24)
  }
`

async function checkStartupFailure(fault: keyof typeof startupFailures) {
  const root = mkdtempSync(join(tmpdir(), 'desktop-smoke-startup-'))
  const env = createSandboxedTestEnvironment(join(root, 'home'), { PATH: process.env.PATH! })
  const artifacts = join(root, 'artifacts')
  const vite = join(root, 'desktop', 'node_modules', '.bin', process.platform === 'win32' ? 'vite.exe' : 'vite')
  mkdirSync(dirname(vite), { recursive: true })
  writeFileSync(vite, '')
  mkdirSync(join(root, 'scripts/quality-gate/desktop-smoke/fixtures/chat-edit'), { recursive: true })
  const originalEnv = new Map(['HOME', 'CLAUDE_CONFIG_DIR', 'TMPDIR', 'TEMP', 'TMP'].map(key => [key, process.env[key]]))
  for (const key of originalEnv.keys()) process.env[key] = env[key]

  const children: Bun.ReadableSubprocess[] = []
  const waiting = Promise.withResolvers<void>()
  const ports: number[] = []
  const unexpectedCommands: string[] = []
  const requests: string[] = []
  const modes: string[] = []
  let occupied: Bun.Server<undefined> | undefined
  let now = 1_000
  const clock = spyOn(Date, 'now').mockImplementation(() => now)
  const listen = fault === 'listener failure' ? spyOn(Bun, 'serve').mockImplementationOnce(() => {
    throw new Error('reservation failed')
  }) : undefined
  const spawn = Bun.spawn
  const start = spyOn(Bun, 'spawn').mockImplementation(((command: string[], options: Parameters<typeof Bun.spawn>[1]) => {
    const server = command.includes('src/server/index.ts')
    if (!server && command[0] !== vite) {
      unexpectedCommands.push(command[0])
      throw new Error('unexpected browser launch')
    }
    const port = Number(command[command.indexOf('--port') + 1])
    ports.push(port)
    if (server) {
      expect(options?.env?.SERVER_PORT).toBe(String(port))
      expect(options?.env?.CLAUDE_CONFIG_DIR).toStartWith(env.TMPDIR)
    } else {
      expect(command).toContain('--strictPort')
      expect(options?.env?.VITE_DESKTOP_SERVER_URL).toBe(`http://127.0.0.1:${ports[0]}`)
    }
    if (fault === (server ? 'server spawn' : 'Vite spawn')) throw new Error(`${fault} failed`)
    if ((server && fault === 'occupied server') || (!server && fault === 'occupied Vite')) {
      occupied = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('unrelated') })
    }
    const child = spawn([process.execPath, '--no-env-file', '-e', smokeChild], {
      cwd: root,
      env: {
        ...env,
        TEST_PORT: String(port),
        TEST_CHILD: server ? 'server' : 'Vite',
        TEST_WAIT_FOR_PROBE: !server && fault === 'occupied Vite' ? '1' : '0',
        TEST_IGNORE_TERM: server && fault === 'restore failure' ? '1' : '0',
      },
      stdout: 'pipe',
      stderr: 'pipe',
      ipc(message) {
        if (message === 'waiting') waiting.resolve()
      },
    })
    children.push(child)
    return child
  }) as typeof Bun.spawn)
  const sync = spyOn(Bun, 'spawnSync').mockImplementation(() => {
    unexpectedCommands.push('spawnSync')
    throw new Error('unexpected browser cleanup')
  })
  const network: { fetch(url: string, options?: RequestInit): Promise<Response> } = globalThis
  let cancelled = false
  const request = spyOn(network, 'fetch').mockImplementation(async (url, options) => {
    const path = new URL(url).pathname
    requests.push(path)
    if (fault === 'occupied Vite' && path === '/health') {
      await Promise.race([waiting.promise, children[1].exited])
      children[1].send('bind')
      await children[1].exited
    }
    if (path === '/health' && fault === 'late server') now += 20_000
    if (path === '/' && fault === 'late Vite') now += 30_000
    if (path === '/' && fault === 'server exit') {
      children[0].send('exit')
      await children[0].exited
    }
    if (options?.signal?.aborted) cancelled = true
    if (path === '/api/permissions/mode') {
      if (options?.method === 'PUT') modes.push(JSON.parse(String(options.body)).mode)
      if (fault === 'restore failure' && modes.length === 2) return new Response('restore failed', { status: 409 })
      return Response.json({ mode: 'default' })
    }
    if (path === '/api/sessions') return new Response('fixture failure', { status: 500 })
    return new Response('ready')
  })
  try {
    const result = await executeDesktopSmoke(root, artifacts, 'smoke', 'Smoke', undefined)
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(startupFailures[fault])
    expect(unexpectedCommands).toEqual([])
    expect(readdirSync(env.TMPDIR)).toEqual([])
    const guard = JSON.parse(readFileSync(join(artifacts, 'user-state-guard.json'), 'utf8'))
    expect(guard.realConfigMutations).toEqual([])
    for (const child of children) {
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
      expect(child.stdout.locked).toBe(false)
      expect(child.stderr.locked).toBe(false)
    }
    if (fault === 'occupied Vite' || fault === 'server exit') expect(cancelled).toBe(true)
    if (fault === 'session failure' || fault === 'restore failure') {
      expect(modes).toEqual(['bypassPermissions', 'default'])
      if (fault === 'restore failure') {
        expect(readFileSync(join(artifacts, 'server.log'), 'utf8')).toContain('restore failed')
        if (process.platform !== 'win32') expect(children[0].signalCode).toBe('SIGKILL')
      }
    } else if (fault.endsWith('spawn') || fault === 'listener failure' || fault === 'occupied server') {
      expect(requests).toEqual([])
    } else if (fault === 'late server' || fault === 'occupied Vite') {
      expect(requests).toEqual(['/health'])
    } else {
      expect(requests).toEqual(['/health', '/'])
    }
    if (occupied) {
      expect(occupied.port).toBe(ports[fault === 'occupied server' ? 0 : 1])
      await occupied.stop(true)
    }
    for (const port of ports) {
      const rebound = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response() })
      await rebound.stop(true)
    }
    for (const key of originalEnv.keys()) expect(process.env[key]).toBe(env[key])
  } finally {
    request.mockRestore()
    sync.mockRestore()
    start.mockRestore()
    listen?.mockRestore()
    clock.mockRestore()
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await occupied?.stop(true)
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await child.exited
    }
    rmSync(root, { recursive: true, force: true })
  }
}

for (const fault of Object.keys(startupFailures) as (keyof typeof startupFailures)[]) {
  test(`desktop smoke startup cleans up after ${fault}`, () => checkStartupFailure(fault))
}

test('uses localhost for the browser origin so Windows proxy bypass applies to Vite modules', () => {
  expect(desktopSmokeAppUrl(5173)).toBe('http://localhost:5173')
})

test('targets the ProseMirror composer rendered by the desktop chat input', () => {
  expect(DESKTOP_SMOKE_COMPOSER_SELECTOR).toBe('[data-composer-editor]')
  expect(readFileSync('desktop/src/components/chat/MentionComposer.tsx', 'utf8'))
    .toContain("'data-composer-editor': 'true'")
})

test('submits through the visible Run control instead of relying on cross-process focus', () => {
  expect(DESKTOP_SMOKE_RUN_SELECTOR).toContain('button[aria-label="Run"]')
  expect(DESKTOP_SMOKE_RUN_SELECTOR).toContain('button[aria-label="运行"]')
  const component = readFileSync('desktop/src/components/chat/ChatInput.tsx', 'utf8')
  const smoke = readFileSync('scripts/quality-gate/desktop-smoke/execute.ts', 'utf8')
  expect(component).toContain("t('common.run')")
  expect(smoke).toContain("['type', DESKTOP_SMOKE_COMPOSER_SELECTOR, PROMPT]")
})

test('normalizes changed fixture paths before enforcing the file allowlist', () => {
  const source = readFileSync('scripts/quality-gate/desktop-smoke/execute.ts', 'utf8')
  expect(source).toContain("changedFiles(originalDir, projectDir).map((file) => file.replaceAll('\\\\', '/'))")
})

test('stops spawned process trees before removing the Windows fixture directory', () => {
  const source = readFileSync('scripts/quality-gate/desktop-smoke/execute.ts', 'utf8')
  expect(source).toContain("stopDesktopSmokeProcess(server, 'server', serverLogPath)")
  expect(source).toContain("stopDesktopSmokeProcess(vite, 'Vite', viteLogPath)")
  expect(source.indexOf('stopDesktopSmokeProcess(server'))
    .toBeLessThan(source.lastIndexOf('removeDesktopSmokeTree(workRoot)'))
})

describe('desktop smoke Vite executable resolution', () => {
  test('uses Bun\'s Windows executable shim when vite.cmd is absent', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'agentmates-vite-shim-'))
    const binDir = join(rootDir, 'desktop', 'node_modules', '.bin')
    mkdirSync(binDir, { recursive: true })
    const executable = join(binDir, 'vite.exe')
    writeFileSync(executable, '')

    try {
      expect(resolveDesktopViteExecutable(rootDir, 'win32')).toBe(executable)
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test('falls back to npm\'s Windows command shim', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'agentmates-vite-shim-'))
    const binDir = join(rootDir, 'desktop', 'node_modules', '.bin')
    mkdirSync(binDir, { recursive: true })
    const executable = join(binDir, 'vite.cmd')
    writeFileSync(executable, '')

    try {
      expect(resolveDesktopViteExecutable(rootDir, 'win32')).toBe(executable)
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })
})

describe('desktop smoke agent-browser executable resolution', () => {
  test('unwraps the npm command shim to the native Windows executable', () => {
    const npmDir = mkdtempSync(join(tmpdir(), 'agentmates-agent-browser-'))
    const commandShim = join(npmDir, 'agent-browser.cmd')
    const executable = join(
      npmDir,
      'node_modules',
      'agent-browser',
      'bin',
      'agent-browser-win32-x64.exe',
    )
    mkdirSync(dirname(executable), { recursive: true })
    writeFileSync(commandShim, '')
    writeFileSync(executable, '')

    try {
      expect(resolveAgentBrowserExecutable(commandShim, 'win32', 'x64')).toBe(executable)
    } finally {
      rmSync(npmDir, { recursive: true, force: true })
    }
  })

  test('reports a command shim without its native binary as unavailable', () => {
    expect(resolveAgentBrowserExecutable('C:\\npm\\agent-browser.cmd', 'win32', 'x64')).toBeNull()
  })
})

describe('desktop smoke runtime selection', () => {
  test('lets current-runtime use the desktop default active provider', () => {
    expect(resolveDesktopSmokeRuntimeSelection({
      providerId: null,
      modelId: 'current',
      label: 'current-runtime',
    })).toBeNull()
  })

  test('keeps explicit official and saved provider selections scoped to the session', () => {
    expect(resolveDesktopSmokeRuntimeSelection({
      providerId: null,
      modelId: 'claude-sonnet-4-6',
      label: 'official-sonnet',
    })).toEqual({
      providerId: null,
      modelId: 'claude-sonnet-4-6',
    })

    expect(resolveDesktopSmokeRuntimeSelection({
      providerId: 'provider-a',
      modelId: 'model-a',
      label: 'provider-a-main',
    })).toEqual({
      providerId: 'provider-a',
      modelId: 'model-a',
    })
  })
})

describe('desktop smoke browser environment', () => {
  test('scopes agent-browser to a temporary session and bypasses loopback proxy traffic', () => {
    expect(buildDesktopSmokeBrowserEnv('session-a', '/tmp/profile-a', {
      NO_PROXY: 'internal.example.com',
    })).toEqual({
      AGENT_BROWSER_SESSION: 'session-a',
      AGENT_BROWSER_PROFILE: '/tmp/profile-a',
      NO_PROXY: 'internal.example.com,127.0.0.1,localhost,::1,[::1]',
      no_proxy: 'internal.example.com,127.0.0.1,localhost,::1,[::1]',
    })
  })

  test('deduplicates existing lowercase no_proxy loopback entries', () => {
    expect(buildDesktopSmokeBrowserEnv('session-b', '/tmp/profile-b', {
      no_proxy: 'localhost,127.0.0.1',
    })).toEqual({
      AGENT_BROWSER_SESSION: 'session-b',
      AGENT_BROWSER_PROFILE: '/tmp/profile-b',
      NO_PROXY: 'localhost,127.0.0.1,::1,[::1]',
      no_proxy: 'localhost,127.0.0.1,::1,[::1]',
    })
  })
})

describe('desktop smoke restored session detection', () => {
  test('waits for the target project chip instead of the first empty-session textarea', () => {
    expect(desktopSmokeTextShowsProject([
      '新建会话',
      '随便问点什么...',
      'folder_open 选择项目...',
    ].join('\n'), 'project')).toBe(false)

    expect(desktopSmokeTextShowsProject([
      'Untitled Session',
      '让 Claude 编辑、调试或解释代码...',
      'folder',
      'project',
    ].join('\n'), 'project')).toBe(true)

    expect(desktopSmokeTextShowsProject([
      'Untitled Session',
      'folder',
      'C:\\isolated\\fixture\\project',
    ].join('\n'), 'C:\\isolated\\fixture\\project')).toBe(true)
  })
})
