/**
 * Skills Market — install/uninstall service.
 *
 * Install: download every file to a temp dir (sha256-verified), then atomically
 * move it into ~/.claude/skills/<slug>/ with a .market-meta.json marker.
 * Uninstall: verify the installed publisher, instance and files before removing the selected copy.
 */

import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import * as fs from 'fs/promises'
import * as path from 'path'
import { clearSkillCaches } from '../../../skills/loadSkillsDir.js'
import { createPrivateStorageTempDirectory } from '../../../utils/cachePaths.js'
import { assertHeld } from '../../../utils/lockfile.js'
import { ApiError } from '../../middleware/errorHandler.js'
import { clawhubOwnerFor, clawhubProvider } from './clawhubProvider.js'
import {
  inspectLocalInstallation,
  publishWithReceipt,
  removeConfirmedInstallation,
  sameDirectory,
  verifyMarketInstallation,
  withInstallationLock,
  type UninstallConfirmation,
} from './installationIdentity.js'
import { skillhubProvider } from './skillhubProvider.js'
import {
  getMarketSkillDetail,
  getMarketSkillsDir,
  MARKET_META_FILENAME,
  marketReviewId,
  withMarketOwner,
  type MarketMeta,
} from './marketService.js'
import { marketCache } from './cache.js'
import { getProviderBase, providerFetchJson, withMarketInstallSignal } from './providerFetch.js'
import {
  MARKET_ERROR_CODES,
  MARKET_LIMITS,
  MARKET_OWNER_PATTERN,
  MarketUpstreamError,
  sanitizeDirName,
  skillId,
  type MarketProvider,
  type MarketSource,
  type NormalizedSkill,
  type NormalizedSkillDetail,
  type ProviderFileEntry,
} from './types.js'

const providers: Record<MarketSource, MarketProvider> = {
  clawhub: clawhubProvider,
  skillhub: skillhubProvider,
}

// All sources and publishers share the same normalized directory.
const inFlight = new Set<string>()
// Only direct legacy service calls can reuse their own installation result.
// HTTP and remote sync always pass the signal argument and need a fresh confirmation.
const legacyConfirmations = new Map<string, { owner?: string; uninstallToken: string; unpinned: boolean }>()

async function mutateInstallation<T>(
  dirName: string, action: () => Promise<T>, operation: 'market' | 'sync', signal?: AbortSignal,
): Promise<T> {
  if (inFlight.has(dirName)) {
    throw new ApiError(409, `Installation already in progress for ${dirName}`, MARKET_ERROR_CODES.installInProgress)
  }
  inFlight.add(dirName)
  try {
    return await withInstallationLock(dirName, action, operation, signal)
  } finally {
    inFlight.delete(dirName)
  }
}

function isSafeRelativeFilePath(filePath: string): boolean {
  if (!filePath || filePath.length > 512) return false
  if (path.isAbsolute(filePath)) return false
  const normalized = path.normalize(filePath)
  if (normalized.toLowerCase() === MARKET_META_FILENAME) return false
  if (normalized.startsWith('..') || normalized.includes(`..${path.sep}`)) return false
  if (filePath.includes('\0')) return false
  return true
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf-8').digest('hex')
}

type SyncBinding = { expectedVersion: string | undefined; isCurrent?: () => boolean }

function checkSelection(signal?: AbortSignal, binding?: SyncBinding) {
  signal?.throwIfAborted()
  if (binding?.isCurrent?.() === false) throw ApiError.conflict('The selected host changed')
}

async function discardStaging(folder: string, original: Stats) {
  try {
    if (sameDirectory(await fs.lstat(folder), original)) {
      await fs.rm(folder, { recursive: true, force: true })
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[Market] Installation staging cleanup incomplete')
    }
  }
}

