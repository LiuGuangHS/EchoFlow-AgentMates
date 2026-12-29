import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod/v4'
import { getEchoFlowConfigDir, getEchoFlowInternalDir, resolveStorageBinding } from '../utils/echoFlowConfigRoot.js'
import { lock, replaceLockedFile } from '../utils/lockfile.js'
import { LOCAL_ACCESS_TOKEN_ENV } from './localAccessAuth.js'
import { isLoopbackHost } from './h5AccessPolicy.js'
import type { PublicAccessServer } from './publicAccess.js'
import type { RemoteHostGrant } from './services/remoteHostProtocol.js'

const permissions = ['login', 'extensions', 'im'] as const satisfies readonly RemoteHostGrant[]
const grantCommands = new Map<string, { grant: RemoteHostGrant; enabled: boolean }>()
for (const grant of permissions) {
  grantCommands.set('grant-' + grant, { grant, enabled: true })
  grantCommands.set('revoke-' + grant, { grant, enabled: false })
}
const grantList = z.object({
  devices: z.array(z.object({ id: z.string().min(1).max(128), grants: z.array(z.enum(permissions)) })),
})

const usage = `agentmates standalone start --public-url https://host [--host 127.0.0.1] [--port 3456] [--gateway-port 17463] [--im]
agentmates standalone grants
agentmates standalone grant-login ID | revoke-login ID
agentmates standalone grant-extensions ID | revoke-extensions ID
agentmates standalone grant-im ID | revoke-im ID
agentmates standalone status | pair | approve ID | reject ID | revoke ID | rotate ID
All commands accept --data-dir /absolute/path (defaults to CLAUDE_CONFIG_DIR).
Forward HTTPS to the loopback gateway. Use status to find pending request and device IDs.
Connect the paired desktop first. Grants are per device and cleared on server restart.
Use grants to check permissions, then reconnect the desktop to refresh available actions.
rotate revokes a device and prints a fresh pairing link. Approve the new request separately.`

class CommandError extends Error {}

type Connection = { host: string; port: number; token: string }
type Status = ReturnType<PublicAccessServer['status']>

function log(event: string, details: object) {
  process.stderr.write(JSON.stringify({ event, ...details }) + '\n')
}

function portNumber(value: string) {
  if (!/^\d+$/.test(value) || Number(value) < 1024 || Number(value) > 65535) {
    throw new CommandError('Expected a port between 1024 and 65535')
  }
  return Number(value)
}

