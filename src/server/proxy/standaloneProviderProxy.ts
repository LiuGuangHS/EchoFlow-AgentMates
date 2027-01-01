import { bindStandaloneRetryBudget } from './echoFlowMainFreeRetry.js'
import { usesAccountProxy } from '../services/providerRuntimeEnv.js'
import type { SavedProvider } from '../types/provider.js'
import { AccountProxyRoutes, handleProxyRequest } from './handler.js'

let standaloneProviderProxy: ReturnType<typeof Bun.serve> | null = null

const accounts = new AccountProxyRoutes()
const cliSession = Symbol('cli-session')

export function standaloneAccountProxyForAgent(provider: SavedProvider) {
  const serverPort = ensureStandaloneProviderProxy()
  const proxyPath = accounts.bind(provider)
  return proxyPath ? { serverPort, proxyPath } : undefined
}

export function standaloneProxyForProvider(provider: SavedProvider | null) {
  const serverPort = ensureStandaloneProviderProxy()
  if (provider && !usesAccountProxy(provider)) return { serverPort, proxyPath: '/proxy' }
  if (!provider) accounts.retire(cliSession)
  const path = provider && accounts.bind(provider, cliSession)
  // Allow the CLI to start for reauthorization without ever using the default.
  return { serverPort, proxyPath: path || '/proxy/providers/~process-unavailable' }
}

export function ensureStandaloneProviderProxy(): number {
  standaloneProviderProxy ??= Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === '/health') {
        return Response.json({ status: 'ok' })
      }
      if (url.pathname.startsWith('/proxy/')) {
        return handleProxyRequest(req, url, undefined, { routes: accounts })
      }
      return Response.json({ error: 'Not Found' }, { status: 404 })
    },
  })

  try {
    const port = standaloneProviderProxy.port
    if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('The standalone provider proxy requires a TCP port')
    }
    bindStandaloneRetryBudget(port)
    return port
  } catch (error) {
    stopStandaloneProviderProxy()
    throw error
  }
}

function stopStandaloneProviderProxy(): void {
  const proxy = standaloneProviderProxy
  standaloneProviderProxy = null
  bindStandaloneRetryBudget()
  accounts.clear()
  void proxy?.stop(true)
}

export { stopStandaloneProviderProxy as stopStandaloneProviderProxyForTests }
