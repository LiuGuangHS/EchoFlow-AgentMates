import { bytesToBase64 } from './base64'
import { connectionHeaders, hostOrigin } from './connection'
import { phoneId } from './localRuntime'
import type { RemoteHostHello, RemoteImPlatform } from '../../../src/server/services/remoteHostProtocol'
import type {
  CreateSessionInput,
  HistoryPage,
  Host,
  PairClaim,
  PairRequest,
  Session,
} from './types'

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string
  ) {
    super(message)
    this.name = 'ApiError'
  }
}
export type RequestOptions = {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  body?: unknown
  rawBody?: Uint8Array
  contentType?: string
  signal?: AbortSignal
  timeoutMs?: number
}
type RequestControlOptions = Pick<RequestOptions, 'signal' | 'timeoutMs'>
export type LocalRuntimeStatus = {
  version?: string
  uptime?: number
  rssBytes?: number
}
type DirectorySize = number | 'limit' | 'unavailable'
export type LocalStoragePreview = { project: DirectorySize; config: DirectorySize }
export type ConnectionDiagnostics = {
  version?: string
  expiresAt?: number
  headless?: boolean
  systemBrowser?: boolean
  chineseFonts?: RemoteHostHello['diagnostics']['chineseFonts']
}

// 仅接受正式发布使用的三段数字，忽略开发占位符和任意构建标记。
function releasedVersion(version: unknown) {
  return typeof version === 'string' && version.length <= 32 && version !== '0.0.0' &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) ? version : undefined
}

type ConnectionFailure =
  | 'unauthorized' | 'denied' | 'changed' | 'unsupported' | 'busy'
  | 'timeout' | 'unreachable' | 'invalid' | 'failed'

export function connectionFailure(error: unknown): ConnectionFailure {
  if (!(error instanceof ApiError)) return 'failed'
  if (error.status === 401) return 'unauthorized'
  if (error.status === 403) return 'denied'
  if (error.status === 409 || error.code === 'LOCAL_INSTANCE_MISMATCH') return 'changed'
  if (error.status === 404 || error.status === 426) return 'unsupported'
  if (error.status === 429) return 'busy'
  if (error.code === 'TIMEOUT') return 'timeout'
  if (error.code === 'NETWORK_ERROR' || error.status >= 500) return 'unreachable'
  if (error.code === 'INVALID_RESPONSE' || error.code === 'REDIRECT_BLOCKED') return 'invalid'
  if (error.code === 'INVALID_AUTH') return 'unauthorized'
  return 'failed'
}

