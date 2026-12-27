import type { LookupAddress } from 'node:dns'
import dns from 'node:dns/promises'
import https from 'node:https'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod/v4'
import { isBlockedAddress } from '../../utils/hooks/ssrfGuard.js'
import { loadPluginSecrets } from '../../utils/plugins/pluginConfigStorage.js'
import { isBusinessEndpoint } from './customConnector.js'
import { readConnectorRecord } from './toolPolicy.js'

export const businessToolName = 'read_json'
const maxBytes = 256 * 1024
const argumentsSchema = z.strictObject({ fields: z.array(z.string().min(1).max(80)).max(32).optional() })
const failed = () => new Error('Business API request failed')

export async function readBusinessJson(endpoint: string, credential: () => string | undefined, lifetime: AbortSignal) {
  const url = new URL(endpoint)
  if (!isBusinessEndpoint(url)) throw failed()
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(15000)])
  signal.throwIfAborted()
  const addresses = await new Promise<LookupAddress[]>((resolve, reject) => {
    const cancel = () => reject(failed())
    signal.addEventListener('abort', cancel, { once: true })
    dns.lookup(url.hostname, { family: 4, all: true }).then(resolve, cancel)
      .finally(() => signal.removeEventListener('abort', cancel))
  })
  if (!addresses.length || addresses.some(({ address }) => isBlockedAddress(address) ||
    /^(127\.|198\.(18|19|51\.100)\.|192\.0\.|203\.0\.113\.|2(2[4-9]|[3-5]\d)\.)/.test(address))) throw failed()
  signal.throwIfAborted()
  const key = credential()
  if (key !== undefined && (!key.trim() || /[\r\n]/.test(key))) throw failed()
  return new Promise<unknown>((resolve, reject) => {
    const request = https.request({
      hostname: addresses[0]!.address, servername: url.hostname, method: 'GET', path: url.pathname,
      agent: false, signal, headers: {
        Host: url.host, Accept: 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}),
      },
    }, response => {
      const type = response.headers['content-type']?.split(';')[0]?.trim() ?? ''
      if (response.statusCode !== 200 || !/^application\/(?:[\w.-]+\+)?json$/i.test(type) ||
          Number(response.headers['content-length']) > maxBytes) {
        response.destroy()
        reject(failed())
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxBytes) {
          reject(failed())
          response.destroy()
        } else chunks.push(chunk)
      })
      response.on('error', () => reject(failed()))
      response.on('aborted', () => reject(failed()))
      response.on('end', () => {
        try {
          const result: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (key && JSON.stringify(result).includes(JSON.stringify(key).slice(1, -1))) throw failed()
          resolve(result)
        } catch { reject(failed()) }
      })
    })
    request.on('error', () => reject(failed()))
    request.end()
  })
}

function assertActive(name: string, source: string, endpoint: string, auth: string) {
  const record = readConnectorRecord(name, source)
  if (record?.pluginId !== source || record.installed !== true || record.enabled !== true || record.custom?.transport !== 'json' ||
      record.custom.endpoint !== endpoint || record.authMode !== auth || !['none', 'api-key'].includes(auth) ||
      record.disabledTools?.includes(businessToolName)) throw failed()
}

export function createBusinessApiServer(name: string, source: string, endpoint: string, auth: string) {
  const server = new Server({ name, version: '1.0.0' }, { capabilities: { tools: {} } })
  const lifetime = new AbortController()
  server.onclose = () => lifetime.abort()
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{
      name: businessToolName,
      description: 'Read JSON from the configured business endpoint. Optional fields filter top-level properties locally.',
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: { fields: { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 80 } } },
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    }],
  }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    try {
      if (params.name !== businessToolName) throw failed()
      const { fields } = argumentsSchema.parse(params.arguments ?? {})
      assertActive(name, source, endpoint, auth)
      const signal = AbortSignal.any([extra.signal, lifetime.signal])
      const data = await readBusinessJson(endpoint, () => {
        assertActive(name, source, endpoint, auth)
        if (auth === 'none') return undefined
        const key = loadPluginSecrets(source)?.apiKey
        if (typeof key !== 'string') throw failed()
        return key
      }, signal)
      signal.throwIfAborted()
      assertActive(name, source, endpoint, auth)
      const select = (value: unknown) => {
        if (!fields?.length) return value
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw failed()
        return Object.fromEntries(Object.entries(value).filter(([field]) => fields.includes(field)))
      }
      const output = Array.isArray(data) ? data.map(select) : select(data)
      return { content: [{ type: 'text', text: JSON.stringify(output) }] }
    } catch {
      return { isError: true, content: [{ type: 'text', text: 'Business API request failed' }] }
    }
  })
  return server
}
