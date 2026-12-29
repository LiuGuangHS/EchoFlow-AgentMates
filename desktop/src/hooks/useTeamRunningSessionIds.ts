import { useSyncExternalStore } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { isSessionTeamRunning } from '../lib/teamRunning'
import { useTeamPlanStore } from '../stores/teamPlanStore'
import { useTeamStore } from '../stores/teamStore'

function subscribe(onChange: () => void) {
  const plans = useTeamPlanStore.subscribe(onChange)
  const teams = useTeamStore.subscribe(onChange)
  return () => {
    plans()
    teams()
  }
}

// A new incarnation can keep the same active plan ids. Compare the final
// list after reading both stores, so unchanged polls still skip rendering.
export function useTeamRunningSessionIds(sessionIds: readonly string[]): string[] {
  const select = useShallow((ids: readonly string[]) => {
    const { bySession } = useTeamPlanStore.getState()
    const { workbenchesBySession } = useTeamStore.getState()
    return ids.filter(id => isSessionTeamRunning(id, bySession[id], workbenchesBySession[id]))
  })
  return useSyncExternalStore(subscribe, () => select(sessionIds))
}
