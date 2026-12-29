import type { DesktopUpdateDownloadEvent } from '../../src/lib/desktopHost/types'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { StdioOptions } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, lstatSync, type Stats } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { AppUpdater, DebUpdater, NsisUpdater, RpmUpdater } from 'electron-updater'
import { CancellationError } from 'builder-util-runtime'
import type { DownloadExecutorResult, DownloadExecutorTask } from 'electron-updater/out/AppUpdater'
import type { InstallOptions } from 'electron-updater/out/BaseUpdater'
import type { DownloadedUpdateHelper } from 'electron-updater/out/DownloadedUpdateHelper'
import { clearAppManagedPortableEnv } from './appMode'
import { enableFullUpdateResume } from './fullUpdateDownload'
import { isVerifiedDifferentialDownloadFeed, type UpdateFeedConfig } from './updateFeed'

function matchesWindowsInstaller(name: string | undefined, version: string): boolean {
  return name === `EchoFlow-AgentMates-${version}-win-${process.arch}.exe` ||
    name === `EchoFlow-Code-${version}-win-${process.arch}.exe`
}

async function verifyUpdateFile(file: string | null, info: ElectronUpdateFileInfo | undefined, signal: AbortSignal, label: string) {
  const expected = info?.sha512 ?? info?.sha2
  if (!file || !info || !expected) throw new Error(`Missing ${label} or checksum`)
  const hash = createHash(info.sha512 ? 'sha512' : 'sha256')
  let size = 0
  for await (const chunk of createReadStream(file, { signal })) {
    hash.update(chunk)
    size += chunk.length
  }
  const encoding = info.sha512 && expected.length !== 128 ? 'base64' : 'hex'
  if (hash.digest(encoding) !== expected || (info.size !== undefined && size !== info.size)) {
    throw new Error(`${label} size or checksum mismatch`)
  }
}

export class DesktopNsisUpdater extends NsisUpdater {
  private readonly installEnvironment = new AsyncLocalStorage<NodeJS.ProcessEnv>()
  private installerInfo?: ElectronUpdateFileInfo

  protected override async executeDownload(task: DownloadExecutorTask): Promise<DownloadExecutorResult> {
    const name = basename(decodeURIComponent(task.fileInfo.url.pathname))
    const version = task.downloadUpdateOptions.updateInfoAndProvider.info.version
    if (!matchesWindowsInstaller(name, version)) {
      throw new Error(`Unexpected Windows installer for version ${version} and architecture ${process.arch}`)
    }

    // A warm helper only checks existence. Reopen its disk cache so the
    // dependency rehashes any previous download, including after a feed change.
    this.downloadedUpdateHelper = null
    this.installerInfo = undefined
    const cache: DownloadedUpdateHelper = await this['getOrCreateDownloadHelper']()
    const receiptPath = join(cache.cacheDirForPendingUpdate, 'update-info.json')
    let invalidReceipt = false
    try {
      const receipt = JSON.parse(await readFile(receiptPath, 'utf8'))
      invalidReceipt = !receipt || (receipt.sha512 === task.fileInfo.info.sha512 && receipt.fileName !== name)
    } catch {
      // electron-updater handles missing, unreadable and malformed receipts.
    }
    if (invalidReceipt) await rm(receiptPath, { force: true })
    const result = await super.executeDownload({
      ...task,
      task: async (...args) => {
        await task.task(...args)
        if (task.downloadUpdateOptions.cancellationToken.cancelled) throw new CancellationError()
      },
    })
    this.installerInfo = task.fileInfo.info
    return result
  }

  async verifyInstaller(signal: AbortSignal): Promise<void> {
    await verifyUpdateFile(this.installerPath, this.installerInfo, signal, 'Windows installer')
  }

  protected override doInstall(options: InstallOptions): boolean {
    // The elevation retry runs after the host has restored its own environment.
    return this.installEnvironment.run({ ...process.env }, () => super.doInstall(options))
  }

  protected override async spawnLog(command: string, args?: string[], env?: NodeJS.ProcessEnv, stdio?: StdioOptions): Promise<boolean> {
    try {
      return await super.spawnLog(command, args, env ?? this.installEnvironment.getStore(), stdio)
    } catch (error) {
      // The upstream shell fallback drops the installer arguments and environment.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`Cannot start the update installer: ${(error as Error).message}`, { cause: error })
      }
      throw error
    }
  }
}

export type ElectronUpdateFileInfo = {
  url: string
  sha512?: string
  sha2?: string
  size?: number
}

