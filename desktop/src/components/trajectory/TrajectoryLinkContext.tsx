import { createContext, useContext } from 'react'
import { ListTree } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { IconButton } from '@/components/ui/IconButton'
import { trajectoryConnectionId } from '../../lib/trajectory/sharedRead'
import { useTrajectoryViewStore } from '../../stores/trajectoryViewStore'

/**
 * Provided by the main session's message list. Tool cards render a "view in
 * trajectory" action only inside it — side chats, subagent transcripts and
 * mobile layouts have no trajectory tab to jump to.
 */
export const TrajectoryLinkContext = createContext<{ sessionId: string } | null>(null)

// A cold chat can open the ledger before any opaque server row ids are known.
// This lookup token travels only in the one-shot navigation request.
const TOOL_LINK = 'tool?'

export function readTrajectoryToolLink(rowId: string) {
  if (!rowId.startsWith(TOOL_LINK)) return null
  const params = new URLSearchParams(rowId.slice(TOOL_LINK.length))
  return {
    connection: params.get('connection'),
    toolUseId: params.get('toolUseId'),
    issuerUuid: params.get('issuerUuid'),
  }
}

export function ViewInTrajectoryButton({ toolUseId, issuerUuid, className }: {
  toolUseId: string
  issuerUuid?: string
  className?: string
}) {
  const t = useTranslation()
  const link = useContext(TrajectoryLinkContext)
  const reveal = useTrajectoryViewStore((state) => state.revealInTrajectory)
  // Namespaced ids belong to a subagent's own transcript, not this session's.
  if (!link || toolUseId.includes('/')) return null
  return (
    <IconButton
      icon={<ListTree size={14} strokeWidth={1.75} />}
      label={t('trajectory.viewInTrajectory')}
      size="xs"
      tone="muted"
      className={className}
      data-testid="view-in-trajectory"
      onClick={(event) => {
        event.stopPropagation()
        const target = issuerUuid
          ? TOOL_LINK + new URLSearchParams({ connection: String(trajectoryConnectionId()), toolUseId, issuerUuid })
          : `t:${toolUseId}`
        reveal(link.sessionId, target)
      }}
    />
  )
}
