import { isLocalHostname, normalizeHostUrl } from './connection'
import type { Host } from './types'
import { CURRENT_DESKTOP_PERSISTENCE, LEGACY_STORAGE_KEY_MAP } from '../../../src/shared/brandCompatibility'

/**
 * H5：桌面服务端把这份网页版托管给手机浏览器。页面所在的电脑就是唯一的电脑，
 * 没有添加、切换、配对电脑这些步骤——连接由桌面 H5 的入口（令牌页、远程配对页）
 * 完成，这里只沿用它已经验证过的那份凭据。
 */

/** 桌面 H5 入口验证令牌后写下的两个键，见 desktop/src/lib/desktopRuntime.ts。 */
export const H5_SERVER_URL_STORAGE_KEY = 'agentmates-h5-server-url'
export const H5_TOKEN_STORAGE_KEY = 'agentmates-h5-token'
export const H5_HOST_ID = 'h5'
export const H5_HOST_NAME = '这台电脑'

export type H5Location = { origin: string; hostname: string }
export type H5Storage = { getItem(key: string): string | null }

/**
 * 页面能直接用的连接方式，按优先级：
 * - token：局域网 H5，桌面入口验证过、属于这个地址的访问令牌；
 * - cookie：远程浏览器，桌面入口配对后由服务端种下的设备 Cookie，浏览器自己带上；
 * - loopback：就在这台电脑上打开，服务端信任回环地址，不需要凭据。
 */
export type H5Credential =
  | { kind: 'token'; token: string }
  | { kind: 'cookie' }
  | { kind: 'loopback' }

/** 只取属于当前地址的令牌：令牌只对验证它的那台服务器有效。 */
export function storedH5Token(location: H5Location, storage: H5Storage | null): string | null {
  const pair = readH5Pairing(location, storage)
  return pair && 'token' in pair ? pair.token : null
}

function readH5Pairing(location: H5Location, storage: H5Storage | null): { token: string } | { entry: string } | null {
  if (!storage) return null
  try {
    let server = storage.getItem(H5_SERVER_URL_STORAGE_KEY)
    let token = storage.getItem(H5_TOKEN_STORAGE_KEY)
    const oldServer = storage.getItem(LEGACY_STORAGE_KEY_MAP.h5ServerUrl)
    const oldToken = storage.getItem(LEGACY_STORAGE_KEY_MAP.h5Token)
    // 地址和令牌只能成对恢复。桌面入口已清除或迁移状态不明的旧键不能复活。
    const legacy = server === null && token === null
    if (legacy) {
      for (const key of [H5_SERVER_URL_STORAGE_KEY, H5_TOKEN_STORAGE_KEY]) {
        const copied = storage.getItem(CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix + key)
        if (copied !== null && copied !== 'retry') return null
      }
      server = oldServer
      token = oldToken
    }
    const value = token?.trim()
    if (!server || !value || new URL(server).origin !== location.origin) return null
    // 有桌面版本号却只有旧键时，交还桌面入口按其版本规则迁移。
    if (legacy && (storage.getItem(CURRENT_DESKTOP_PERSISTENCE.versionKey) !== null ||
        storage.getItem(LEGACY_STORAGE_KEY_MAP.persistenceVersion) !== null)) {
      return { entry: h5EntryUrl(location, false) }
    }
    // 手机页只访问根 API 和 /ws。子路径属于另一部署，连根网关也不探测。
    if (rootAddress(server) !== location.origin || /\s|[\u0000-\u001f\u007f]/.test(value)) {
      return { entry: h5EntryUrl(location, false) }
    }
    // 桌面按键迁移后，只有一半与旧配对相同的记录需要桌面再次确认。
    const mixed = (rootAddress(oldServer) === location.origin) !== (oldToken?.trim() === value)
    if (mixed && storage.getItem('agentmates-h5-confirmed-url') !== location.origin) {
      return { entry: h5EntryUrl(location, false) }
    }
    return { token: value }
  } catch {
    return null
  }
}

function rootAddress(value: string | null): string | null {
  if (!value || /[?#]/.test(value)) return null
  try {
    return normalizeHostUrl(value.trim().replace(/\/+$/, ''), 'lan')
  } catch {
    return null
  }
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\./.test(host)
}

/**
 * 页面这台电脑。`auth` 沿用原生 App 的含义：remote 表示经公网网关访问
 * （首页显示「公网」、读取授权到期时间），其余都是 lan。
 */
export function h5Host(location: H5Location, credential: H5Credential): Host {
  return {
    id: H5_HOST_ID,
    name: H5_HOST_NAME,
    url: location.origin,
    auth: credential.kind === 'cookie' && !isLocalHostname(location.hostname) ? 'remote' : 'lan',
    page: true,
  }
}

/** 请求和 WebSocket 里携带的凭据字符串；Cookie 和回环地址不需要。 */
export function h5CredentialValue(credential: H5Credential): string {
  return credential.kind === 'token' ? credential.token : ''
}

/**
 * 凭据失效或缺失时回到桌面 H5 入口：那里有令牌页和远程配对页，完成后会再送回来。
 * 局域网入口带上 `reconnect`：桌面 index.html 对已存令牌的手机会直接跳回这里，
 * 带参数才会重新验证令牌（失效的令牌在那里被清掉、显示令牌页）。
 */
export function h5EntryUrl(location: H5Location, remote: boolean): string {
  return `${location.origin}${remote ? '/remote' : '/?reconnect=1'}`
}

type SessionProbe = (
  url: string,
  init: { credentials: 'same-origin'; redirect: 'error'; signal?: AbortSignal }
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

export type H5Resolution =
  | { credential: H5Credential; host: Host }
  /** 这个页面还没连上：回到桌面入口（局域网是令牌页，远程网关是配对页）。 */
  | { entry: string }

/**
 * 决定页面用哪种凭据连接电脑。令牌不需要请求就能判断；没有令牌时问一次
 * 远程网关的会话接口——只有网关会回答它（主服务端对浏览器一律拒绝），
 * 回答了「未登录」就说明这是远程网关上一个还没配对的浏览器。
 */
export async function resolveH5Session(input: {
  location: H5Location
  storage: H5Storage | null
  fetch: SessionProbe
  signal?: AbortSignal
}): Promise<H5Resolution> {
  const { location } = input
  const pair = readH5Pairing(location, input.storage)
  if (pair) {
    if ('entry' in pair) return pair
    const credential = { kind: 'token', token: pair.token } as const
    return { credential, host: h5Host(location, credential) }
  }
  let gateway = false
  try {
    const response = await input.fetch(`${location.origin}/api/public-access/session`, {
      credentials: 'same-origin',
      redirect: 'error',
      signal: input.signal,
    })
    if (response.ok) {
      gateway = true
      const session = (await response.json()) as { authenticated?: unknown } | null
      if (session?.authenticated === true) {
        const credential = { kind: 'cookie' } as const
        return { credential, host: h5Host(location, credential) }
      }
    }
  } catch (error) {
    if (input.signal?.aborted) throw error
    // 网络失败时不判断是不是网关；回环地址仍可直接连接。
  }
  if (!gateway && isLoopbackHostname(location.hostname)) {
    const credential = { kind: 'loopback' } as const
    return { credential, host: h5Host(location, credential) }
  }
  return { entry: h5EntryUrl(location, gateway) }
}
