import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readlinkSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { createServer } from 'node:tls'
import { createOfflineTestEnvironment } from './pr/test-environment.js'
import { createQualityGateSandbox } from './quality-gate/sandbox.js'
import { readRemotePairLink } from '../desktop/src/lib/desktopHost/remoteHosts.js'
import { assertStandaloneTemplates, deploy, dockerContextFilter, parseDeploymentCopy, read, root } from './standalone-deploy-fixture.js'

const BunSocket = WebSocket as typeof WebSocket & { new(url: string, options: Bun.WebSocketOptions): WebSocket }

function sandboxFor(label: string) {
  return createQualityGateSandbox({
    label, seedProviders: false, source: createOfflineTestEnvironment({}),
    sourceConfigDir: process.env.CLAUDE_CONFIG_DIR,
    envOverrides: { NODE_ENV: 'test', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
  })
}

test('standalone deployment exposes only TLS and keeps local control private', () => {
  assertStandaloneTemplates()
  execFileSync('bash', ['-n', join(deploy, 'install.sh')])
  execFileSync('sh', ['-n', join(deploy, 'run.sh')])
})

test.skipIf(!Bun.which('docker'))('Docker Compose resolves the standalone deployment offline', () => {
  const sandbox = sandboxFor('standalone-compose')
  try {
    execFileSync('docker', [
      'compose', '--env-file', join(deploy, '.env.example'),
      '-f', join(deploy, 'docker-compose.yml'), 'config', '--quiet',
    ], { cwd: sandbox.home, env: sandbox.env })
  } finally {
    sandbox.cleanup()
  }
})

function certificate(home: string, env: NodeJS.ProcessEnv) {
  const key = join(home, 'privkey')
  const cert = join(home, 'fullchain')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert,
  ], { cwd: home, env, stdio: 'ignore' })
  return { key: readFileSync(key), cert: readFileSync(cert, 'utf8') }
}

for (const engine of ['nginx', 'caddy']) {
  test.skipIf(!Bun.which(engine))(`${engine} accepts the TLS proxy template`, () => {
    const sandbox = sandboxFor('standalone-' + engine)
    try {
      certificate(sandbox.home, sandbox.env)
      const template = engine === 'nginx' ? 'nginx/echoflow.conf.example' : 'caddy/Caddyfile.example'
      const file = join(sandbox.home, 'proxy.conf')
      writeFileSync(file, read(template).replaceAll('/tmp/', sandbox.home + '/').replaceAll('/run/secrets/', sandbox.home + '/'))
      const args = engine === 'nginx'
        ? ['-t', '-p', sandbox.home, '-e', 'stderr', '-c', file]
        : ['validate', '--adapter', 'caddyfile', '--config', file]
      const options = { cwd: sandbox.home, env: sandbox.env }
      if (engine === 'nginx') {
        const log = join(sandbox.home, 'nginx-check.log')
        const output = openSync(log, 'a', 0o600)
        try {
          execFileSync(engine, args, { ...options, stdio: ['ignore', output, output] })
        } catch (cause) {
          throw new Error(readFileSync(log, 'utf8'), { cause })
        } finally {
          closeSync(output)
        }
      } else {
        execFileSync(engine, args, options)
      }
    } finally {
      sandbox.cleanup()
    }
  })
}

