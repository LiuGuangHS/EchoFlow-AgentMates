import { createServer } from 'node:http'
import { PRODUCT_NAME } from '../../src/lib/productIdentity.generated'
import { once } from 'node:events'
import type { RemoteLoginProvider } from '../../../src/server/services/remoteHostProtocol'
import { RemoteHostFault } from './remoteHostConnection'

const authPages = {
  claude: 'https://claude.com/cai/oauth/authorize',
  openai: 'https://auth.openai.com/oauth/authorize',
  grok: 'https://auth.x.ai/oauth2/authorize',
  deepseek: 'https://platform.deepseek.com/dsh/authorize',
}

type LoginOperation = (path: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown>>

export type ManualLogin = { authorizeUrl: string; port: number; submit: (value: string) => boolean }

function callbackCode(value: string, redirect: URL, state: string) {
  if (!value || value.length > 16384 || /[\s\\]/.test(value)) return
  if (value.startsWith(redirect.href + '?')) {
    if (value.includes('#')) return
    const params = new URL(value).searchParams
    if (params.has('error') || params.getAll('state').length !== 1 || params.get('state') !== state ||
        params.getAll('code').length !== 1) return
    const code = params.get('code')
    if (code && code.length <= 8192 && !/[\s\x00-\x1f\x7f]/.test(code)) return code
    return
  }
  const [code, supplied, ...extra] = value.split('#')
  if (supplied === state && !extra.length && code && code.length <= 8192 && !/[:?\x00-\x1f\x7f]/.test(code)) return code
}

/** The callback listener belongs to a single explicit desktop action and a single paired connection. */
export async function relayRemoteLogin(
  provider: RemoteLoginProvider, lifetime: AbortSignal, request: LoginOperation,
  open: (address: string) => Promise<unknown>,
  manual?: (ready: ManualLogin) => void,
) {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(300_000)])
  signal.throwIfAborted()
  const server = createServer({ maxHeaderSize: 16_384, requestTimeout: 5000 })
  let state: string | undefined
  let submitted = false
  try {
    server.listen(provider === 'openai' ? 1455 : 0, '127.0.0.1')
    await once(server, 'listening', { signal })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Callback unavailable')
    const { port } = address
    const host = provider === 'openai' || provider === 'claude' ? 'localhost' : '127.0.0.1'
    const path = provider === 'openai' ? '/auth/callback' : provider === 'deepseek' ? '/oauth/callback' : '/callback'
    const redirect = new URL('http://' + host + ':' + port + path)
    const flow = await request('/login/start', { provider, port }, signal)
    if (typeof flow.state !== 'string' || !/^[a-zA-Z0-9_-]{16,256}$/.test(flow.state) ||
        typeof flow.authorizeUrl !== 'string') throw new Error('Invalid sign-in')
    const expected = flow.state
    state = expected
    const auth = new URL(flow.authorizeUrl)
    if (auth.origin + auth.pathname !== authPages[provider] || auth.username || auth.password || auth.hash ||
        (provider !== 'deepseek' && (auth.searchParams.get('state') !== state ||
          auth.searchParams.getAll('state').length !== 1 || auth.searchParams.getAll('redirect_uri').length !== 1 ||
          auth.searchParams.get('redirect_uri') !== redirect.href))) throw new Error('Invalid sign-in origin')
    signal.throwIfAborted()
    const code = await new Promise<string>((resolve, reject) => {
      let accepted = false
      const submit = (value: string) => {
        if (accepted || signal.aborted) return false
        const parsed = callbackCode(value, redirect, expected)
        if (!parsed) return false
        accepted = true
        resolve(parsed)
        return true
      }
      const abort = () => reject(new Error('Sign-in cancelled'))
      signal.addEventListener('abort', abort, { once: true })
      server.once('close', () => signal.removeEventListener('abort', abort))
      server.on('request', (req, res) => {
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Referrer-Policy', 'no-referrer')
        res.setHeader('Connection', 'close')
        if (req.method !== 'GET' || req.headers.host !== redirect.host ||
            !req.url?.startsWith(path + '?') || !submit(redirect.origin + req.url)) {
          res.writeHead(400).end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(PRODUCT_NAME)
      })
      if (manual) manual({ authorizeUrl: auth.href, port, submit })
      else void open(auth.href).catch(reject)
    })
    signal.throwIfAborted()
    submitted = true
    const result = await request('/login/complete', { code, state }, signal).catch(() => undefined)
    if (result?.ok !== true) throw new RemoteHostFault('loginUnknown')
  } finally {
    server.close()
    server.closeAllConnections()
    if (state && !submitted) {
      await request('/login/cancel', { state }, AbortSignal.timeout(3000)).catch(() => {})
    }
  }
}