function origin(value?: string | null) {
  const url = value && URL.canParse(value) ? new URL(value) : null
  if (!url || !value || !/^https:\/\/[^\s\\?#@/]+\/?$/i.test(value) || url.origin.length > 2048) {
    throw new CommandError('Expected --public-url with an HTTPS origin')
  }
  return url.origin
}

function readConnection(file: string, excludePid?: number): Connection | undefined {
  try {
    const [pid, host, port, token] = readFileSync(file, 'utf8').split('\n')
    if (!pid || !/^[1-9]\d*$/.test(pid) || !host || !isIPv4(host) || !isLoopbackHost(host) ||
        !port || !token || !/^[\w-]{43}$/.test(token)) return
    if (Number(pid) === excludePid) return
    process.kill(Number(pid), 0)
    return { host, port: portNumber(port), token }
  } catch {
    return
  }
}

async function control<Result = Status>(connection: Connection, action: string, body?: object): Promise<Result> {
  const { host, port, token } = connection
  const path = action === 'grants' ? 'remote-host/grants' : 'public-access/' + action
  const response = await fetch(`http://${host}:${port}/api/${path}`, {
    method: !body ? 'GET' : action === 'grants' ? 'PUT' : 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
    redirect: 'error',
    proxy: false,
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) {
    if (action === 'revoke' && response.status === 503) {
      throw new CommandError('Revocation not saved. Check the device store and retry before restarting.')
    }
    if (action === 'grants' && response.status === 403) {
      throw new CommandError('Access denied. Check the local service and connect the paired desktop before changing permissions.')
    }
    const hint = action === 'enable' ? ' Check gateway port and device store.' : ''
    throw new CommandError(`${action} failed (HTTP ${response.status}).${hint}`)
  }
  return await response.json() as Result
}

async function pair(connection: Connection, status: Status) {
  const publicUrl = origin(status.publicUrl)
  const { secret, expiresAt } = await control<{ secret: string; expiresAt: number }>(connection, 'pairing', {})
  if (!/^[\w-]{43}$/.test(secret) || !Number.isFinite(expiresAt)) throw new CommandError('Invalid pairing response')
  log('pairing', { expiresAt })
  process.stdout.write(publicUrl + '/remote#pair=' + secret + '\n')
}

async function manage(file: string, action: string, id?: string) {
  const connection = readConnection(file)
  if (!connection) throw new CommandError('No active standalone server in this data directory')
  if (action === 'grants') {
    const result = grantList.safeParse(await control<unknown>(connection, 'grants'))
    if (!result.success) throw new CommandError('Invalid permission list. Check the standalone server version.')
    process.stdout.write(JSON.stringify(result.data) + '\n')
    return
  }
  let status = await control(connection, 'status')
  const change = grantCommands.get(action)
  if (change) {
    if (!status.devices.some(device => device.id === id)) throw new CommandError('Unknown device ID')
    try {
      const result = grantList.parse(await control<unknown>(connection, 'grants', { deviceId: id, ...change }))
      const device = result.devices.find(row => row.id === id)
      if (!device || device.grants.includes(change.grant) !== change.enabled) throw new Error()
    } catch (error) {
      if (error instanceof CommandError) throw error
      throw new CommandError('Permission change not confirmed. Check standalone grants before retrying.')
    }
    log(action, { id })
    return
  }
  if (action === 'rotate' || action === 'revoke') {
    if (!status.devices.some(device => device.id === id)) throw new CommandError('Unknown device ID')
    status = await control(connection, 'revoke', { id })
    log('revoked', { id })
  }
  if (action === 'pair' || action === 'rotate') return pair(connection, status)
  if (action === 'approve' || action === 'reject') status = await control(connection, action, { id })
  process.stdout.write(JSON.stringify(status) + '\n')
}

async function start(file: string, host: string, port: number, gatewayPort: number, publicUrl: string, enableIm: boolean) {
  const token = randomBytes(32).toString('base64url')
  process.env[LOCAL_ACCESS_TOKEN_ENV] = token
  process.env.SERVER_AUTH_REQUIRED = '1'
  const runtime = await import('./index.js')
  try {
    mkdirSync(getEchoFlowInternalDir(), { recursive: true, mode: 0o700 })
    const recovering = existsSync(file) && !readConnection(file, process.pid)
    await lock(file, {
      realpath: false, stale: 5000,
      retries: recovering ? { retries: 6, minTimeout: 1000, factor: 1 } : 0,
      onCompromised: () => {
        log('standalone-error', { message: 'Lost standalone server lock' })
        process.exit(1)
      },
    })
    const channels = enableIm
      ? new (await import('./services/standaloneIm.js')).StandaloneIm(`ws://${host}:${port}`)
      : undefined
    const server = runtime.startServer(port, host, undefined, channels)
    try {
      const connection = { host, port, token }
      const status = await control(connection, 'enable', { publicUrl, port: gatewayPort })
      await replaceLockedFile(file, [process.pid, host, port, token].join('\n'))
      if (channels) await channels.request('start', AbortSignal.timeout(5000)).catch(() => {
        log('im-error', { message: 'Check adapter configuration and restart channels' })
      })
      process.once('exit', code => {
        try {
          if (readConnection(file)?.token === token) unlinkSync(file)
        } catch {
          log('cleanup-error', { message: 'Could not verify local credential file' })
        }
        log('stopped', { code })
      })
      log('ready', {
        host, port, gatewayPort, publicUrl,
        desktopKeychain: false, proxy: 'server-settings-or-direct', imSidecar: false, im: enableIm,
      })
      await pair(connection, status)
    } catch (error) {
      await server.stop(true)
      throw error
    }
  } catch (error) {
    await runtime.stopServerRuntimeForShutdown()
    throw error
  }
}

export async function runStandalone(args: string[]) {
  try {
    const dashedId = args.findIndex(value => /^-[\w-]{42}$/.test(value))
    const { values, positionals, tokens } = parseArgs({
      args: dashedId < 0 ? args : args.with(dashedId, 'ID'),
      allowPositionals: true, tokens: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        im: { type: 'boolean' },
        'data-dir': { type: 'string' },
        host: { type: 'string' },
        port: { type: 'string' },
        'gateway-port': { type: 'string' },
        'public-url': { type: 'string' },
      },
    })
    if (dashedId >= 0) {
      if (tokens.filter(token => token.kind === 'positional')[1]?.index !== dashedId) throw new CommandError(usage)
      positionals[1] = args[dashedId]!
    }
    if (values.help) {
      process.stdout.write(usage + '\n')
      return
    }
    const [action = 'start', id] = positionals
    const commands = id ? ['approve', 'reject', 'rotate', 'revoke', ...grantCommands.keys()] : ['start', 'status', 'pair', 'grants']
    if (positionals.length > 2 || id === '' || !commands.includes(action)) throw new CommandError(usage)
    if (values['data-dir'] === '') throw new CommandError('Expected an absolute data directory')
    const root = values['data-dir'] === undefined ? getEchoFlowConfigDir()
      : resolveStorageBinding({ env: {}, roots: [values['data-dir']] }).root
    const directory = getEchoFlowInternalDir(root)
    const file = join(directory, 'standalone.run')
    if (action !== 'start') {
      if (Object.keys(values).some(key => key !== 'data-dir')) throw new CommandError(usage)
      return await manage(file, action, id)
    }
    const publicUrl = origin(values['public-url'])
    const host = values.host === 'localhost' ? '127.0.0.1' : values.host ?? '127.0.0.1'
    if (!isIPv4(host) || !isLoopbackHost(host)) throw new CommandError('Use a loopback IPv4 address or localhost')
    const port = portNumber(values.port ?? '3456')
    const gatewayPort = portNumber(values['gateway-port'] ?? '17463')
    if (port === gatewayPort) throw new CommandError('Main and gateway ports must differ')
    if (!import.meta.main && root !== getEchoFlowConfigDir()) {
      const child = Bun.spawn([process.execPath, '--no-env-file', import.meta.path, ...args], {
        env: { ...process.env, CLAUDE_CONFIG_DIR: root },
        stdin: 'ignore', stdout: 'inherit', stderr: 'inherit',
      })
      const interrupt = () => child.kill('SIGINT')
      const terminate = () => child.kill('SIGTERM')
      process.on('SIGINT', interrupt)
      process.on('SIGTERM', terminate)
      process.exitCode = await child.exited
      process.off('SIGINT', interrupt)
      process.off('SIGTERM', terminate)
      return
    }
    process.env.CLAUDE_CONFIG_DIR = root
    await start(file, host, port, gatewayPort, publicUrl, values.im === true)
  } catch (error) {
    const cause = (error as Error)?.cause as NodeJS.ErrnoException | undefined
    const code = (error as NodeJS.ErrnoException)?.code ?? cause?.code
    const message = error instanceof CommandError ? error.message
      : code === 'ELOCKED' ? 'Standalone server already running'
      : code === 'EADDRINUSE' ? 'Main service port already in use'
      : 'Check options, absolute data directory, listener ports and local service'
    log('standalone-error', { code, message })
    const { releaseProcessStorage } = await import('../services/storageStartup.js')
    await releaseProcessStorage().catch(() => log('cleanup-error', { message: 'Storage release failed' }))
    process.exit(1)
  }
}

if (import.meta.main) await runStandalone(process.argv.slice(2))
