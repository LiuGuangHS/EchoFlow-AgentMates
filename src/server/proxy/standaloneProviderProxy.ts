import { bindStandaloneRetryBudget } from './echoFlowMainFreeRetry.js'
import { handleProxyRequest } from './handler.js'

let standaloneProviderProxy: ReturnType<typeof Bun.serve> | null = null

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
        return handleProxyRequest(req, url)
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
  void proxy?.stop(true)
}

export { stopStandaloneProviderProxy as stopStandaloneProviderProxyForTests }
