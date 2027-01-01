import { afterEach, describe, expect, test } from 'bun:test'
import { isPhoneWorkspaceRoute } from '../../shared/phoneWorkspace.js'
import {
  createMobileRuntimeAccess,
  hasConfiguredLocalAccessToken,
  hasConfiguredPetAccessToken,
  isLocalAccessAuthorized,
  isLocalAgentProxyAuthorized,
  isP2PEndpointAuthorized,
  isPetAccessAuthorized,
  LOCAL_ACCESS_TOKEN_ENV,
  P2P_ENDPOINT_TOKEN_ENV,
  PET_ACCESS_TOKEN_ENV,
} from '../localAccessAuth.js'

const originalToken = process.env[LOCAL_ACCESS_TOKEN_ENV]
const originalPetToken = process.env[PET_ACCESS_TOKEN_ENV]

afterEach(() => {
  if (originalToken === undefined) {
    delete process.env[LOCAL_ACCESS_TOKEN_ENV]
  } else {
    process.env[LOCAL_ACCESS_TOKEN_ENV] = originalToken
  }
  if (originalPetToken === undefined) {
    delete process.env[PET_ACCESS_TOKEN_ENV]
  } else {
    process.env[PET_ACCESS_TOKEN_ENV] = originalPetToken
  }
})

