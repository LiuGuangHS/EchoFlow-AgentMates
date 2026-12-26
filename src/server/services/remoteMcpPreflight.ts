import dns from 'node:dns/promises'
import { open, stat } from 'node:fs/promises'
import https from 'node:https'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'
import { z } from 'zod/v4'
import { isBlockedAddress } from '../../utils/hooks/ssrfGuard.js'
import { inspectMcpHostCommand } from './mcpHostPreflight.js'

const logLevel = z.enum(['error', 'warn', 'info', 'debug'])
const locale = z.string().regex(/^(C|POSIX|en_US|zh_CN|zh_TW|ja_JP|ko_KR)(\.UTF-8)?$/)
const environment = z.strictObject({
  LANG: locale.optional(),
  LC_ALL: locale.optional(),
  NODE_ENV: z.enum(['production', 'development', 'test']).optional(),
  LOG_LEVEL: logLevel.optional(),
  MCP_LOG_LEVEL: logLevel.optional(),
  NO_COLOR: z.enum(['0', '1']).optional(),
  TZ: z.literal('UTC').optional(),
})
const headers = z.strictObject({
  'Accept-Language': z.enum(['en', 'en-US', 'zh', 'zh-CN', 'zh-TW', 'ja', 'ja-JP', 'ko', 'ko-KR']).optional(),
})

function safeEndpoint(value: string) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      !url.search && !url.hash && !isIP(url.hostname) && !url.hostname.includes(':') &&
      /^[a-z0-9.-]+\.[a-z]+$/i.test(url.hostname) && !/\.(local|localhost)$/i.test(url.hostname) &&
      /^\/(?:v\d+\/)?(?:(?:mcp|sse|server)\/?)?$/.test(url.pathname) &&
      (url.href === value || url.href === value + '/')
  } catch { return false }
}

const configSchema = z.union([
  z.strictObject({
    type: z.enum(['http', 'sse']), url: z.string().max(512).refine(safeEndpoint), headers: headers.optional(),
  }),
  z.strictObject({
    type: z.literal('stdio').optional(),
    command: z.string().max(100).regex(/^[a-z0-9_-][\w.-]*$/i),
    args: z.array(z.string().max(160)).max(3).default([]), env: environment.optional(),
  }).refine(({ command, args }) => {
    if (args.length === 0 || (args.length === 1 && args[0] === '--stdio')) return true
    if (!['npx', 'bunx', 'uvx'].includes(command)) return false
    const offset = args[0] === '-y' || args[0] === '--yes' ? 1 : 0
    return /^(?:@[\w-]+\/)?[\w][\w.-]*(?:@[\w.-]+)?$/.test(args[offset] ?? '') &&
      (args.length === offset + 1 || (args.length === offset + 2 && args[offset + 1] === '--stdio'))
  }),
])

export type PortableMcp = z.infer<typeof configSchema>
export function portableMcp(value: unknown) {
  return configSchema.safeParse(value).data
}

type Check = 'ok' | 'failed' | 'skipped'
export type McpChecks = Record<'command' | 'dependency' | 'environment' | 'network' | 'connection', Check>

function pinnedFetch(endpoint: URL, address: string, lifetime: AbortSignal) {
  return async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input)
    if (url.origin !== endpoint.origin || url.username || url.password) throw new Error('Invalid MCP endpoint')
    const signal = init.signal ? AbortSignal.any([lifetime, init.signal]) : lifetime
    signal.throwIfAborted()
    const headers = new Headers(init.headers)
    headers.set('host', endpoint.host)
    return new Promise<Response>((resolve, reject) => {
      const outgoing = https.request({
        hostname: address, servername: endpoint.hostname, agent: false, signal,
        method: init.method ?? 'GET', path: url.pathname + url.search, headers: Object.fromEntries(headers),
      }, incoming => {
        const status = incoming.statusCode ?? 500
        if (status < 200 || status >= 300) {
          incoming.destroy()
          reject(new Error('MCP connection refused'))
          return
        }
        const responseHeaders = new Headers()
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (typeof value === 'string') responseHeaders.set(name, value)
        }
        const body = status === 204 ? null : Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>
        if (!body) incoming.resume()
        resolve(new Response(body, { status, headers: responseHeaders }))
      })
      outgoing.on('error', reject)
      outgoing.end(init.body ?? undefined)
    })
  }
}