export type ElectronUpdateInfo = {
  version: string
  body?: string | null
  releaseNotes?: string | Array<{ note?: string | null }> | null
  files?: ElectronUpdateFileInfo[]
  path?: string
  sha512?: string
  sha2?: string
}

export type ElectronUpdateCheckResult = {
  isUpdateAvailable?: boolean
  updateInfo?: ElectronUpdateInfo
} | null

export type ElectronUpdateCheckOptions = {
  proxy?: string
}

export type ElectronUpdaterLike = {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  disableDifferentialDownload?: boolean
  logger?: unknown
  setFeedURL?(options: string | { provider: 'generic', url: string, useMultipleRangeRequest: false }): void
  checkForUpdates(): Promise<ElectronUpdateCheckResult>
  downloadUpdate(): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
  on(event: 'download-progress', handler: (progress: { transferred?: number, total?: number }) => void): ElectronUpdaterLike
  on(event: 'error', handler: (error: unknown) => void): ElectronUpdaterLike
  off(event: 'download-progress', handler: (progress: { transferred?: number, total?: number }) => void): ElectronUpdaterLike
  off(event: 'error', handler: (error: unknown) => void): ElectronUpdaterLike
}

export type ElectronUpdateDownloadOptions = {
  subscriberKey?: string
}

export type ElectronUpdateMetadata = {
  version: string
  body: string | null
  feedUrl?: string | null
  feedAttempts?: ElectronUpdateFeedAttempt[]
  files?: ElectronUpdateFileInfo[]
  path?: string
  sha512?: string
  sha2?: string
}

export type ElectronUpdateFeedAttempt = {
  feedUrl: string | null
  result: 'selected' | 'no-update' | 'missing-metadata' | 'mismatched-metadata' | 'error'
  error?: string
}

export type ElectronUpdaterProxyController = {
  apply(proxy: string | null): Promise<void>
}

export type ElectronUpdaterRuntimeOptions = {
  updateConfigPath?: string
  log?: (message: string) => void
  feedUrl?: string
  feedUrls?: string[]
  metadataFeedUrl?: string
  metadataFallbackUrls?: string[]
  downloadFeedUrls?: string[]
  differentialDownload?: boolean
  differentialDownloadFeedUrls?: string[]
  differentialDownloadContracts?: UpdateFeedConfig['differentialDownloadContracts']
  differentialDownloadContract?: UpdateFeedConfig['differentialDownloadContracts'][string]
}

type ActiveDownloadState = {
  version: string
  proxyKey: string | null
  promise: Promise<void>
  started: boolean
  total: number | null
  transferred: number
  subscribers: Map<unknown, (event: DesktopUpdateDownloadEvent) => void>
}

export type UpdaterSessionProxyConfig = {
  mode?: 'system'
  proxyRules?: string
  proxyBypassRules?: string
}

// electron-updater performs all update traffic (metadata + downloads) on its
// own session partition, so proxy settings must target that session. Passing
// an empty config would mean fixed_servers with no rules (= direct), so the
// system fallback has to be an explicit `mode: 'system'`.
export function updaterSessionProxyConfig(proxy: string | null): UpdaterSessionProxyConfig {
  return proxy
    ? { proxyRules: proxy, proxyBypassRules: '<local>' }
    : { mode: 'system' }
}

export function normalizeUpdateInfo(info: ElectronUpdateInfo | undefined): ElectronUpdateMetadata | null {
  if (typeof info?.version !== 'string' || !info.version.trim()) return null
  const releaseNotes = Array.isArray(info.releaseNotes)
    ? info.releaseNotes.map(note => note?.note).filter(text => typeof text === 'string' && text).join('\n\n')
    : info.releaseNotes
  return {
    version: info.version,
    body: typeof info.body === 'string' ? info.body : typeof releaseNotes === 'string' ? releaseNotes : null,
    ...(info.files ? { files: info.files } : {}),
    ...(info.path ? { path: info.path } : {}),
    ...(info.sha512 ? { sha512: info.sha512 } : {}),
    ...(info.sha2 ? { sha2: info.sha2 } : {}),
  }
}