describe('localAccessAuth', () => {
  test('accepts only the configured process token', () => {
    process.env[LOCAL_ACCESS_TOKEN_ENV] = 'desktop-secret'

    expect(hasConfiguredLocalAccessToken()).toBe(true)
    expect(isLocalAccessAuthorized(new Request('http://127.0.0.1:3456/api/status', {
      headers: { Authorization: 'Bearer desktop-secret' },
    }))).toBe(true)
    expect(isLocalAccessAuthorized(new Request('http://127.0.0.1:3456/api/status'), 'desktop-secret')).toBe(true)
    expect(isLocalAccessAuthorized(new Request('http://127.0.0.1:3456/api/status'), 'wrong')).toBe(false)
  })

  test('stays disabled when the process token is absent', () => {
    delete process.env[LOCAL_ACCESS_TOKEN_ENV]

    expect(hasConfiguredLocalAccessToken()).toBe(false)
    expect(isLocalAccessAuthorized(new Request('http://127.0.0.1:3456/api/status'), 'anything')).toBe(false)
  })

  test('Agent bindings require the exact current launch bearer and a direct CLI origin', () => {
    process.env[LOCAL_ACCESS_TOKEN_ENV] = 'host-credential'
    process.env[PET_ACCESS_TOKEN_ENV] = 'pet-credential'
    const authorized = (path: string, authorization?: string, address: string | null = '127.0.0.1') => {
      const url = new URL(path, 'http://127.0.0.1:3456')
      const headers = new Headers({ host: url.host })
      if (authorization) headers.set('authorization', authorization)
      const request = new Request(url, { method: 'POST', headers })
      return isLocalAgentProxyAuthorized(request, url, 3456, address)
    }
    const binding = '/proxy/agent-bindings'
    const bearer = 'Bearer host-credential'
    expect(authorized(binding, bearer)).toBe(true)
    expect(authorized(binding, bearer, '::ffff:127.0.0.1')).toBe(true)
    for (const address of [null, '', '192.0.2.1', '::ffff:192.0.2.1', '2001:db8::1']) {
      expect(authorized(binding, bearer, address)).toBe(false)
    }
    const missingHost = new Request('http://127.0.0.1:3456' + binding, {
      method: 'POST', headers: { authorization: bearer },
    })
    expect(isLocalAgentProxyAuthorized(missingHost, new URL(missingHost.url), 3456, '127.0.0.1')).toBe(false)
    for (const invalid of [undefined, 'Bearer pet-credential', 'Bearer h5-key', 'Bearer model-key',
      'Bearer host-credential extra', 'Bearer host-credential,other', 'Basic host-credential']) {
      expect(authorized(binding, invalid)).toBe(false)
    }
    for (const path of [binding + '?extra=1', binding + '?token=host-credential',
      'https://127.0.0.1:3456' + binding, 'http://external.invalid:3456' + binding]) {
      expect(authorized(path, bearer)).toBe(false)
    }
    const inference = '/proxy/providers/~process-fixture/v1/messages'
    expect(authorized(inference + '?beta=true', bearer)).toBe(true)
    expect(authorized(inference + '?localToken=host-credential', bearer)).toBe(false)
    process.env[LOCAL_ACCESS_TOKEN_ENV] = 'next-credential'
    expect(authorized(binding, bearer)).toBe(false)
    expect(authorized(inference, bearer)).toBe(false)
  })

  test('the mobile launch bearer keeps Messages and SDK access without exposing desktop Agent bindings', () => {
    const originalExecutable = process.execPath
    const embedded = Bun.embeddedFiles
    const originalAuth = process.env.SERVER_AUTH_REQUIRED
    const originalInstance = process.env.ECHOFLOW_MOBILE_INSTANCE
    try {
      process.execPath = 'libagentmates-sidecar.so'
      Object.assign(Bun, { embeddedFiles: [new Blob(['compiled fixture'])] })
      process.env.SERVER_AUTH_REQUIRED = '1'
      process.env.ECHOFLOW_MOBILE_INSTANCE = crypto.randomUUID()
      process.env[LOCAL_ACCESS_TOKEN_ENV] = 'phone-credential'
      const access = createMobileRuntimeAccess('127.0.0.1')!
      const headers = { host: '127.0.0.1:3456', authorization: 'Bearer phone-credential' }
      const origin = 'http://127.0.0.1:3456'
      const binding = '/proxy/agent-bindings'
      const request = new Request(origin + binding, { method: 'POST', headers })
      expect(isLocalAgentProxyAuthorized(request, new URL(request.url), 3456, '127.0.0.1')).toBe(false)
      expect(isPhoneWorkspaceRoute('POST', binding, true)).toBe(false)
      expect(isPhoneWorkspaceRoute('POST', binding, false)).toBe(false)
      const reject = (method: string, path: string, address = '127.0.0.1') => {
        const url = new URL(path, origin)
        return access.reject(new Request(url, { method, headers }), url, address, 3456)
      }
      for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
        expect(reject(method, binding)?.status).toBe(404)
      }
      expect(reject('POST', binding, '192.0.2.1')?.status).toBe(403)
      expect(reject('POST', '/proxy/v1/messages')).toBeNull()
      expect(reject('POST', '/proxy/providers/custom-key/v1/messages?beta=true')).toBeNull()
      expect(reject('POST', '/proxy/providers/~process-fixture/v1/messages')).toBeNull()
      expect(reject('GET', '/sdk/session?token=fixture')).toBeNull()
    } finally {
      process.execPath = originalExecutable
      Object.assign(Bun, { embeddedFiles: embedded })
      if (originalAuth === undefined) delete process.env.SERVER_AUTH_REQUIRED
      else process.env.SERVER_AUTH_REQUIRED = originalAuth
      if (originalInstance === undefined) delete process.env.ECHOFLOW_MOBILE_INSTANCE
      else process.env.ECHOFLOW_MOBILE_INSTANCE = originalInstance
    }
  })

  test('the P2P endpoint link takes only its own token, and only from loopback', () => {
    const original = process.env[P2P_ENDPOINT_TOKEN_ENV]
    try {
      process.env[LOCAL_ACCESS_TOKEN_ENV] = 'desktop-secret'
      delete process.env[P2P_ENDPOINT_TOKEN_ENV]
      // Unset: the link stays closed, whatever is presented.
      expect(isP2PEndpointAuthorized('anything', '127.0.0.1')).toBe(false)
      expect(isP2PEndpointAuthorized('', '127.0.0.1')).toBe(false)
      process.env[P2P_ENDPOINT_TOKEN_ENV] = 'endpoint-secret'
      expect(isP2PEndpointAuthorized('endpoint-secret', '127.0.0.1')).toBe(true)
      expect(isP2PEndpointAuthorized('endpoint-secret', '::1')).toBe(true)
      expect(isP2PEndpointAuthorized('endpoint-secret', '::ffff:127.0.0.1')).toBe(true)
      expect(isP2PEndpointAuthorized(null, '127.0.0.1')).toBe(false)
      expect(isP2PEndpointAuthorized('endpoint-secreT', '127.0.0.1')).toBe(false)
      expect(isP2PEndpointAuthorized('endpoint-secret-and-more', '127.0.0.1')).toBe(false)
      // The local access token no longer opens it.
      expect(isP2PEndpointAuthorized('desktop-secret', '127.0.0.1')).toBe(false)
      expect(isP2PEndpointAuthorized('endpoint-secret', '192.168.1.20')).toBe(false)
      expect(isP2PEndpointAuthorized('endpoint-secret', '')).toBe(false)
    } finally {
      if (original === undefined) delete process.env[P2P_ENDPOINT_TOKEN_ENV]
      else process.env[P2P_ENDPOINT_TOKEN_ENV] = original
    }
  })

  test('keeps the pet capability independent from the desktop master token', () => {
    process.env[LOCAL_ACCESS_TOKEN_ENV] = 'desktop-secret'
    process.env[PET_ACCESS_TOKEN_ENV] = 'pet-secret'
    const request = new Request('http://127.0.0.1:3456/api/sessions', {
      headers: { Authorization: 'Bearer pet-secret' },
    })

    expect(hasConfiguredPetAccessToken()).toBe(true)
    expect(isPetAccessAuthorized(request)).toBe(true)
    expect(isLocalAccessAuthorized(request)).toBe(false)
    expect(isPetAccessAuthorized(request, 'desktop-secret')).toBe(false)
  })
})