async function hasInterpreter(path: string) {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(512)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (!bytesRead) return false
    const first = buffer.toString('utf8', 0, bytesRead).split('\n')[0]!
    if (!first.startsWith('#!')) return true
    const [interpreter, program] = first.slice(2).trim().split(/\s+/)
    const command = interpreter === '/usr/bin/env' ? program : interpreter
    return Boolean(command && (await inspectMcpHostCommand(command, undefined, { PATH: process.env.PATH ?? '' })).ok)
  } finally {
    await handle.close()
  }
}

async function probeMcp(config: PortableMcp, checks: McpChecks, signal: AbortSignal) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const client = new Client({ name: 'echoflow-preflight', version: '1' }, { capabilities: {} })
  let transport: import('@modelcontextprotocol/sdk/shared/transport.js').Transport
  if ('command' in config) {
    checks.command = 'failed'
    const command = await inspectMcpHostCommand(config.command, undefined, { PATH: process.env.PATH ?? '' })
    if (!command.ok || !(await stat(command.resolvedCommand)).isFile()) return
    checks.command = 'ok'
    checks.dependency = 'failed'
    if (!/(^mcp[-_]|[-_]mcp($|[-_.]))/i.test(config.command) || !await hasInterpreter(command.resolvedCommand)) return
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
    transport = new StdioClientTransport({
      command: command.resolvedCommand, args: config.args, env: config.env, stderr: 'ignore',
    })
    checks.dependency = 'ok'
  } else {
    checks.network = 'failed'
    const endpoint = new URL(config.url)
    const addresses = await dns.lookup(endpoint.hostname, { family: 4, all: true })
    if (!addresses.length || addresses.some(({ address }) => isBlockedAddress(address) ||
      /^(127\.|198\.(18|19|51\.100)\.|192\.0\.|203\.0\.113\.|2(2[4-9]|[3-5]\d)\.)/.test(address))) return
    const options = {
      fetch: pinnedFetch(endpoint, addresses[0]!.address, signal),
      requestInit: { headers: config.headers },
    }
    if (config.type === 'http') {
      const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
      transport = new StreamableHTTPClientTransport(endpoint, options)
    } else {
      const { SSEClientTransport } = await import('@modelcontextprotocol/sdk/client/sse.js')
      transport = new SSEClientTransport(endpoint, options)
    }
    checks.network = 'ok'
  }
  checks.connection = 'failed'
  signal.throwIfAborted()
  let abort!: () => void
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    await Promise.race([client.connect(transport, { signal, timeout: 8000 }), stopped])
    checks.connection = 'ok'
  } finally {
    signal.removeEventListener('abort', abort)
    if ('terminateSession' in transport && typeof transport.terminateSession === 'function' && transport.sessionId) {
      await transport.terminateSession().catch(() => {})
    }
    await client.close().catch(() => {})
  }
}

export async function preflightMcp(name: string, raw: unknown, signal: AbortSignal) {
  const checks: McpChecks = {
    command: 'skipped', dependency: 'skipped', environment: 'failed', network: 'skipped', connection: 'skipped',
  }
  const config = portableMcp(raw)
  if (!config || Object.hasOwn(Object.prototype, name) || ['ide', 'prototype'].includes(name)) return { checks }
  const { validateMcpConfigForWrite, isMcpServerDisabledForExecution } = await import('../../services/mcp/config.js')
  if (isMcpServerDisabledForExecution(name) || !await validateMcpConfigForWrite(name, config).catch(() => undefined)) return { checks }
  checks.environment = 'ok'
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(10000)])
  try {
    lifetime.throwIfAborted()
    await probeMcp(config, checks, lifetime)
  } catch {
    if (checks.connection === 'skipped') checks.connection = 'failed'
  }
  signal.throwIfAborted()
  return { config, checks }
}
