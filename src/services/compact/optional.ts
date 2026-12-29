import { feature } from 'bun:bundle'
import type { QuerySource } from '../../constants/querySource.js'
import type { ToolUseContext } from '../../Tool.js'
import type { ContextCollapseCommitEntry, ContextCollapseSnapshotEntry } from '../../types/logs.js'
import type { Message, NormalizedMessage, StreamEvent, SystemMessage } from '../../types/message.js'
import type { CacheSafeParams } from '../../utils/forkedAgent.js'
import type { isPromptTooLongMessage } from '../api/errors.js'
import type { CompactionResult } from './compact.js'

// The resolver can supply a callable Proxy even for an enabled build flag.
// Keep require() lazy (collapse imports autoCompact). A real source replacing
// a generated module must satisfy the consumer contract at compile time.
function implementation<T extends object>(source: T | { __stubMissing: true }): T | null {
  return '__stubMissing' in source ? null : source
}

export type ContextCollapse = {
  initContextCollapse(): void
  resetContextCollapse(): void
  isContextCollapseEnabled(): boolean
  getStats(): {
    collapsedSpans: number
    stagedSpans: number
    collapsedMessages: number
    health: {
      totalSpawns: number
      totalErrors: number
      totalEmptySpawns: number
      emptySpawnWarningEmitted: boolean
      lastError?: string
    }
  }
  subscribe(listener: () => void): () => void
  applyCollapsesIfNeeded(messages: Message[], context: ToolUseContext, source: QuerySource): Promise<{ messages: Message[] }>
  isWithheldPromptTooLong(message: Message | StreamEvent, matches: typeof isPromptTooLongMessage, source: QuerySource): boolean
  recoverFromOverflow(messages: Message[], source: QuerySource): { committed: number, messages: Message[] }
}

export function getContextCollapse() {
  if (!feature('CONTEXT_COLLAPSE')) return null
  const source: typeof import('../contextCollapse/index.js') = require('../contextCollapse/index.js')
  return implementation<ContextCollapse>(source)
}

export function projectCollapsedView(messages: Message[]): Message[] {
  if (!feature('CONTEXT_COLLAPSE')) return messages
  const source: typeof import('../contextCollapse/operations.js') = require('../contextCollapse/operations.js')
  const operations = implementation<{ projectView(messages: Message[]): Message[] }>(source)
  return operations ? operations.projectView(messages) : messages
}

export function restoreContextCollapse(log: {
  contextCollapseCommits?: ContextCollapseCommitEntry[]
  contextCollapseSnapshot?: ContextCollapseSnapshotEntry
}) {
  if (!feature('CONTEXT_COLLAPSE')) return
  const source: typeof import('../contextCollapse/persist.js') = require('../contextCollapse/persist.js')
  const persist = implementation<{
    restoreFromEntries(commits: ContextCollapseCommitEntry[], snapshot?: ContextCollapseSnapshotEntry): void
  }>(source)
  // Restoring an empty log must also clear state from the previous session.
  persist?.restoreFromEntries(log.contextCollapseCommits ?? [], log.contextCollapseSnapshot)
}

export type ReactiveCompact = {
  isReactiveOnlyMode(): boolean
  isReactiveCompactEnabled(): boolean
  isWithheldPromptTooLong(message: Message | StreamEvent): boolean
  isWithheldMediaSizeError(message: Message | StreamEvent | undefined): boolean
  tryReactiveCompact(input: {
    hasAttempted: boolean
    querySource: QuerySource
    aborted: boolean
    messages: Message[]
    cacheSafeParams: CacheSafeParams
  }): Promise<CompactionResult | null>
  reactiveCompactOnPromptTooLong(
    messages: Message[],
    cacheSafeParams: CacheSafeParams,
    options: { trigger: 'manual', customInstructions?: string },
  ): Promise<
    | { ok: true, result: CompactionResult }
    | { ok: false, reason: 'too_few_groups' | 'aborted' | 'exhausted' | 'error' | 'media_unstrippable' }
  >
}

export function getReactiveCompact() {
  if (!feature('REACTIVE_COMPACT')) return null
  const source: typeof import('./reactiveCompact.js') = require('./reactiveCompact.js')
  return implementation<ReactiveCompact>(source)
}

export function getHistorySnip() {
  if (!feature('HISTORY_SNIP')) return null
  const source: typeof import('./snipCompact.js') = require('./snipCompact.js')
  return implementation<{
    isSnipRuntimeEnabled(): boolean
    isSnipMarkerMessage(message: SystemMessage): boolean
    shouldNudgeForSnips(messages: Message[]): boolean
    SNIP_NUDGE_TEXT: string
    snipCompactIfNeeded(messages: Message[], options?: { force: boolean }): {
      executed: boolean
      messages: Message[]
      tokensFreed: number
      boundaryMessage?: SystemMessage
    }
  }>(source)
}

export function getSnipProjection() {
  if (!feature('HISTORY_SNIP')) return null
  const source: typeof import('./snipProjection.js') = require('./snipProjection.js')
  return implementation<{
    isSnipBoundaryMessage(message: Message): boolean
    projectSnippedView(messages: (Message | NormalizedMessage)[]): (Message | NormalizedMessage)[]
  }>(source)
}
