import { feature } from 'bun:bundle'
import type { ToolUseContext } from '../../Tool.js'
import type { Message } from '../../types/message.js'
import { getAgentProfile } from '../../utils/agentProfile.js'
import type { Attachment } from '../../utils/attachments.js'
import { logError } from '../../utils/log.js'

// Generated modules can expose callable proxies. Check the marker before
// reading their exports, even when the build flag is enabled.
type Missing = { __stubMissing: true }

type Discovery = Extract<Attachment, { type: 'skill_discovery' }>
type SkillSearch<Pending> = {
  getTurnZeroSkillDiscovery(input: string, messages: Message[], context: ToolUseContext): Promise<Discovery[]>
  startSkillDiscoveryPrefetch(input: null, messages: Message[], context: ToolUseContext): Pending | null | undefined
  collectSkillDiscoveryPrefetch(pending: Pending): Promise<Discovery[]>
}

function resolveSearch<Pending>(
  check: { isSkillSearchEnabled(): boolean } | Missing,
  search: SkillSearch<Pending> | Missing,
) {
  if ('__stubMissing' in check || '__stubMissing' in search) return null
  if (
    typeof check.isSkillSearchEnabled !== 'function' ||
    typeof search.getTurnZeroSkillDiscovery !== 'function' ||
    typeof search.startSkillDiscoveryPrefetch !== 'function' ||
    typeof search.collectSkillDiscoveryPrefetch !== 'function'
  ) return null
  return check.isSkillSearchEnabled() === true ? search : null
}

// Keep a failed probe distinct from an explicitly disabled feature. Remote
// resolution must still reserve recognized names when the check throws.
function tryDiscovery<T>(operation: () => T): T | undefined {
  try {
    return operation()
  } catch (error) {
    logError(error)
    return undefined
  }
}

function readSkillSearch() {
  if (!feature('EXPERIMENTAL_SKILL_SEARCH') || getAgentProfile() === 'lean') return null
  return tryDiscovery(() => {
    const check: typeof import('./featureCheck.js') = require('./featureCheck.js')
    const search: typeof import('./prefetch.js') = require('./prefetch.js')
    return resolveSearch(check, search)
  })
}

export function getSkillSearch() {
  return readSkillSearch() ?? null
}

function clearIndex(source: { clearSkillIndexCache(): void } | Missing) {
  if (!('__stubMissing' in source) && typeof source.clearSkillIndexCache === 'function') {
    source.clearSkillIndexCache()
  }
}

export function clearSkillIndexCache() {
  if (!feature('EXPERIMENTAL_SKILL_SEARCH')) return
  tryDiscovery(() => {
    const index: typeof import('./localSearch.js') = require('./localSearch.js')
    clearIndex(index)
  })
}

function discoveryName(prompt: { DISCOVER_SKILLS_TOOL_NAME: string } | Missing) {
  if ('__stubMissing' in prompt || typeof prompt.DISCOVER_SKILLS_TOOL_NAME !== 'string') return null
  return prompt.DISCOVER_SKILLS_TOOL_NAME
}

export function getDiscoverSkillsToolName() {
  if (!feature('EXPERIMENTAL_SKILL_SEARCH') || !getSkillSearch()) return null
  return tryDiscovery(() => {
    const prompt: typeof import('../../tools/DiscoverSkillsTool/prompt.js') =
      require('../../tools/DiscoverSkillsTool/prompt.js')
    return discoveryName(prompt)
  }) ?? null
}

type LoadMetrics = {
  cacheHit: boolean
  latencyMs: number
  fileCount: number
  totalBytes: number
  fetchMethod: string
}

function resolveRemoteSkill(
  name: string,
  canLookup: boolean,
  state: Missing | {
    stripCanonicalPrefix(name: string): string | null
    getDiscoveredRemoteSkill(slug: string): { url: string } | undefined
  },
  loader: Missing | {
    loadRemoteSkill(slug: string, url: string): Promise<LoadMetrics & { skillPath: string, content: string }>
  },
  telemetry: Missing | {
    logRemoteSkillLoaded(event: { slug: string, urlScheme: 'gs' | 'http' | 'https' | 's3' } &
      (LoadMetrics | { cacheHit: false, latencyMs: number, error: string })): void
  },
) {
  if ('__stubMissing' in state || '__stubMissing' in loader || '__stubMissing' in telemetry) return null
  if (
    typeof state.stripCanonicalPrefix !== 'function' ||
    typeof state.getDiscoveredRemoteSkill !== 'function' ||
    typeof loader.loadRemoteSkill !== 'function' ||
    typeof telemetry.logRemoteSkillLoaded !== 'function'
  ) return null
  const slug = state.stripCanonicalPrefix(name)
  if (typeof slug !== 'string' || !slug.trim()) return null

  // A recognized remote name with an incomplete discovery must still take
  // the undiscovered-skill path, even when a local command has the same name.
  const discovered = canLookup ? state.getDiscoveredRemoteSkill(slug) : undefined
  const meta = typeof discovered?.url === 'string' && discovered.url.trim() ? discovered : undefined
  return { slug, meta, loader, telemetry }
}

export function getRemoteSkill(name: string) {
  if (!feature('EXPERIMENTAL_SKILL_SEARCH') || process.env.USER_TYPE !== 'ant') return null
  const search = readSkillSearch()
  if (search === null) return null
  const state: typeof import('./remoteSkillState.js') = require('./remoteSkillState.js')
  const loader: typeof import('./remoteSkillLoader.js') = require('./remoteSkillLoader.js')
  const telemetry: typeof import('./telemetry.js') = require('./telemetry.js')
  return resolveRemoteSkill(name, search !== undefined, state, loader, telemetry)
}