function isMissingUpdateMetadataError(error: unknown): boolean {
  if (!error) return false
  const maybeError = typeof error === 'object'
    ? error as { code?: unknown, message?: unknown, path?: unknown }
    : {}
  const code = typeof maybeError.code === 'string' ? maybeError.code : ''
  const path = typeof maybeError.path === 'string' ? maybeError.path : ''
  const message = typeof maybeError.message === 'string' && maybeError.message
    ? maybeError.message
    : String(error)
  const referencesChannelMetadata = /latest(?:-[a-z0-9]+)?(?:-[a-z0-9]+)?\.ya?ml/i.test(message)
  if (code === 'ENOENT') {
    return path.endsWith('app-update.yml') || message.includes('app-update.yml')
  }
  if (code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND') {
    return referencesChannelMetadata
  }
  if (code === 'ERR_UPDATER_INVALID_UPDATE_INFO') return false
  return referencesChannelMetadata && /cannot find|not found|\b404\b/i.test(message)
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

export function sanitizeUpdaterDiagnostic(text: string, knownSecrets: Iterable<string> = []): string {
  // Feeds and proxy rules carry credentials or signed query strings. Never
  // let them reach the host diagnostics file.
  let sanitized = text.replace(/[\r\n]+/g, ' ')
  for (const secret of [...knownSecrets].filter(Boolean).sort((a, b) => b.length - a.length)) {
    sanitized = sanitized.replaceAll(secret, '[REDACTED]')
  }
  return sanitized.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`)\]}]+/gi, candidate => {
    let parsed: URL
    try {
      parsed = new URL(candidate)
    } catch {
      return '[REDACTED_URL]'
    }
    const auth = parsed.username || parsed.password ? '[REDACTED]@' : ''
    const query = parsed.search ? '?[REDACTED]' : ''
    const hash = parsed.hash ? '#[REDACTED]' : ''
    return `${parsed.protocol}//${auth}${parsed.host}${parsed.pathname}${query}${hash}`
  }).trim()
}

function diagnosticErrorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function formatFeedAttempt(attempt: ElectronUpdateFeedAttempt): string {
  const feedLabel = attempt.feedUrl ?? 'default feed'
  const error = attempt.error ? ` (${sanitizeUpdaterDiagnostic(attempt.error)})` : ''
  return `${feedLabel}: ${attempt.result}${error}`
}

function withFeedAttemptErrorMessage(error: unknown, attempts: ElectronUpdateFeedAttempt[]): Error {
  const message = getErrorMessage(error)
  if (!attempts.length) return error instanceof Error ? error : new Error(message)
  const diagnostics = attempts.map(formatFeedAttempt).join('; ')
  const nextError = new Error(`${message} (update feeds tried: ${diagnostics})`)
  if (error instanceof Error) {
    nextError.name = error.name
  }
  return nextError
}

function withFeedDiagnostics(
  update: ElectronUpdateMetadata,
  feedUrl: string,
  attempts: ElectronUpdateFeedAttempt[],
): ElectronUpdateMetadata {
  const selectedAttempt: ElectronUpdateFeedAttempt = { feedUrl, result: 'selected' }
  return {
    ...update,
    feedUrl,
    feedAttempts: [...attempts, selectedAttempt],
  }
}

function dedupeFeedUrls(urls: Array<string | undefined | null>): string[] {
  const result: string[] = []
  for (const raw of urls) {
    const feedUrl = raw?.trim()
    if (feedUrl && !result.includes(feedUrl)) result.push(feedUrl)
  }
  return result
}

