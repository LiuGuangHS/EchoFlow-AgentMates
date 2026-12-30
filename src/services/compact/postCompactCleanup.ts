import { feature } from 'bun:bundle'
import { getContextCollapse } from './optional.js'
import { isMainConversation, type QuerySource } from '../../constants/querySource.js'
import { clearSystemPromptSections } from '../../constants/systemPromptSections.js'
import { getUserContext } from '../../context.js'
import { clearSpeculativeChecks } from '../../tools/BashTool/bashPermissions.js'
import type { AgentId } from '../../types/ids.js'
import { getAgentContext } from '../../utils/agentContext.js'
import { clearClassifierApprovals } from '../../utils/classifierApprovals.js'
import { resetGetMemoryFilesCache } from '../../utils/claudemd.js'
import { runOptionalAttributionHook } from '../../utils/optionalAttributionHooks.js'
import { clearSessionMessagesCache } from '../../utils/sessionStorage.js'
import { clearBetaTracingState } from '../../utils/telemetry/betaSessionTracing.js'
import { setLastSummarizedMessageId } from '../SessionMemory/sessionMemoryUtils.js'
import { resetMicrocompactState } from './microCompact.js'

/**
 * Run cleanup of caches and tracking state after compaction.
 * Call this after both auto-compact and manual /compact to free memory
 * held by tracking structures that are invalidated by compaction.
 *
 * Note: We intentionally do NOT clear invoked skill content here.
 * Skill content must survive across multiple compactions so that
 * createSkillAttachmentIfNeeded() can include the full skill text
 * in subsequent compaction attachments.
 *
 * Pass the compacting query's source and agent ID so we can skip
 * resets that would clobber main-thread module-level state. Subagents
 * (agent:*) run in the same process and share module-level state
 * (context-collapse store, getMemoryFiles one-shot hook flag,
 * getUserContext cache); resetting those when a SUBAGENT compacts
 * would corrupt the MAIN thread's state. All compaction callers should
 * pass both when available. Explicit /compact and /clear omit both.
 */
export function runPostCompactCleanup(
  querySource?: QuerySource,
  agentId?: AgentId,
): void {
  // SDK agents can inherit the main source without an async context.
  // Ctrl+B tasks carry their identity in the async context instead.
  const isMainThreadCompact =
    agentId === undefined &&
    (querySource === undefined ||
      (isMainConversation(querySource) && !getAgentContext()))

  if (isMainThreadCompact) {
    // Only replacing the foreground history invalidates its summary boundary.
    setLastSummarizedMessageId(undefined)
    resetMicrocompactState()
    getContextCollapse()?.resetContextCollapse()
    // getUserContext is a memoized outer layer wrapping getClaudeMds() →
    // getMemoryFiles(). If only the inner getMemoryFiles cache is cleared,
    // the next turn hits the getUserContext cache and never reaches
    // getMemoryFiles(), so the armed InstructionsLoaded hook never fires.
    // Manual /compact already clears this explicitly at its call sites;
    // auto-compact and reactive-compact did not — this centralizes the
    // clear so all compaction paths behave consistently.
    getUserContext.cache.clear?.()
    resetGetMemoryFilesCache('compact')
    clearSystemPromptSections()
  }
  clearClassifierApprovals()
  clearSpeculativeChecks()
  // Intentionally NOT calling resetSentSkillNames(): re-injecting the full
  // skill_listing (~4K tokens) post-compact is pure cache_creation. The
  // model still has SkillTool in schema, invoked_skills preserves used
  // skills, and dynamic additions are handled by skillChangeDetector /
  // cacheUtils resets. See compactConversation() for full rationale.
  clearBetaTracingState()
  if (feature('COMMIT_ATTRIBUTION')) {
    runOptionalAttributionHook('sweepFileContentCache')
  }
  clearSessionMessagesCache()
}