async function moveIntoPlace(
  tmpDir: string, target: string, confirm: (from: string) => Promise<string>,
  signal?: AbortSignal, binding?: SyncBinding,
): Promise<string> {
  const publish = async (from: string) => {
    const uninstallToken = await confirm(from)
    const { assertNoPendingSkillReplacement } = await import('../remoteHostSkillSync.js')
    const skillsDir = path.dirname(target)
    const dirName = path.basename(target)
    await assertNoPendingSkillReplacement(skillsDir, dirName)
    // Receipt creation and EXDEV copies both give a manual install time to claim the name.
    if (!(await fs.lstat(skillsDir)).isDirectory()) throw ApiError.conflict('Invalid skills directory')
    try {
      await fs.lstat(target)
      throw new ApiError(409, `Skill directory already exists: ${dirName}`, MARKET_ERROR_CODES.alreadyInstalled)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    checkSelection(signal, binding)
    if (skillsDir !== getMarketSkillsDir()) throw ApiError.conflict('The selected skills directory changed')
    assertHeld()
    await fs.rename(from, target)
    return uninstallToken
  }
  try {
    return await publish(tmpDir)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EXDEV') {
      signal?.throwIfAborted()
      const staging = await fs.mkdtemp(path.join(path.dirname(target), '.market-install-'))
      const original = await fs.lstat(staging)
      try {
        const copy = path.join(staging, 'new')
        await fs.cp(tmpDir, copy, {
          recursive: true,
          filter: () => {
            signal?.throwIfAborted()
            return true
          },
        })
        return await publish(copy)
      } finally {
        await discardStaging(staging, original)
      }
    }
    throw error
  }
}

export type InstallResult = {
  installedPath: string
  skill: NormalizedSkill
}

export type InstallReview = { reviewId?: string; acknowledged: boolean }

function reviewRequired(): ApiError {
  return new ApiError(409, 'Review the current skill details and confirm installation again', MARKET_ERROR_CODES.reviewRequired)
}

/**
 * `owner` pins a ClawHub skill to the copy the reader picked (slugs are shared
 * across owners); detail, file list and every file download use that owner.
 */
export async function installMarketSkill(
  source: MarketSource,
  slug: string,
  owner?: string,
  signal?: AbortSignal,
  selection?: InstallReview | SyncBinding,
): Promise<InstallResult> {
  signal?.throwIfAborted()
  const dirName = sanitizeDirName(slug)
  if (!dirName) {
    throw new ApiError(422, `Skill slug cannot be used as a directory name: ${slug}`, MARKET_ERROR_CODES.notInstallable)
  }
  const unpinned = arguments.length === 2
  const legacy = unpinned || (arguments.length === 3 && typeof owner === 'string')
  const binding = selection && 'expectedVersion' in selection ? { ...selection } : undefined
  const review = selection && 'acknowledged' in selection ? { ...selection } : undefined
  return mutateInstallation(dirName, async () => {
    const result = await withMarketInstallSignal(signal, () =>
      performInstall(source, slug, dirName, owner, signal, review, binding))
    const uninstallToken = result.skill.installedInfo?.uninstallToken
    if (legacy && uninstallToken && !legacyConfirmations.has(result.installedPath)) {
      legacyConfirmations.set(result.installedPath, {
        owner: source === 'clawhub' ? result.skill.author.handle : undefined, uninstallToken, unpinned,
      })
    } else {
      legacyConfirmations.delete(result.installedPath)
    }
    return result
  }, binding ? 'sync' : 'market', signal)
}

function releaseChanged() {
  return new ApiError(409, 'Skill release no longer matches the selected version', MARKET_ERROR_CODES.notInstallable)
}

// SkillHub's normal detail loader downloads SKILL.md for the overview. Check
// the metadata alone first so a mismatched release never starts that download.
async function checkSkillHubRelease(slug: string, expectedVersion: string) {
  const url = new URL('/api/v1/skills/' + encodeURIComponent(slug), getProviderBase('skillhub'))
  const data = await providerFetchJson<{
    skill?: { slug?: string; version?: string }
    latestVersion?: { version?: string }
  }>('skillhub', url.toString())
  const versions = [data.latestVersion?.version, data.skill?.version].filter(version => version !== undefined)
  if (data.skill?.slug !== slug || !versions.length || versions.some(version => version !== expectedVersion)) {
    throw releaseChanged()
  }
}