// Compares the release identity advertised by a metadata feed with the bytes a
// download feed is about to serve. Version, file names, hashes, and sizes must
// all agree so a mixed/partial artifact from two different sources is refused.
function updateMetadataFingerprint(update: ElectronUpdateMetadata, requireInstaller = false): string | null {
  if (update.files !== undefined && !Array.isArray(update.files)) return null
  if (update.path !== undefined && typeof update.path !== 'string') return null
  // The executor uses sha2 only when sha512 is absent.
  const validHash = (sha512?: string, sha2?: string) => sha512 != null
    ? typeof sha512 === 'string' && (/^[a-f\d]{128}$/i.test(sha512) || /^[A-Za-z0-9+/]{85}[AQgw]==$/.test(sha512))
    : typeof sha2 === 'string' && /^[a-f\d]{64}$/i.test(sha2)
  const fileName = (url: unknown) => typeof url === 'string' ? url.split(/[?#]/, 1)[0]?.split('/').at(-1)?.trim() : ''
  if (update.files?.length) {
    for (const file of update.files) {
      if (!fileName(file?.url) || !validHash(file.sha512, file.sha2)) return null
      if (file.size !== undefined && (!Number.isSafeInteger(file.size) || file.size <= 0)) return null
    }
  } else if (!fileName(update.path) || !validHash(update.sha512, update.sha2)) return null
  const files = (update.files ?? []).map(file => ({
    name: fileName(file.url),
    sha512: file.sha512 ?? null,
    sha2: file.sha2 ?? null,
    size: file.size ?? null,
  }))
  if (requireInstaller) {
    const names = files.length ? files.map(file => file.name) : [fileName(update.path)]
    if (!names.some(name => matchesWindowsInstaller(name, update.version))) return null
  }
  return JSON.stringify({
    version: update.version,
    files,
    path: update.path?.split(/[?#]/, 1)[0]?.split('/').at(-1) ?? null,
    sha512: update.sha512 ?? null,
    sha2: update.sha2 ?? null,
  })
}

function cacheIdentity(update: ElectronUpdateMetadata) {
  // The packaged smoke updater only advertises a version and release notes.
  if (!update.files && !update.path && !update.sha512 && !update.sha2) return update.version
  return updateMetadataFingerprint(update)
}

function updateFiles(update: ElectronUpdateMetadata): ElectronUpdateFileInfo[] {
  if (update.files?.length) return update.files
  return update.path ? [{ url: update.path, sha512: update.sha512, sha2: update.sha2 }] : []
}

function updateFileName(file: ElectronUpdateFileInfo) {
  return basename(decodeURIComponent(file.url.split(/[?#]/, 1)[0]!))
}

export class ElectronUpdaterService {
  private readonly updater: ElectronUpdaterLike
  private readonly proxyController?: ElectronUpdaterProxyController
  private readonly updateConfigPath?: string
  private readonly log?: (message: string) => void
  private readonly metadataFeedUrl?: string
  private readonly metadataFallbackUrls: string[]
  private readonly downloadFeedUrls: string[]
  private readonly hasConfiguredFeeds: boolean
  private readonly differentialDownload: boolean
  private readonly differentialFeedConfig: Pick<UpdateFeedConfig, 'differentialDownloadFeedUrls' | 'differentialDownloadContracts'>
  private pendingUpdate: ElectronUpdateMetadata | null = null
  private lastFeedAttempts: ElectronUpdateFeedAttempt[] = []
  private downloaded: { identity: string | null; file?: string; verified?: Stats } | null = null
  private installState: 'idle' | 'staged' | 'handed-off' = 'idle'
  private installVerification?: AbortController
  private busy = false
  private proxyKey: string | null = null
  private readonly knownProxySecrets = new Set<string>
  private activeDownload: ActiveDownloadState | null = null

  constructor(
    updater: ElectronUpdaterLike,
    proxyController?: ElectronUpdaterProxyController,
    runtimeOptions: ElectronUpdaterRuntimeOptions = {},
  ) {
    this.updater = updater
    this.proxyController = proxyController
    this.updateConfigPath = runtimeOptions.updateConfigPath
    this.log = runtimeOptions.log
    this.metadataFeedUrl = runtimeOptions.metadataFeedUrl?.trim() || undefined
    this.metadataFallbackUrls = dedupeFeedUrls(runtimeOptions.metadataFallbackUrls ?? [])
    this.downloadFeedUrls = dedupeFeedUrls(
      runtimeOptions.downloadFeedUrls ?? runtimeOptions.feedUrls ?? (runtimeOptions.feedUrl ? [runtimeOptions.feedUrl] : []),
    )
    this.hasConfiguredFeeds = !!(this.metadataFeedUrl
      || this.metadataFallbackUrls.length
      || this.downloadFeedUrls.length)
    this.updater.autoDownload = false
    // Background downloads must stay pending after "Later", normal quits,
    // and app-mode restarts. On macOS this also keeps the ZIP out of Squirrel
    // until the user explicitly requests quitAndInstall.
    this.updater.autoInstallOnAppQuit = false
    // Differential downloads are only enabled when the caller explicitly asks
    // for them AND the download feed carries a verified range contract.
    const differentialFeedUrls = runtimeOptions.differentialDownloadFeedUrls ?? []
    const differentialDownloadContracts = runtimeOptions.differentialDownloadContracts ?? {}
    this.differentialDownload = runtimeOptions.differentialDownload === true
    this.differentialFeedConfig = { differentialDownloadFeedUrls: differentialFeedUrls, differentialDownloadContracts }
    const verifiedFeed = this.downloadFeedUrls.find(feedUrl =>
      differentialFeedUrls.includes(feedUrl)
      && isVerifiedDifferentialDownloadFeed(feedUrl, {
        differentialDownloadFeedUrls: differentialFeedUrls,
        differentialDownloadContracts,
      }),
    )
    this.updater.disableDifferentialDownload = !(
      runtimeOptions.differentialDownload === true && !!verifiedFeed
    )
    this.updater.logger = null
    this.updater.on('error', error => {
      this.writeLog(`updater_error platform=${process.platform} message=${this.sanitize(diagnosticErrorDetail(error))}`)
    })
    enableFullUpdateResume(updater, () => this.pendingUpdate?.files)
  }

  private sanitize(message: string) {
    return sanitizeUpdaterDiagnostic(message, this.knownProxySecrets)
  }

  private writeLog(message: string) {
    try {
      this.log?.(message)
    } catch {
      // Diagnostics must never disrupt the update flow.
    }
  }

  private async applyProxy(options?: ElectronUpdateCheckOptions) {
    const proxy = options?.proxy?.trim() || null
    if (proxy) this.rememberProxySecrets(proxy)
    const nextProxyKey = proxy ? `manual:${proxy}` : 'system'
    if (!this.proxyController) {
      this.proxyKey = nextProxyKey
      return
    }
    if (this.proxyKey === nextProxyKey) return

    await this.proxyController.apply(proxy)
    this.proxyKey = nextProxyKey
  }

  private rememberProxySecrets(proxy: string) {
    this.knownProxySecrets.add(proxy)
    try {
      const parsed = new URL(proxy)
      if (parsed.host) this.knownProxySecrets.add(parsed.host)
      for (const part of [parsed.username, parsed.password, parsed.search]) {
        if (part) this.knownProxySecrets.add(part)
      }
      const decoded = [parsed.username, parsed.password].map(part => {
        try {
          return decodeURIComponent(part)
        } catch {
          return part
        }
      })
      if (decoded[0] || decoded[1]) {
        for (const part of decoded) if (part) this.knownProxySecrets.add(part)
        this.knownProxySecrets.add(Buffer.from(`${decoded[0]}:${decoded[1]}`).toString('base64'))
      }
    } catch {
      // The raw proxy string is still redacted literally.
    }
  }

  private setFeedUrl(feedUrl?: string) {
    if (!feedUrl) return
    const setFeedURL = this.updater.setFeedURL
    if (!setFeedURL) {
      throw new Error('Configured updater does not support switching update feeds')
    }
    setFeedURL.call(this.updater, this.updater.disableDifferentialDownload === false
      ? { provider: 'generic', url: feedUrl, useMultipleRangeRequest: false }
      : feedUrl)
  }

  private async checkForUpdatesOnCurrentFeed(): Promise<ElectronUpdateMetadata | null> {
    if (this.updateConfigPath && !existsSync(this.updateConfigPath)) return null
    const result = await this.updater.checkForUpdates()
    if (result?.isUpdateAvailable === false) return null
    const update = normalizeUpdateInfo(result?.updateInfo)
    // The Linux channels require AppImage only. electron-updater otherwise
    // offers the release and fails inside downloadUpdate on an absent package.
    if (update && (this.updater instanceof DebUpdater || this.updater instanceof RpmUpdater)) {
      const extension = this.updater instanceof DebUpdater ? '.deb' : '.rpm'
      if (!updateFiles(update).some(file => updateFileName(file).toLowerCase().endsWith(extension))) {
        throw new Error(`No ${extension} update in this feed. Use the system package manager to upgrade.`)
      }
    }
    return update
  }

  getLastFeedAttempts(): ElectronUpdateFeedAttempt[] {
    return [...this.lastFeedAttempts]
  }

  // electron-updater shares its selected provider and release across requests.
  private async exclusive<T>(run: () => Promise<T>): Promise<T> {
    if (this.busy) throw new Error('Electron update operation already in progress')
    this.busy = true
    try {
      return await run()
    } finally {
      this.busy = false
    }
  }

  checkForUpdates(options?: ElectronUpdateCheckOptions): Promise<ElectronUpdateMetadata | null> {
    if (this.activeDownload && this.pendingUpdate && this.activeDownload.proxyKey === this.proxyKey) {
      this.writeLog(`check_reused_active_download version=${this.pendingUpdate.version}`)
      return Promise.resolve(this.pendingUpdate)
    }
    return this.exclusive(() => this.selectUpdate(options))
  }

  private async selectUpdate(options?: ElectronUpdateCheckOptions): Promise<ElectronUpdateMetadata | null> {
    const previous = this.downloaded
    const previousProxyKey = this.proxyKey
    const reuseDownload = (update: ElectronUpdateMetadata | null) => {
      if (!previous?.identity || !update || previousProxyKey !== this.proxyKey) return null
      if (previous.file && !existsSync(previous.file)) return null
      return previous.identity === cacheIdentity(update) ? previous : null
    }
    this.installState = 'idle'
    this.pendingUpdate = null
    this.downloaded = null
    this.lastFeedAttempts = []
    this.writeLog(`check_start proxy=${options?.proxy ? 'manual' : 'system'} platform=${process.platform}`)

    // Without an explicit feed configuration, behave as a single-source
    // updater: no feed switching, no diagnostics fields on the result. This
    // keeps the packaged app-update.yml guard and the clean metadata contract.
    if (!this.hasConfiguredFeeds) {
      try {
        await this.applyProxy(options)
        this.pendingUpdate = await this.checkForUpdatesOnCurrentFeed()
      } catch (error) {
        if (!isMissingUpdateMetadataError(error)) throw error
      }
      this.downloaded = reuseDownload(this.pendingUpdate)
      if (this.pendingUpdate) {
        this.writeLog(`check_available version=${this.pendingUpdate.version} cached=${!!this.downloaded}`)
      } else {
        this.writeLog('check_up_to_date')
      }
      return this.pendingUpdate
    }

    await this.applyProxy(options)

    const primaryFeedUrl = this.metadataFeedUrl ?? this.downloadFeedUrls[0] ?? null
    const feedChain: Array<string | null> = [primaryFeedUrl]
    for (const fallback of this.metadataFallbackUrls) {
      if (!fallback || fallback === primaryFeedUrl || feedChain.includes(fallback)) continue
      feedChain.push(fallback)
    }

    const attempts: ElectronUpdateFeedAttempt[] = []
    let firstError: unknown = null
    for (const feedUrl of feedChain) {
      try {
        if (feedUrl) this.setFeedUrl(feedUrl)
        const update = await this.checkForUpdatesOnCurrentFeed()
        if (!update?.version) {
          attempts.push({ feedUrl, result: 'no-update' })
          continue
        }
        if (this.downloadFeedUrls.length && !updateMetadataFingerprint(update, this.updater instanceof DesktopNsisUpdater)) {
          attempts.push({ feedUrl, result: 'mismatched-metadata' })
          firstError ??= new Error('Invalid update metadata')
          continue
        }
        const metadata = withFeedDiagnostics(update, feedUrl ?? 'default feed', attempts)
        this.lastFeedAttempts = metadata.feedAttempts ?? []
        this.pendingUpdate = metadata
        this.downloaded = reuseDownload(metadata)
        this.writeLog(`check_available version=${metadata.version} cached=${!!this.downloaded} feed=${this.sanitize(feedUrl ?? 'default feed')}`)
        return metadata
      } catch (error) {
        if (error instanceof CancellationError) throw error
        const missing = isMissingUpdateMetadataError(error)
        attempts.push({
          feedUrl,
          result: missing ? 'missing-metadata' : 'error',
          error: getErrorMessage(error),
        })
        if (!missing && firstError === null) firstError = error
      }
    }

    this.lastFeedAttempts = attempts
    if (firstError !== null) {
      this.writeLog(`check_error message=${this.sanitize(getErrorMessage(firstError))}`)
      throw withFeedAttemptErrorMessage(firstError, attempts)
    }
    this.writeLog('check_up_to_date')
    return null
  }

  async downloadUpdate(
    emit: (event: DesktopUpdateDownloadEvent) => void,
    options?: ElectronUpdateDownloadOptions,
  ): Promise<void> {
    if (!this.pendingUpdate) {
      throw new Error('No Electron update is available to download')
    }
    // DesktopNsisUpdater revalidates its staged file on disk and repairs it via
    // differential/full download when corrupt; never skip it on a cached flag.
    if (this.downloaded?.file && !existsSync(this.downloaded.file)) {
      this.downloaded = null
      this.installState = 'idle'
    }
    if (this.downloaded && !(this.updater instanceof DesktopNsisUpdater)) {
      this.writeLog(`download_cached version=${this.pendingUpdate.version}`)
      emit({ event: 'Finished' })
      return
    }

    const subscriberKey = options?.subscriberKey ?? emit
    const version = this.pendingUpdate.version
    const proxyKey = this.proxyKey

    if (this.activeDownload) {
      const active = this.activeDownload
      if (active.version === version && active.proxyKey === proxyKey) {
        this.writeLog(`download_join version=${version} transferred=${active.transferred} total=${active.total ?? 'unknown'}`)
        active.subscribers.set(subscriberKey, emit)
        if (active.started) {
          emit({ event: 'Started', data: { contentLength: active.total } })
          if (active.transferred > 0) {
            emit({ event: 'Progress', data: { chunkLength: active.transferred } })
          }
        }
        try {
          await active.promise
        } finally {
          if (active.subscribers.get(subscriberKey) === emit) active.subscribers.delete(subscriberKey)
        }
        return
      }
      // electron-updater shares one underlying download. Wait for the superseded
      // transfer before starting a fresh one for the new selection.
      this.writeLog(`download_wait_superseded previousVersion=${active.version} nextVersion=${version}`)
      await active.promise.catch(() => undefined)
      if (!this.pendingUpdate || this.pendingUpdate.version !== version || this.proxyKey !== proxyKey) {
        throw new Error('Electron update selection changed during download')
      }
      return this.downloadUpdate(emit, options)
    }

    return this.exclusive(() => this.runDownload(emit, subscriberKey, version, proxyKey))
  }

  private async runDownload(
    emit: (event: DesktopUpdateDownloadEvent) => void,
    subscriberKey: unknown,
    version: string,
    proxyKey: string | null,
  ): Promise<void> {
    const activeState: ActiveDownloadState = {
      version,
      proxyKey,
      promise: Promise.resolve(),
      started: false,
      total: null,
      transferred: 0,
      subscribers: new Map([[subscriberKey, emit]]),
    }
    this.activeDownload = activeState
    // Defer so the state carries its real promise before any listener fires.
    const downloadPromise = Promise.resolve().then(() => this.transferSelectedUpdate(activeState))
    activeState.promise = downloadPromise
    return downloadPromise
  }

  private async transferSelectedUpdate(activeState: ActiveDownloadState): Promise<void> {
    const { version } = activeState
    let lastTransferred = 0
    let started = false
    const selectedUpdate = this.pendingUpdate
    let progressError: Error | undefined
    const broadcast = (event: DesktopUpdateDownloadEvent) => {
      for (const subscriber of activeState.subscribers.values()) {
        if (progressError) return
        try {
          subscriber(event)
        } catch (error) {
          // Throwing into the executor would abort the transfer and retry it.
          progressError = error instanceof Error ? error : new Error(String(error))
        }
      }
    }
    let nextMilestone = 25
    const onProgress = (progress: { transferred?: number, total?: number }) => {
      const transferred = Math.max(0, progress.transferred ?? 0)
      const totalChanged = progress.total != null && progress.total !== activeState.total
      if (!started || transferred < lastTransferred || totalChanged) {
        lastTransferred = 0
        nextMilestone = 25
        started = true
        activeState.transferred = 0
        activeState.total = progress.total ?? null
        activeState.started = true
        broadcast({ event: 'Started', data: { contentLength: activeState.total } })
      }
      const chunkLength = Math.max(0, transferred - lastTransferred)
      lastTransferred = transferred
      activeState.transferred = transferred
      if (chunkLength > 0) {
        broadcast({ event: 'Progress', data: { chunkLength } })
      }
      if (activeState.total && activeState.total > 0) {
        const percent = Math.floor((transferred / activeState.total) * 100)
        if (percent >= nextMilestone && nextMilestone < 100) {
          this.writeLog(`download_progress version=${version} percent=${percent} transferred=${transferred} total=${activeState.total}`)
          while (nextMilestone <= percent) nextMilestone += 25
        }
      }
    }

    const startedAt = Date.now()
    this.writeLog(`download_start version=${version} platform=${process.platform}`)
    this.updater.on('download-progress', onProgress)
    try {
      // A null feed keeps the provider already selected by electron-updater.
      const feeds = this.downloadFeedUrls.length ? this.downloadFeedUrls : [null]
      const expectedFingerprint = this.downloadFeedUrls.length && selectedUpdate
        ? updateMetadataFingerprint(selectedUpdate)
        : null
      const attempts = this.lastFeedAttempts
      let lastError: unknown = null
      for (const feedUrl of feeds) {
        let paths: unknown
        try {
          if (feedUrl) {
            this.updater.disableDifferentialDownload = !(this.differentialDownload
              && isVerifiedDifferentialDownloadFeed(feedUrl, this.differentialFeedConfig))
            this.setFeedUrl(feedUrl)
            const candidate = await this.checkForUpdatesOnCurrentFeed()
            if (!candidate) {
              attempts.push({ feedUrl, result: 'no-update' })
              continue
            }
            if (!expectedFingerprint || updateMetadataFingerprint(candidate) !== expectedFingerprint) {
              attempts.push({ feedUrl, result: 'mismatched-metadata' })
              continue
            }
          }
          started = false
          lastTransferred = 0
          paths = await this.updater.downloadUpdate()
        } catch (error) {
          if (!feedUrl || error instanceof CancellationError) throw error
          lastError = error
          attempts.push({
            feedUrl,
            result: isMissingUpdateMetadataError(error) ? 'missing-metadata' : 'error',
            error: getErrorMessage(error),
          })
          continue
        }
        // Delivery to a closing window can fail after the updater committed
        // the file. Keep the successful download available for a retry.
        this.downloaded = {
          identity: selectedUpdate && cacheIdentity(selectedUpdate),
          file: Array.isArray(paths) && typeof paths[0] === 'string' ? paths[0] : undefined,
        }
        if (progressError) throw progressError
        if (!started) {
          started = true
          activeState.started = true
          broadcast({ event: 'Started', data: { contentLength: null } })
        }
        broadcast({ event: 'Finished' })
        if (progressError) throw progressError
        this.writeLog(`download_complete version=${version} transferred=${activeState.transferred} total=${activeState.total ?? 'unknown'} durationMs=${Date.now() - startedAt}`)
        return
      }
      throw withFeedAttemptErrorMessage(lastError ?? new Error('Update download failed'), attempts)
    } catch (error) {
      this.writeLog(`download_error version=${version} message=${this.sanitize(getErrorMessage(error))}`)
      throw error
    } finally {
      this.updater.off('download-progress', onProgress)
      if (this.activeDownload === activeState) this.activeDownload = null
    }
  }

  cancelInstall() {
    // The renderer retains the downloaded update on an install/relaunch
    // failure. Revoke the install request, but keep the download retryable.
    this.installState = 'idle'
    this.writeLog(`cancel_install version=${this.pendingUpdate?.version ?? 'none'}`)
    this.installVerification?.abort()
  }

  private invalidateDownload(error: unknown): never {
    this.installState = 'idle'
    this.downloaded = null
    // A warm helper checks only existence. Reopen the disk cache on explicit retry.
    if (this.updater instanceof AppUpdater) this.updater['downloadedUpdateHelper'] = null
    throw new Error(`[UPDATE_CACHE_INVALID] ${getErrorMessage(error)}`, { cause: error })
  }

  stageDownloadedUpdate() {
    if (this.installState === 'handed-off') return
    const update = this.pendingUpdate
    const download = this.downloaded
    if (!update) {
      throw new Error('No Electron update is ready to install')
    }
    if (!download) {
      throw new Error('[UPDATE_CACHE_INVALID] Electron update has not finished downloading')
    }
    this.writeLog(`stage_install version=${update.version}`)
    const updater = this.updater
    const file = download.file
    if (updater instanceof DesktopNsisUpdater || file) {
      return this.exclusive(async () => {
        this.installState = 'idle'
        const verification = new AbortController()
        this.installVerification = verification
        try {
          if (file) {
            download.verified = lstatSync(file)
            if (!download.verified.isFile()) throw new Error('Expected a regular update file')
          }
          if (updater instanceof DesktopNsisUpdater) {
            await updater.verifyInstaller(verification.signal)
          } else if (file) {
            const info = updateFiles(update).find(entry => updateFileName(entry) === basename(file))
            await verifyUpdateFile(file, info, verification.signal, 'update file')
          }
          verification.signal.throwIfAborted()
          this.installState = 'staged'
        } catch (error) {
          if (verification.signal.aborted) throw error
          this.invalidateDownload(error)
        } finally {
          this.installVerification = undefined
        }
      })
    }
    this.installState = 'staged'
  }

  hasDownloadedUpdate(): boolean {
    return !!this.pendingUpdate && !!this.downloaded
  }

  hasStagedUpdate(): boolean {
    return this.hasDownloadedUpdate() && this.installState !== 'idle'
  }

  quitAndInstallDownloadedUpdate(env: NodeJS.ProcessEnv = process.env) {
    // A duplicate relaunch must neither register another Squirrel callback
    // nor fall through to an ordinary restart while the first call is pending.
    if (this.installState === 'handed-off') return
    if (!this.hasStagedUpdate()) {
      throw new Error('Electron update installation has not been requested')
    }
    // AppImageUpdater removes the running image before moving the pending file.
    // Check again at the synchronous handoff, after the renderer's install IPC.
    const download = this.downloaded
    if (download?.file) {
      try {
        const current = lstatSync(download.file)
        const verified = download.verified
        if (!verified || !current.isFile() || current.dev !== verified.dev || current.ino !== verified.ino ||
          current.size !== verified.size || current.ctimeMs !== verified.ctimeMs) {
          throw new Error('Update file changed after verification')
        }
      } catch (error) {
        this.invalidateDownload(error)
      }
    }
    this.writeLog(`quit_and_install version=${this.pendingUpdate?.version ?? 'unknown'} platform=${process.platform}`)
    clearAppManagedPortableEnv(env)
    this.installState = 'handed-off'
    this.updater.quitAndInstall(false, true)
  }
}
