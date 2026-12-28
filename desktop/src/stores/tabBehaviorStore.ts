import { create } from 'zustand'
import { persistTabBehavior, readTabBehavior, type TabBehavior } from '@/lib/tabBehavior'

type TabBehaviorState = {
  behavior: TabBehavior
  saveFailed: boolean
  setBehavior: (patch: Partial<TabBehavior>) => void
}

export const useTabBehaviorStore = create<TabBehaviorState>((set) => ({
  behavior: readTabBehavior(),
  saveFailed: false,
  setBehavior: (patch) => {
    const behavior = persistTabBehavior(patch)
    set(behavior ? { behavior, saveFailed: false } : { saveFailed: true })
  },
}))