async function performInstall(
  source: MarketSource,
  slug: string,
  dirName: string,
  owner: string | undefined,
  signal?: AbortSignal,
  review?: InstallReview,
  binding?: SyncBinding,
): Promise<InstallResult> {
  checkSelection(signal, binding)
  const pinned = source === 'clawhub' ? owner || clawhubOwnerFor(slug) : undefined
  const expectedVersion = binding?.expectedVersion
  if (expectedVersion !== undefined && !expectedVersion.trim()) throw releaseChanged()
  // Resolve detail (includes file list + limits + install state).
  let detail: NormalizedSkillDetail
  try {
    if (source === 'skillhub' && expectedVersion !== undefined) {
      await checkSkillHubRelease(slug, expectedVersion)
      checkSelection(signal, binding)
    }
    detail = (await getMarketSkillDetail(source, slug, {
      owner: pinned, fresh: true,
      reviewedOwner: review?.acknowledged && review.reviewId ? owner : undefined,
    })).skill
  } catch (error) {
    signal?.throwIfAborted()
    throw toUpstreamApiError(error)
  }
  checkSelection(signal, binding)
  if (detail.id !== skillId(source, slug) || detail.source !== source || detail.slug !== slug ||
      (pinned && pinned !== detail.author.handle)) {
    throw new ApiError(502, 'Market returned a different skill', MARKET_ERROR_CODES.upstreamBadResponse)
  }
  const publisher = source === 'clawhub' ? detail.author.handle : undefined
  if (source === 'clawhub' && (!publisher || !MARKET_OWNER_PATTERN.test(publisher))) {
    throw new ApiError(502, 'Market returned no valid publisher', MARKET_ERROR_CODES.upstreamBadResponse)
  }
  // Only genuinely unversioned legacy sources may select the current release.
  if (expectedVersion !== undefined && expectedVersion !== detail.version) throw releaseChanged()
  detail = await verifyMarketInstallation(detail)
  signal?.throwIfAborted()
  if (detail.installState === 'installed') {
    throw new ApiError(409, `Skill already installed: ${slug}`, MARKET_ERROR_CODES.alreadyInstalled)
  }
  if (detail.installState === 'not-installable') {
    throw new ApiError(
      422,
      `Skill is not installable (${detail.notInstallableReason}): ${slug}`,
      MARKET_ERROR_CODES.notInstallable,
    )
  }

  // A sync selection supplies no review acknowledgement.
  const needsCheck = detail.securityStatus === 'flagged' || (review && detail.securityStatus === 'unknown')
  if (review?.reviewId && review.reviewId !== detail.reviewId) throw reviewRequired()
  if (needsCheck && (!review?.reviewId || review.acknowledged !== true)) throw reviewRequired()

  return withMarketOwner(source, slug, publisher, () =>
    downloadInstallation(detail, dirName, publisher, signal, binding))
}