test('user service upgrade preserves state and rolls back a failed health check', () => {
  const sandbox = sandboxFor('standalone-upgrade')
  try {
    const fixture = join(sandbox.home, 'fixture')
    const bundle = join(fixture, 'deploy/standalone')
    const config = join(sandbox.home, '.config/echoflow-server')
    const base = join(sandbox.home, '.local/share/echoflow-server')
    mkdirSync(config, { recursive: true })
    mkdirSync(bundle, { recursive: true })
    mkdirSync(join(fixture, 'node_modules'))
    mkdirSync(join(fixture, 'desktop/node_modules/vite/bin'), { recursive: true })
    writeFileSync(join(fixture, 'desktop/node_modules/vite/bin/vite.js'), '')
    writeFileSync(join(fixture, 'node'), `#!/bin/sh
set -eu
test "$1" = ./node_modules/vite/bin/vite.js
test "$2" = build
test "$3" = --outDir
test ! -e "$HOME/no-workspace"
mkdir -p "$4/assets"
echo '<script type="module" src="./assets/entry.js"></script>' >"$4/index.html"
echo 'export {}' >"$4/assets/entry.js"
`, { mode: 0o700 })
    writeFileSync(join(config, 'server.env'), 'PUBLIC_URL=https://fixture.test\n')
    symlinkSync(join(root, 'src'), join(fixture, 'src'))
    symlinkSync(join(deploy, 'systemd'), join(bundle, 'systemd'))
    writeFileSync(join(bundle, 'install.sh'), read('install.sh'))
    writeFileSync(join(bundle, 'run.sh'), read('run.sh'))
    // Exercise the real wait loop without sleeping or contacting a gateway.
    writeFileSync(join(fixture, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    const fakeBun = join(fixture, 'bun')
    writeFileSync(fakeBun, `#!/bin/sh
set -eu
if [ "$1" = --version ]; then echo 1.4.3; exit 0; fi
case "$4" in
  'console.log(process.execPath)') echo "$0" ;;
  start)
    marker=\${ECHOFLOW_STANDALONE_INSTALL_MARKER:-ready}
    if [ "$marker" != ready ]; then test -f "$marker"; fi
    echo "$marker" >>"$HOME/start-states"
    ;;
  status) test ! -f "$HOME/fail-once" ;;
  *) test "$3" = -e ;;
esac
`, { mode: 0o700 })
    writeFileSync(join(fixture, 'systemctl'), `#!/bin/sh
set -eu
test "$1" = --user
if [ "$2" = show ]; then
  case "$3" in
    --property=ActiveState) cat "$HOME/active" ;;
    --property=UnitFileState) cat "$HOME/enablement" ;;
    *) exit 2 ;;
  esac
  exit 0
fi
echo "$2" >>"$HOME/operations"
case "$2" in
  stop)
    echo inactive >"$HOME/active"
    case "$STOP_EVENT" in
      fail) exit 1 ;;
      cancel) kill -TERM "$PPID" ;;
    esac
    ;;
  start)
    current="$HOME/.local/share/echoflow-server/current"
    export CLAUDE_H5_DIST_DIR="$current/workspace" BUN_BIN="$current/bun" PUBLIC_URL=https://fixture.test
    sh deploy/standalone/run.sh start
    if ! sh deploy/standalone/run.sh wait; then
      mv "$HOME/fail-once" "$HOME/.local/share/echoflow-server/state/user-data"
      exit 1
    fi
    echo active >"$HOME/active"
    ;;
  enable) echo enabled >"$HOME/enablement" ;;
  disable) echo disabled >"$HOME/enablement" ;;
  daemon-reload|reset-failed) ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 })
    const active = join(sandbox.home, 'active')
    const enablement = join(sandbox.home, 'enablement')
    const operations = join(sandbox.home, 'operations')
    const startStates = () => readFileSync(join(sandbox.home, 'start-states'), 'utf8').trim().split('\n')
    const install = (stopEvent = '') => Bun.spawnSync(['bash', join(bundle, 'install.sh')], {
      cwd: fixture, env: { ...sandbox.env, PATH: fixture + ':/usr/bin:/bin', STOP_EVENT: stopEvent },
    })
    expect(install().exitCode).toBe(0)
    const data = join(base, 'state/user-data')
    writeFileSync(data, 'original')
    const first = readlinkSync(join(base, 'current'))
    expect(existsSync(join(first, 'workspace/index.html'))).toBe(true)
    expect(startStates()).toEqual([join(first, '.installing')])
    expect(existsSync(join(first, '.installing'))).toBe(false)
    expect(readFileSync(join(sandbox.home, '.config/systemd/user/echoflow-server.service'), 'utf8'))
      .toContain('CLAUDE_H5_DIST_DIR=%h/.local/share/echoflow-server/current/workspace')
    writeFileSync(join(sandbox.home, 'no-workspace'), '')
    expect(install().exitCode).toBe(1)
    expect(readlinkSync(join(base, 'current'))).toBe(first)
    renameSync(join(sandbox.home, 'no-workspace'), join(sandbox.home, 'recovered'))
    expect(install().exitCode).toBe(0)
    expect(readFileSync(data, 'utf8')).toBe('original')
    const previous = readlinkSync(join(base, 'current'))
    expect(previous).not.toBe(first)
    expect(startStates().at(-1)).toBe(join(previous, '.installing'))
    expect(existsSync(join(previous, '.installing'))).toBe(false)

    for (const event of ['fail', 'cancel']) {
      writeFileSync(operations, '')
      const stopped = install(event)
      expect(stopped.exitCode).toBe(1)
      expect(stopped.stderr.toString()).toContain('Recovery files')
      expect(readFileSync(operations, 'utf8')).toBe('stop\nstart\n')
      expect(readFileSync(active, 'utf8').trim()).toBe('active')
      expect(readlinkSync(join(base, 'current'))).toBe(previous)
      expect(readFileSync(data, 'utf8')).toBe('original')
    }

    writeFileSync(join(sandbox.home, 'fail-once'), 'failed upgrade')
    const failure = install()
    expect(failure.exitCode).toBe(1)
    expect(failure.stderr.toString()).toContain('Recovery files')
    const [candidate, restored] = startStates().slice(-2)
    expect(restored).toBe('ready')
    expect(existsSync(candidate!)).toBe(true)
    const backup = join(base, 'backups', basename(dirname(candidate!)))
    expect(readFileSync(join(backup, 'state/user-data'), 'utf8')).toBe('original')
    expect(readFileSync(join(backup, 'failed-state/user-data'), 'utf8')).toBe('failed upgrade')
    // An interrupted installer can leave this same marker on the current release.
    for (const command of ['start', 'health']) {
      const stale = Bun.spawnSync(['sh', join(bundle, 'run.sh'), command], {
        cwd: fixture,
        env: {
          ...sandbox.env, BUN_BIN: fakeBun, PUBLIC_URL: 'https://fixture.test',
          CLAUDE_H5_DIST_DIR: join(dirname(candidate!), 'workspace'),
        },
      })
      expect(stale.exitCode).toBe(1)
      expect(stale.stderr.toString()).toContain('install.sh')
      expect(existsSync(candidate!)).toBe(true)
    }
    expect(startStates().at(-1)).toBe('ready')
    expect(readlinkSync(join(base, 'current'))).toBe(previous)
    expect(existsSync(join(previous, 'workspace/assets/entry.js'))).toBe(true)
    expect(readFileSync(active, 'utf8').trim()).toBe('active')
    expect(readFileSync(data, 'utf8')).toBe('original')

    writeFileSync(active, 'unknown\n')
    writeFileSync(operations, '')
    expect(install().exitCode).toBe(1)
    expect(readFileSync(operations, 'utf8')).toBe('')

    writeFileSync(active, 'inactive\n')
    writeFileSync(enablement, 'disabled\n')
    writeFileSync(operations, '')
    expect(install('cancel').exitCode).toBe(1)
    expect(readFileSync(operations, 'utf8')).toBe('stop\n')
    writeFileSync(join(sandbox.home, 'fail-once'), 'failed upgrade')
    expect(install().exitCode).toBe(1)
    expect(existsSync(join(sandbox.home, 'fail-once'))).toBe(false)
    expect(readFileSync(active, 'utf8').trim()).toBe('inactive')
    expect(readFileSync(enablement, 'utf8').trim()).toBe('disabled')
    expect(readlinkSync(join(base, 'current'))).toBe(previous)
    expect(readFileSync(data, 'utf8')).toBe('original')

    // A failed unlink can leave the marker intact, or lose the acknowledgement
    // after the scheduler has already observed the removal and written a receipt.
    writeFileSync(join(fixture, 'unlink'), `#!/bin/sh
set -eu
test "$1" -ef "$HOME/.local/share/echoflow-server/current/.installing"
if [ "$STOP_EVENT" = before-activation ]; then exit 1; fi
/usr/bin/unlink "$1"
echo accepted >"$HOME/.local/share/echoflow-server/state/user-data"
kill -TERM "$PPID"
exit 1
`, { mode: 0o700 })
    expect(install('before-activation').exitCode).toBe(1)
    expect(readlinkSync(join(base, 'current'))).toBe(previous)
    expect(existsSync(startStates().at(-1)!)).toBe(true)
    expect(readFileSync(data, 'utf8')).toBe('original')
    const activated = install('after-activation')
    expect(readFileSync(data, 'utf8').trim()).toBe('accepted')
    expect(activated.exitCode).toBe(0)
    expect(readlinkSync(join(base, 'current'))).not.toBe(previous)
    expect(existsSync(startStates().at(-1)!)).toBe(false)
    expect(sandbox.detectUserStateMutations()).toEqual([])
  } finally {
    sandbox.cleanup()
  }
})

function stageDeployment(home: string) {
  const app = join(home, 'app')
  const filter = dockerContextFilter()
  for (const excluded of ['desktop/dist/index.html', 'desktop/node_modules', 'desktop/src/.env', 'desktop/public/test.key']) {
    expect(filter(join(root, excluded)), excluded).toBe(false)
  }
  const stages = new Map<string, string>()
  let stage = ''
  for (const line of read('Dockerfile').split(/\r?\n/)) {
    const from = line.match(/^FROM (\S+) AS ([\w-]+)$/i)
    if (from) {
      stage = from[2] === 'runtime' ? app : join(home, from[2]!)
      const parent = stages.get(from[1]!)
      if (parent) cpSync(parent, stage, { recursive: true })
      else mkdirSync(stage)
      stages.set(from[2]!, stage)
      continue
    }
    if (!stage || line.startsWith('FROM ')) throw new Error('Expected named standalone stage: ' + line)
    if (line === 'RUN cd desktop && bun install --frozen-lockfile --ignore-scripts') {
      for (const file of ['package.json', 'bun.lock']) expect(existsSync(join(stage, 'desktop', file))).toBe(true)
      mkdirSync(join(stage, 'desktop/node_modules'))
    }
    if (line === 'RUN cd desktop && node ./node_modules/vite/bin/vite.js build') {
      for (const input of [
        'desktop/node_modules', 'desktop/index.html', 'desktop/vite.config.ts', 'desktop/tsconfig.json',
        'desktop/src/main.tsx', 'desktop/public/app-icon.svg', 'desktop/scripts/vite-pdfjs-assets.ts',
        'desktop/electron/ipc/channels.ts', 'desktop/electron/ipc/capabilities.ts',
        'src/server/config/providerPresets.json', 'src/shared/teamPlan.ts',
      ]) expect(existsSync(join(stage, input)), input).toBe(true)
      const output = join(stage, 'desktop/dist')
      expect(existsSync(output)).toBe(false)
      mkdirSync(join(output, 'assets'), { recursive: true })
      writeFileSync(join(output, 'index.html'), '<script type="module" crossorigin src="./assets/entry.js"></script>')
      writeFileSync(join(output, 'assets/entry.js'), 'export {}')
    }
    if (!/^\s*COPY\s/i.test(line)) continue
    const { sourceStage, paths, dest } = parseDeploymentCopy(line)
    for (const source of paths) {
      const input = join(sourceStage ? stages.get(sourceStage)! : root, source)
      if (!sourceStage && !filter(input)) throw new Error('Dockerfile.dockerignore excludes COPY source: ' + source)
      const target = dest.endsWith('/') && statSync(input).isFile() ? join(dest, basename(source)) : dest
      cpSync(input, join(stage, target), { recursive: true, filter: sourceStage ? undefined : filter })
    }
  }
  expect(readFileSync(join(app, 'harness/src/nodeFloor.js'))).toEqual(readFileSync(join(root, 'harness/src/nodeFloor.js')))
  expect(existsSync(join(app, 'harness/src/nativeWorker.js'))).toBe(false)
  expect(existsSync(join(app, 'desktop/node_modules'))).toBe(false)
  expect(existsSync(join(app, 'desktop/src'))).toBe(false)
  for (const directory of ['node_modules', 'adapters/node_modules']) {
    symlinkSync(join(root, directory), join(app, directory), 'junction')
  }
  return join(app, 'deploy/standalone/run.sh')
}

test('deployment entry serves the workspace, pairs over HTTPS, opens WSS and disconnects revoked devices', async () => {
  const sandbox = sandboxFor('standalone-tls')
  const sockets = new Set<Socket>()
  const listeners = [0, 1].map(() => Bun.serve({
    hostname: '127.0.0.1', port: 0, fetch: () => new Response(),
  }))
  const port = listeners[0]!.port!
  const gateway = listeners[1]!.port!
  let service: Bun.Subprocess | undefined
  let proxy: ReturnType<typeof createServer> | undefined
  let ws: WebSocket | undefined
  try {
    const runner = stageDeployment(sandbox.home)
    const credentials = certificate(sandbox.home, sandbox.env)
    const ca = credentials.cert
    proxy = createServer(credentials, client => {
      const upstream = connect(gateway, '127.0.0.1')
      for (const socket of [client, upstream]) {
        sockets.add(socket)
        socket.on('error', () => socket.destroy())
        socket.on('close', () => {
          sockets.delete(socket)
          client.destroy()
          upstream.destroy()
        })
      }
      client.pipe(upstream).pipe(client)
    })
    proxy.listen(0, '127.0.0.1')
    await once(proxy, 'listening')
    const address = proxy.address()
    if (!address || typeof address === 'string') throw new Error('Missing TLS listener')
    const origin = 'https://127.0.0.1:' + address.port
    const secretFile = join(sandbox.home, 'fixture-key')
    writeFileSync(secretFile, 'fixture-offline-key', { mode: 0o600 })
    const env = {
      ...sandbox.env, PUBLIC_URL: origin, SERVER_PORT: String(port), GATEWAY_PORT: String(gateway),
      ANTHROPIC_API_KEY_FILE: secretFile, BUN_BIN: process.execPath,
    }
    const run = (...args: string[]) => execFileSync('sh', [runner, ...args], {
      env, cwd: sandbox.home, encoding: 'utf8', timeout: 8000,
    }).trim()
    await Promise.all(listeners.map(listener => listener.stop(true)))
    const child = Bun.spawn(['sh', runner, 'start'], {
      cwd: sandbox.home, env, stdout: 'pipe', stderr: 'pipe',
    })
    service = child
    run('wait')
    run('health')
    const get = (address: string) => fetch(address, {
      tls: { ca }, proxy: false, redirect: 'error', signal: AbortSignal.timeout(5000),
    })
    const workspace = await get(origin + '/remote')
    expect(workspace.status).toBe(200)
    expect(workspace.headers.get('content-type')).toStartWith('text/html')
    let entry: string | null = null
    await new HTMLRewriter().on('script[type="module"][src]', {
      element(script) { entry = script.getAttribute('src') },
    }).transform(workspace).text()
    expect(entry).toBeTruthy()
    const script = new URL(entry!, workspace.url)
    expect(script.origin).toBe(origin)
    expect(script.pathname).toMatch(/^\/assets\/[\w.-]+\.js$/)
    const asset = await get(script.href)
    expect(asset.status).toBe(200)
    expect(asset.headers.get('content-type')).toStartWith('text/javascript')
    expect((await asset.text()).length).toBeGreaterThan(0)
    for (const file of ['index.html', script.pathname.slice(1)]) {
      const path = join(sandbox.home, 'app/desktop/dist', file)
      renameSync(path, path + '.missing')
      try {
        const check = Bun.spawnSync(['sh', runner, 'health'], { cwd: sandbox.home, env, timeout: 8000 })
        expect(check.exitCode).toBe(1)
      } finally {
        renameSync(path + '.missing', path)
      }
    }
    run('health')
    const link = readRemotePairLink(run('pair'))
    expect(link?.baseUrl).toBe(origin)
    const post = (action: string, body: object) => fetch(origin + '/api/public-access/' + action, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), tls: { ca }, proxy: false, signal: AbortSignal.timeout(5000),
    })
    expect((await post('pairing', {})).ok).toBe(false)
    const request = await (await post('pair', { clientType: 'native', secret: link!.secret })).json() as { id: string }
    expect(JSON.parse(run('status')).pending[0].id).toBe(request.id)
    run('approve', request.id)
    const device = await (await post('claim', request)).json() as { token: string; deviceId: string }
    expect(device.token).toStartWith('native_')
    const capabilities = async () => {
      const response = await fetch(origin + '/api/remote-host', {
        headers: { Origin: origin, Authorization: 'Bearer ' + device.token, 'X-EchoFlow-Protocol': '1' },
        tls: { ca }, proxy: false, signal: AbortSignal.timeout(5000),
      })
      expect(response.status).toBe(200)
      return (await response.json()).capabilities
    }
    expect(await capabilities()).toMatchObject({ login: false, extensions: false, im: false })
    run('grant-login', device.deviceId)
    run('grant-extensions', device.deviceId)
    expect(await capabilities()).toMatchObject({ login: true, extensions: true, im: false })
    run('revoke-login', device.deviceId)
    expect(JSON.parse(run('grants'))).toEqual({ devices: [{ id: device.deviceId, grants: ['extensions'] }] })
    expect(await capabilities()).toMatchObject({ login: false, extensions: true, im: false })
    const socket = new BunSocket(origin.replace('https:', 'wss:') + '/ws/standalone-test', {
      headers: { Origin: origin, Authorization: 'Bearer ' + device.token }, tls: { ca },
    })
    ws = socket
    await once(socket, 'open', { signal: AbortSignal.timeout(5000) })
    const closed = once(socket, 'close', { signal: AbortSignal.timeout(5000) })
    run('revoke', device.deviceId)
    await closed
    expect(JSON.parse(run('grants'))).toEqual({ devices: [] })
    expect(socket.readyState).toBe(WebSocket.CLOSED)
    child.kill('SIGTERM')
    expect(await child.exited).toBe(0)
    expect(await new Response(child.stdout).text()).toBe('')
    expect(await new Response(child.stderr).text()).not.toMatch(/fixture-offline-key|#pair=|native_/)
    expect(sandbox.detectUserStateMutations()).toEqual([])
  } finally {
    ws?.close()
    for (const socket of sockets) socket.destroy()
    proxy?.close()
    if (service && service.exitCode === null) {
      service.kill('SIGKILL')
      await service.exited
    }
    await Promise.all(listeners.map(listener => listener.stop(true)))
    sandbox.cleanup()
  }
}, 30000)
