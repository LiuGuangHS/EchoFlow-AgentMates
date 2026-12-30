import { create } from 'zustand'
import { persistTabBehavior, readTabBehavior, TAB_BEHAVIOR_STORAGE_KEY, type TabBehavior } from '@/lib/tabBehavior'

type TabBehaviorState = {
  behavior: TabBehavior
  saveFailed: boolean
  setBehavior: (patch: Partial<TabBehavior>) => void
}

function getPreferenceLocks(): LockManager | undefined {
  try { return globalThis.navigator?.locks } catch { return undefined }
}

export const useTabBehaviorStore = create<TabBehaviorState>((set) => ({
  behavior: readTabBehavior(),
  saveFailed: false,
  setBehavior: (patch) => {
    const save = () => {
      const behavior = persistTabBehavior(patch)
      set(behavior ? { behavior, saveFailed: false } : { saveFailed: true })
    }
    const locks = getPreferenceLocks()
    if (!locks?.request) return save()

    // A failed request must never replay the edit outside the lock.
    const failed = () => set({ saveFailed: true })
    try {
      // Hold the exclusive lock across the entire read, merge and write.
      void locks.request(TAB_BEHAVIOR_STORAGE_KEY, save).catch(failed)
    } catch {
      failed()
    }
  },
}))