async function downloadInstallation(
  detail: NormalizedSkillDetail, dirName: string, publisher: string | undefined, signal?: AbortSignal, binding?: SyncBinding,
): Promise<InstallResult> {
  const { source, slug } = detail
  // Re-fetch the file list at install time (detail may be cached).
  let files: ProviderFileEntry[]
  try {
    files = await providers[source].listFiles(slug, detail.version)
  } catch (error) {
    signal?.throwIfAborted()
    throw toUpstreamApiError(error)
  }
  checkSelection(signal, binding)
  if (!files.length || !files.some((f) => f.path === 'SKILL.md')) {
    throw new ApiError(422, `Skill has no installable files: ${slug}`, MARKET_ERROR_CODES.notInstallable)
  }
  if (files.length > MARKET_LIMITS.maxFileCount) {
    throw new ApiError(422, `Skill has too many files: ${slug}`, MARKET_ERROR_CODES.notInstallable)
  }
  const totalSize = files.reduce((sum, f) => sum + (f.size || 0), 0)
  if (files.some((f) => f.size > MARKET_LIMITS.maxFileSize) || totalSize > MARKET_LIMITS.maxTotalSize) {
    throw new ApiError(422, `Skill files exceed the size limit: ${slug}`, MARKET_ERROR_CODES.notInstallable)
  }
  if (marketReviewId(detail, files) !== detail.reviewId) throw reviewRequired()

  const skillsDir = getMarketSkillsDir()
  const target = path.join(skillsDir, dirName)

  const tmpDir = await createPrivateStorageTempDirectory('market-install-')
  const original = await fs.lstat(tmpDir)
  let installedInfo: NonNullable<NormalizedSkill['installedInfo']>
  try {
    let actualTotalSize = 0
    for (const file of files) {
      signal?.throwIfAborted()
      if (!isSafeRelativeFilePath(file.path)) {
        throw new ApiError(422, `Unsafe file path in skill: ${file.path}`, MARKET_ERROR_CODES.notInstallable)
      }
      let fetched
      try {
        fetched = await providers[source].fetchFile(slug, file.path)
      } catch (error) {
        signal?.throwIfAborted()
        throw toUpstreamApiError(error)
      }
      signal?.throwIfAborted()
      if (fetched.size > MARKET_LIMITS.maxFileSize) {
        throw new ApiError(
          422,
          `Skill file exceeds the actual size limit: ${file.path}`,
          MARKET_ERROR_CODES.notInstallable,
        )
      }
      actualTotalSize += fetched.size
      if (actualTotalSize > MARKET_LIMITS.maxTotalSize) {
        throw new ApiError(
          422,
          `Skill files exceed the actual total size limit: ${slug}`,
          MARKET_ERROR_CODES.notInstallable,
        )
      }
      if (file.sha256 && sha256Hex(fetched.content) !== file.sha256.toLowerCase()) {
        throw new ApiError(
          502,
          `Checksum mismatch for ${file.path} — aborting install`,
          MARKET_ERROR_CODES.checksumMismatch,
        )
      }
      const filePath = path.join(tmpDir, file.path)
      await fs.mkdir(path.dirname(filePath), { recursive: true })
      await fs.writeFile(filePath, fetched.content, { encoding: 'utf-8', flag: 'wx', signal })
    }

    // A checksum binds the downloaded bytes. A remote selection also depends
    // on the current release, publisher and review verdict at the destination.
    if (binding || source === 'skillhub' || files.some(file => !file.sha256)) {
      checkSelection(signal, binding)
      const current = await providers[source].detail(slug, { requireOwner: !!binding && !!publisher }).catch(error => {
        signal?.throwIfAborted()
        throw toUpstreamApiError(error)
      })
      checkSelection(signal, binding)
      if (current.id !== detail.id || current.version !== detail.version ||
          (publisher && current.author.handle && current.author.handle !== publisher)) {
        throw new ApiError(409, 'Skill changed during the download', MARKET_ERROR_CODES.notInstallable)
      }
      if (binding && (current.securityStatus === 'flagged' || marketReviewId(current) !== detail.reviewId)) {
        throw reviewRequired()
      }
    }

    const meta: MarketMeta = {
      id: skillId(source, slug),
      source,
      slug,
      ...(publisher ? { owner: publisher } : {}),
      version: detail.version,
      installedAt: new Date().toISOString(),
      fileCount: files.length,
    }
    const marker = JSON.stringify(meta, null, 2) + '\n'
    await fs.writeFile(path.join(tmpDir, MARKET_META_FILENAME), marker, { encoding: 'utf-8', flag: 'wx', signal })
    signal?.throwIfAborted()

    try {
      await fs.mkdir(skillsDir, { recursive: true })
      if (!(await fs.lstat(skillsDir)).isDirectory()) throw new Error('Invalid skills directory')
    } catch (error) {
      throw new ApiError(500, `Cannot create skills directory: ${String(error)}`, MARKET_ERROR_CODES.diskError)
    }

    try {
      const uninstallToken = await publishWithReceipt(tmpDir, meta, marker, signal, confirm =>
        moveIntoPlace(tmpDir, target, confirm, signal, binding))
      installedInfo = { dirName, version: meta.version, installedAt: meta.installedAt, owner: meta.owner, uninstallToken }
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof ApiError) throw error
      throw new ApiError(500, `Failed to write skill to disk: ${String(error)}`, MARKET_ERROR_CODES.diskError)
    }
  } finally {
    await discardStaging(tmpDir, original)
  }

  clearSkillCaches()
  return {
    installedPath: target,
    skill: { ...detail, installState: 'installed', notInstallableReason: undefined, installedInfo },
  }
}

function toUpstreamApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error
  if (error instanceof MarketUpstreamError) {
    return new ApiError(502, error.message, error.code)
  }
  return new ApiError(502, `Upstream download failed: ${String(error)}`, MARKET_ERROR_CODES.upstreamError)
}

export type UninstallResult = { skill: NormalizedSkill | null; removedPath: string }

export async function uninstallMarketSkill(
  source: MarketSource,
  slug: string,
  expected?: UninstallConfirmation | string,
  refresh = true,
  signal?: AbortSignal,
): Promise<UninstallResult> {
  signal?.throwIfAborted()
  const dirName = sanitizeDirName(slug)
  if (!dirName) throw ApiError.badRequest(`Invalid skill slug: ${slug}`)
  const target = path.join(getMarketSkillsDir(), dirName)
  const original = legacyConfirmations.get(target)
  let confirmation: UninstallConfirmation | undefined
  if (arguments.length === 2) {
    if (original?.unpinned) confirmation = original
  } else if (typeof expected === 'string') {
    if (expected === original?.owner) confirmation = original
  } else {
    confirmation = { ...expected }
  }
  const { removedPath, owner } = await mutateInstallation(dirName, async () => {
    const removed = await removeConfirmedInstallation(dirName, skillId(source, slug), confirmation ?? {}, signal)
    legacyConfirmations.delete(target)
    return removed
  }, 'market', signal)
  if (!refresh || confirmation?.local || signal?.aborted) return { removedPath, skill: null }

  // A slow refresh must not overwrite the cached detail of a newer installation.
  const refreshed = await withMarketInstallSignal(signal, () =>
    getMarketSkillDetail(source, slug, { owner, cacheResult: false })).catch(() => null)
  const skill = refreshed?.skill
  if (!skill || signal?.aborted || skill.id !== skillId(source, slug) || skill.source !== source ||
      skill.slug !== slug || (owner && skill.author.handle !== owner) ||
      skill.installState === 'installed' || skill.notInstallableReason === 'name-conflict') {
    return { removedPath, skill: null }
  }
  return { removedPath, skill }
}

export async function uninstallLocalMarketSkill(dirName: string, instanceId: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  if (sanitizeDirName(dirName) !== dirName || !/^[a-f0-9]{64}$/.test(instanceId)) {
    throw ApiError.badRequest('Invalid local installation confirmation')
  }
  return mutateInstallation(dirName, async () => {
    signal?.throwIfAborted()
    const current = await inspectLocalInstallation(dirName, signal)
    signal?.throwIfAborted()
    if (!current || current.localUninstall.instanceId !== instanceId) {
      throw ApiError.conflict('Local skill installation changed. Reopen its details before uninstalling.')
    }
    const result = await removeConfirmedInstallation(dirName, current.marketMeta.id, {
      local: true, uninstallToken: current.marketUninstallToken,
    }, signal)
    legacyConfirmations.delete(result.removedPath)
    return result.removedPath
  }, 'market', signal)
}

export function resetInstallLocksForTests(): void {
  inFlight.clear()
  legacyConfirmations.clear()
}

export { marketCache }