function validSize(value: unknown): value is DirectorySize {
  return value === 'limit' || value === 'unavailable' ||
    (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
}

// Metro only bundles mobile and shared sources. Keep the wire types tied to the host protocol.
const hostProtocol: RemoteHostHello['protocol'] = 1
export const remoteImNames: Record<RemoteImPlatform, string> = Object.freeze({
  telegram: 'Telegram', feishu: '飞书', wechat: '微信', dingtalk: '钉钉',
  whatsapp: 'WhatsApp', wecom: '企业微信', qq: 'QQ', slack: 'Slack',
})
type RemoteImReply = { running?: unknown; states?: unknown }
export type RemoteHostStatus = {
  im: boolean
  extensions: boolean
  running: RemoteImPlatform[]
  expiresAt: number
}

function invalidHostResponse() {
  return new ApiError('电脑返回的授权状态无效', 0, 'INVALID_RESPONSE')
}

function validRemoteId(id: unknown): id is string {
  return typeof id === 'string' && /^[\w.:-]{1,128}$/.test(id)
}

function runningChannels(result: RemoteImReply, requireStates: boolean): RemoteImPlatform[] {
  const running = result?.running
  if (!Array.isArray(running) || running.length > Object.keys(remoteImNames).length ||
      !running.every(id => typeof id === 'string' && Object.hasOwn(remoteImNames, id)) ||
      new Set(running).size !== running.length) throw invalidHostResponse()
  // Standalone hosts report online channels, desktop hosts only report running adapters.
  const states = result.states
  if (requireStates || states !== undefined) {
    if (!states || typeof states !== 'object' || Array.isArray(states)) throw invalidHostResponse()
    const entries = Object.entries(states)
    for (const [id, state] of entries) {
      if (!Object.hasOwn(remoteImNames, id) ||
          !['connecting', 'online', 'reconnecting', 'expired', 'offline'].includes(state) ||
          (state === 'online') !== running.includes(id)) throw invalidHostResponse()
    }
    if (running.some(id => !Object.hasOwn(states, id))) throw invalidHostResponse()
  }
  return running
}

export type FetchResponse = {
  ok: boolean
  status: number
  url: string
  redirected: boolean
  text(): Promise<string>
  body?: ReadableStream<Uint8Array> | null
  /** Binary bodies (tool images). Expo's fetch and the web fetch provide both. */
  arrayBuffer?(): Promise<ArrayBuffer>
  /** The body as base64, when it already arrived that way (the direct path): no decode and re-encode. */
  base64?(): Promise<string>
  headers?: { get(name: string): string | null }
}
export type FetchAdapter = (
  input: string,
  init: {
    method: string
    headers: Record<string, string>
    body?: string | ArrayBuffer
    signal: AbortSignal
    redirect: 'error'
    credentials: FetchCredentials
  }
) => Promise<FetchResponse>
/**
 * `omit` everywhere except the H5 page the computer serves itself: there a
 * remote browser is authenticated by its device cookie, which only a
 * same-origin request carries.
 */
export type FetchCredentials = 'omit' | 'same-origin'
export type ApiClientOptions = {
  /** Ephemeral identity supplied by the native launcher, never from a pairing URL. */
  localInstanceId?: string
  fetch?: FetchAdapter
  /** Browser events need a streaming response. The direct tunnel buffers complete bodies. */
  streamFetch?: FetchAdapter
  credentials?: FetchCredentials
  /** Until the computer answers (response headers). */
  timeoutMs?: number
  /** Reading the body once the computer has answered. */
  bodyTimeoutMs?: number
}
/**
 * Once headers arrive the computer is clearly online; a large body over a slow
 * tunnel needs longer than the 15 s "is the computer there" budget.
 */
const BODY_TIMEOUT_MS = 60_000
export type ToolImageVariant = 'thumb' | 'full'
const TOOL_IMAGE_PATH = /^\/api\/sessions\/[^/?#]+\/tool-images\/[^/?#]+\/\d+$/
/** Markdown 本地图片：`/api/sessions/:id/media-image?path=<encoded>&variant=thumb|full`。 */
const SESSION_MEDIA_IMAGE_PATH = /^\/api\/sessions\/[^/?#]+\/media-image\?path=[^&#]+$/

/** Native callers must inject expo/fetch, whose iOS/Android transports honor redirect:'error'. */
export class ApiClient {
  readonly host: Host
  #registryHost: Host
  #credential: string
  #fetch: FetchAdapter
  #streamFetch: FetchAdapter
  #timeoutMs: number
  #bodyTimeoutMs: number
  #credentials: FetchCredentials
  #localInstanceId?: string
  // The registry UUID is unrelated to either server identity. A conflict retires this binding.
  #remoteIdentity?: Pick<RemoteHostHello, 'hostId' | 'deviceId'> | null
  constructor(host: Host, credential: string, options: ApiClientOptions = {}) {
    this.#registryHost = host
    this.host = Object.freeze({
      ...host,
      url: hostOrigin(host),
    })
    this.#credential = credential
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis)
    this.#streamFetch = options.streamFetch ?? this.#fetch
    this.#timeoutMs = options.timeoutMs ?? 15000
    this.#bodyTimeoutMs = options.bodyTimeoutMs ?? BODY_TIMEOUT_MS
    this.#credentials = options.credentials ?? 'omit'
    if (options.localInstanceId !== undefined) {
      if (!options.localInstanceId.trim() || !credential || host.page ||
          host.auth !== 'lan' || this.#credentials !== 'omit' ||
          !/^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(this.host.url))
        throw new ApiError('本机运行地址或凭据无效', 0, 'INVALID_LOCAL_RUNTIME')
      this.#localInstanceId = options.localInstanceId
    }
    connectionHeaders(this.host, credential)
    Object.freeze(this)
  }

  /** Screens share a registry entry, but each client freezes its own destination and authorization. */
  sameConnection(other: ApiClient): boolean {
    return this.#registryHost === other.#registryHost &&
      this.host.id === other.host.id && this.host.url === other.host.url &&
      this.host.auth === other.host.auth && this.host.page === other.host.page &&
      this.#credential === other.#credential && this.#credentials === other.#credentials &&
      this.#localInstanceId === other.#localInstanceId
  }

  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    return this.#json<T>(path, options)
  }

  #json<T>(path: string, options: RequestOptions, remote?: { hostId?: string }): Promise<T> {
    return this.#send(path, options, 'application/json', async (response) => {
      const raw = await response.text()
      let value: unknown
      try {
        value = raw ? JSON.parse(raw) : undefined
      } catch {
        throw new ApiError(
          '服务器返回了无效数据',
          response.status,
          'INVALID_RESPONSE'
        )
      }
      if (!response.ok) {
        const creating = options.method === 'POST' && path === '/api/sessions'
        throw failure(response.status, value, creating)
      }
      return value as T
    }, remote)
  }

  /** A referenced tool or session media image as a data URI, ready for <Image source={{ uri }} />. */
  image(
    path: string,
    variant: ToolImageVariant,
    options?: RequestControlOptions
  ): Promise<string> {
    const isToolImage = TOOL_IMAGE_PATH.test(path)
    const isMediaImage = !isToolImage && SESSION_MEDIA_IMAGE_PATH.test(path)
    if (!isToolImage && !isMediaImage)
      return Promise.reject(new ApiError('图片地址无效', 0, 'INVALID_PATH'))
    const requestPath = isToolImage ? `${path}?variant=${variant}` : `${path}&variant=${variant}`
    return this.#send(requestPath, options ?? {}, 'image/*', async (response) => {
      if (!response.ok) {
        let value: unknown
        try {
          value = JSON.parse(await response.text())
        } catch {
          /* Not a JSON error body. */
        }
        throw failure(response.status, value)
      }
      if (!response.arrayBuffer && !response.base64)
        throw new ApiError('当前网络组件无法读取图片', 0, 'UNSUPPORTED')
      const type = response.headers?.get('Content-Type')?.split(';')[0]?.trim()
      if (!type?.startsWith('image/') || type === 'image/svg+xml')
        throw new ApiError('服务器返回了无效图片', response.status, 'INVALID_RESPONSE')
      const encoded = response.base64
        ? await response.base64()
        : bytesToBase64(new Uint8Array(await response.arrayBuffer!()))
      return `data:${type};base64,${encoded}`
    })
  }

  async events(path: string, signal: AbortSignal, read: (body: ReadableStream<Uint8Array>) => Promise<void>) {
    return this.#send(path, { signal }, 'text/event-stream', async (response) => {
      if (response.status !== 200 || !response.body ||
          response.headers?.get('content-type')?.split(';')[0]?.trim() !== 'text/event-stream') {
        void response.body?.cancel().catch(() => {})
        throw new ApiError('这台电脑没有提供浏览器实况', response.status, 'STREAM_UNAVAILABLE')
      }
      return read(response.body)
    })
  }

  async #send<T>(
    path: string,
    options: RequestOptions,
    accept: string,
    read: (response: FetchResponse) => Promise<T>,
    remote?: { hostId?: string }
  ): Promise<T> {
    if (
      !path.startsWith('/') ||
      path.startsWith('//') ||
      path.includes('\\') ||
      path.includes('#')
    )
      throw new ApiError('请求路径无效', 0, 'INVALID_PATH')
    const url = new URL(path, this.host.url)
    if (url.origin !== this.host.url)
      throw new ApiError('禁止跨主机请求', 0, 'CROSS_ORIGIN')
    if (options.body !== undefined && options.rawBody !== undefined)
      throw new ApiError('请求不能同时包含 JSON 和二进制数据', 0, 'INVALID_BODY')
    const controller = new AbortController()
    let timedOut: 'headers' | 'body' | null = null
    const timeoutMs = options.timeoutMs ?? this.#timeoutMs
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
      throw new ApiError('请求超时配置无效', 0, 'INVALID_TIMEOUT')
    const abort = () => controller.abort(options.signal?.reason)
    if (options.signal?.aborted) abort()
    else options.signal?.addEventListener('abort', abort, { once: true })
    const expire = (phase: 'headers' | 'body') => () => {
      timedOut = phase
      controller.abort()
    }
    let timer = setTimeout(expire('headers'), timeoutMs)
    try {
      if (controller.signal.aborted)
        throw new ApiError('请求已取消', 0, 'ABORTED')
      const streaming = accept === 'text/event-stream'
      // A host handshake registers the device. Use the pinned Expo transport without tunnel replay.
      const fetchResponse = streaming || remote ? this.#streamFetch : this.#fetch
      const response = await fetchResponse(url.toString(), {
        method: options.method ?? 'GET',
        headers: {
          Accept: accept,
          ...connectionHeaders(this.host, this.#credential),
          ...(remote && { 'X-EchoFlow-Protocol': String(hostProtocol) }),
          ...(remote?.hostId && { 'X-EchoFlow-Host': remote.hostId }),
          ...(options.rawBody !== undefined
            ? { 'Content-Type': options.contentType ?? 'application/octet-stream' }
            : options.body !== undefined
              ? { 'Content-Type': 'application/json' }
              : {}),
        },
        body:
          options.rawBody !== undefined
            // Copy just this view, including its byte offset and length. An
            // ArrayBuffer is supported by Expo's iOS/Android fetch transport.
            ? new Uint8Array(options.rawBody).buffer
            : options.body === undefined
              ? undefined
              : JSON.stringify(options.body),
        signal: controller.signal,
        redirect: 'error',
        credentials: this.#credentials,
      })
      // Defense in depth for injected adapters. Never consume data from redirected responses.
      if (
        response.redirected ||
        (response.url && new URL(response.url).origin !== this.host.url) ||
        (response.status >= 300 && response.status < 400)
      ) {
        void response.body?.cancel().catch(() => {})
        throw new ApiError(
          '服务器重定向已被拒绝',
          response.status,
          'REDIRECT_BLOCKED'
        )
      }
      // The computer answered; from here a slow link only needs more time.
      clearTimeout(timer)
      if (!streaming) timer = setTimeout(expire('body'), Math.max(timeoutMs, this.#bodyTimeoutMs))
      return await read(response)
    } catch (error) {
      if (timedOut === 'headers')
        throw new ApiError(this.#localInstanceId ? '本机服务连接超时，请重试。' : '连接超时，请检查电脑是否在线', 0, 'TIMEOUT')
      if (timedOut === 'body')
        throw new ApiError('网络太慢，内容没能及时传完，请稍后重试', 0, 'TIMEOUT')
      if (options.signal?.aborted)
        throw new ApiError('请求已取消', 0, 'ABORTED')
      if (error instanceof ApiError) throw error
      throw new ApiError('无法连接服务器，请检查地址与网络', 0, 'NETWORK_ERROR')
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', abort)
    }
  }
  get<T>(path: string, options?: RequestControlOptions) {
    return this.request<T>(path, options)
  }
  post<T>(
    path: string,
    body?: unknown,
    options?: RequestControlOptions
  ) {
    return this.request<T>(path, { ...options, method: 'POST', body })
  }
  put<T>(path: string, body?: unknown) {
    return this.request<T>(path, { method: 'PUT', body })
  }
  patch<T>(path: string, body?: unknown) {
    return this.request<T>(path, { method: 'PATCH', body })
  }
  delete<T>(path: string) {
    return this.request<T>(path, { method: 'DELETE' })
  }
  async #localReceipt(instanceId: string, preview: boolean, options?: RequestControlOptions) {
    if (!this.#localInstanceId || this.#localInstanceId !== instanceId || (preview && this.host.id !== phoneId))
      throw new ApiError('本机服务已更换，请重新连接本机。', 0, 'LOCAL_INSTANCE_MISMATCH')
    const path = preview ? '/api/status?storagePreview=' + encodeURIComponent(instanceId) : '/api/status'
    const result = await this.get<LocalRuntimeStatus & { status: string; instanceId: string; storagePreview?: unknown }>(
      path, { signal: options?.signal, timeoutMs: options?.timeoutMs }
    )
    if (result?.status !== 'ok' || result.instanceId !== instanceId)
      throw new ApiError('本机服务已更换，请重新连接本机。', 0, 'LOCAL_INSTANCE_MISMATCH')
    return result
  }

  /** 只读取原生启动器绑定的实例。旧核心只需提供成功状态和实例 ID。 */
  async localStatus(instanceId: string, options?: RequestControlOptions): Promise<LocalRuntimeStatus> {
    const { version, uptime, rssBytes } = await this.#localReceipt(instanceId, false, options)
    return {
      version: releasedVersion(version),
      uptime: typeof uptime === 'number' && Number.isSafeInteger(uptime) && uptime >= 0 ? uptime : undefined,
      rssBytes: typeof rssBytes === 'number' && Number.isSafeInteger(rssBytes) && rssBytes > 0 ? rssBytes : undefined,
    }
  }
  async localStoragePreview(instanceId: string, options?: RequestControlOptions): Promise<LocalStoragePreview | undefined> {
    const { storagePreview } = await this.#localReceipt(instanceId, true, options)
    // 旧核心忽略查询参数，只返回健康状态。
    if (storagePreview === undefined) return
    if (!storagePreview || typeof storagePreview !== 'object' ||
        !('project' in storagePreview) || !validSize(storagePreview.project) ||
        !('config' in storagePreview) || !validSize(storagePreview.config)) {
      throw new ApiError('本机返回的存储用量无效。', 0, 'INVALID_RESPONSE')
    }
    return { project: storagePreview.project, config: storagePreview.config }
  }

  async verify(
    options?: RequestControlOptions
  ): Promise<{ ok: true }> {
    if (this.#localInstanceId) {
      await this.localStatus(this.#localInstanceId, options)
      return { ok: true }
    }
    // An H5 page opened on the computer itself is trusted by its loopback
    // address and has no token to verify; any authenticated read proves it.
    if (this.host.auth === 'lan' && !this.#credential)
      return this.get<unknown>('/api/status', options).then(() => ({ ok: true as const }))
    if (this.host.auth === 'lan')
      return this.post<{ ok: true }>(
        '/api/h5-access/verify',
        undefined,
        options
      )
    await this.#publicSession(options)
    return { ok: true }
  }

  async #publicSession(options?: RequestControlOptions) {
    const session = await this.get<{ authenticated: boolean; expiresAt?: number }>(
      '/api/public-access/session',
      options
    )
    if (typeof session?.authenticated !== 'boolean')
      throw new ApiError('电脑返回了无效的配对状态，请重试。', 0, 'INVALID_RESPONSE')
    if (!session.authenticated)
      throw new ApiError('需要重新配对这台电脑', 401, 'PAIRING_REQUIRED')
    return session
  }

  /** Manual check on the selected native device. No logs, accounts or workspace data. */
  async connectionDiagnostics(
    signal: AbortSignal,
    instanceId?: string,
    expectedExpiry?: number
  ): Promise<ConnectionDiagnostics> {
    if (this.host.page || this.#credentials !== 'omit' || !this.#credential)
      throw new ApiError('需要原生 App 连接', 0, 'INVALID_AUTH')
    const options = { signal, timeoutMs: 6000 }
    if (this.host.id === phoneId) {
      if (!instanceId) throw new ApiError('本机未连接', 0, 'LOCAL_INSTANCE_MISMATCH')
      const { version } = await this.localStatus(instanceId, options)
      return version ? { version } : {}
    }
    if (this.#localInstanceId || instanceId !== undefined)
      throw new ApiError('连接已更换', 0, 'LOCAL_INSTANCE_MISMATCH')
    if (this.host.auth === 'lan') {
      // A health receipt alone does not prove the LAN credential was accepted.
      if ((await this.verify(options))?.ok !== true) throw invalidHostResponse()
      const status = await this.get<{ status?: string; version?: unknown }>('/api/status', options)
      if (status?.status !== 'ok') throw invalidHostResponse()
      const version = releasedVersion(status.version)
      return version ? { version } : {}
    }
    return this.#withRemoteHost(signal, hello => {
      const result: ConnectionDiagnostics = { expiresAt: hello.expiresAt }
      const version = releasedVersion(hello.version)
      if (version) result.version = version
      const info = hello.diagnostics
      if (typeof info?.headless === 'boolean') result.headless = info.headless
      if (typeof info?.systemBrowser === 'boolean') result.systemBrowser = info.systemBrowser
      if (info?.chineseFonts === 'available' || info?.chineseFonts === 'missing' || info?.chineseFonts === 'unknown')
        result.chineseFonts = info.chineseFonts
      return result
    }, expectedExpiry)
  }

  async remoteHostStatus(signal: AbortSignal): Promise<RemoteHostStatus> {
    return this.#withRemoteHost(signal, async ({ capabilities, expiresAt, hostId }) => {
      const { im, extensions } = capabilities
      if (!im) return { im, extensions, expiresAt, running: [] }
      const running = await this.#remoteChannels(hostId, capabilities.imReconnect === true, signal)
      return { im: running !== null, extensions, expiresAt, running: running ?? [] }
    })
  }

  /** Only explicit native checks may register the device. Keep the full hello private. */
  async #withRemoteHost<T>(
    signal: AbortSignal,
    read: (hello: RemoteHostHello) => T | Promise<T>,
    expectedExpiry?: number
  ): Promise<T> {
    if (this.host.auth !== 'remote' || this.host.page || this.#credentials !== 'omit' ||
        !/^native_[\w-]{43}$/.test(this.#credential))
      throw new ApiError('需要原生 App 公网配对', 0, 'INVALID_AUTH')
    const changed = () => new ApiError('电脑或配对设备已变更，请重新连接', 409, 'HOST_CHANGED')
    if (this.#remoteIdentity === null) throw changed()
    try {
      const { expiresAt } = await this.#publicSession({ signal })
      if (expiresAt === undefined) throw invalidHostResponse()
      const check = (deadline: number) => {
        if (signal.aborted) throw new ApiError('请求已取消', 0, 'ABORTED')
        if (!Number.isSafeInteger(deadline)) throw invalidHostResponse()
        if (deadline <= Date.now())
          throw new ApiError('需要重新配对这台电脑', 401, 'PAIRING_REQUIRED')
        if (this.#remoteIdentity === null) throw changed()
      }
      check(expiresAt)
      // The handshake registers this phone. Reject a replaced pairing before that step.
      if (expectedExpiry !== undefined && expiresAt !== expectedExpiry) throw changed()
      const hello = await this.#json<RemoteHostHello>('/api/remote-host', { signal }, {
        hostId: this.#remoteIdentity?.hostId,
      })
      if (!hello || !Number.isSafeInteger(hello.protocol)) throw invalidHostResponse()
      if (hello.protocol !== hostProtocol) throw new ApiError('电脑协议版本不兼容', 426)
      check(hello.expiresAt)
      const { hostId, deviceId, capabilities } = hello
      if (!validRemoteId(hostId) || hostId === 'local' || !validRemoteId(deviceId) ||
          hello.expiresAt !== expiresAt || capabilities?.localRuntimeControl !== false ||
          typeof capabilities.im !== 'boolean' || typeof capabilities.extensions !== 'boolean')
        throw invalidHostResponse()
      const pinned = this.#remoteIdentity
      if (pinned && (hostId !== pinned.hostId || deviceId !== pinned.deviceId)) throw changed()
      this.#remoteIdentity = { hostId, deviceId }
      const result = await read(hello)
      check(expiresAt)
      return result
    } catch (error) {
      if (!signal.aborted && error instanceof ApiError && error.status === 409) this.#remoteIdentity = null
      throw error
    }
  }

  async #remoteChannels(hostId: string, requireStates: boolean, signal: AbortSignal) {
    try {
      const reply = await this.#json<RemoteImReply>('/api/remote-host/im', { signal }, { hostId })
      return runningChannels(reply, requireStates)
    } catch (error) {
      // The IM grant may be withdrawn independently after the handshake.
      if (error instanceof ApiError && error.status === 403) return null
      throw error
    }
  }

  listSessions() {
    return this.get<{ sessions: Session[]; total: number }>('/api/sessions')
  }
  async createSession({ recoverOnly, ...input }: CreateSessionInput) {
    if (recoverOnly && !input.requestId?.trim())
      throw new ApiError('缺少任务创建请求号', 400, 'BAD_REQUEST')
    // 旧服务可能忽略新增字段，找回时只能走专用路径。
    return this.post<{ sessionId: string; workDir?: string }>(
      recoverOnly ? '/api/sessions/recover-create' : '/api/sessions',
      input
    )
  }
  history(
    id: string,
    cursor?: string,
    options?: RequestControlOptions
  ) {
    // media=ref: tool images arrive as references and are downloaded only when shown.
    return this.get<HistoryPage>(
      `/api/sessions/${encodeURIComponent(id)}/messages?media=ref${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      options
    )
  }
  pair(secret: string, name: string) {
    if (this.host.auth !== 'remote')
      return Promise.reject(
        new ApiError('仅远程连接使用配对流程', 0, 'INVALID_AUTH')
      )
    return this.post<PairRequest>('/api/public-access/pair', {
      secret,
      name,
      clientType: 'native',
    })
  }
  claimPair(id: string, claimSecret: string) {
    return this.post<PairClaim>('/api/public-access/claim', { id, claimSecret })
  }
}

function failure(status: number, value: unknown, creating = false): ApiError {
  const data =
    value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  // 旧端可能只返回 message。空回执或无错误信息的 JSON 无法证明首发被拒绝。
  if (creating && status === 400 && ![data.code, data.error, data.message].some(
    field => typeof field === 'string' && field.trim()
  )) return new ApiError('服务器返回了无效数据', status, 'INVALID_RESPONSE')
  return new ApiError(
    typeof data.message === 'string'
      ? data.message
      : typeof data.error === 'string'
        ? data.error
        : `请求失败 (${status})`,
    status,
    // 服务端把机器码放在 error 里（如 HISTORY_CHANGED）；没有 code 字段时也要保留，
    // 否则调用方只能按提示文案猜。
    typeof data.code === 'string'
      ? data.code
      : typeof data.error === 'string'
        ? data.error
        : undefined
  )
}

export { bytesToBase64 }
