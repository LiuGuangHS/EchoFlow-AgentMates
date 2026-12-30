import { useEffect } from 'react'
import { cx } from '@/lib/cx'
import { EXTENSION_PAGE_COLUMN } from '@/components/market/pageLayout'
import { SkillList } from '@/components/skills/SkillList'
import { SkillDetail } from '@/components/skills/SkillDetail'
import { useSkillStore } from '@/stores/skillStore'
import { useExtensionWorkspace } from '@/components/skills/useExtensionWorkspace'

/** Reuses Settings' installed skill browser and its existing uninstall flow. */
export function InstalledSkills() {
  const selectedSkill = useSkillStore((state) => state.selectedSkill)
  const selectedSkillContext = useSkillStore((state) => state.selectedSkillContext)
  const isDetailLoading = useSkillStore((state) => state.isDetailLoading)
  const clearSelection = useSkillStore((state) => state.clearSelection)
  const { cwd, readOnly, available } = useExtensionWorkspace()

  // The market and Settings share selection. A plugin can hand its loaded
  // skill to Settings during this pane's unmount.
  useEffect(() => {
    clearSelection()
    return () => {
      const state = useSkillStore.getState()
      if (readOnly && state.selectedSkillReturnTab === 'plugins' && state.selectedSkillContext === cwd) return
      clearSelection()
    }
  }, [clearSelection, cwd, readOnly])

  if (!available) return null
  const showingDetail = selectedSkillContext === (cwd ?? '') && (selectedSkill || (!readOnly && isDetailLoading))
  // The detail page scrolls and pads itself; the list borrows the extensions
  // page column so its search box starts on the page head's edge.
  return showingDetail
    ? <SkillDetail embedded />
    : <div className="min-h-0 flex-1 overflow-y-auto"><div className={cx(EXTENSION_PAGE_COLUMN, 'pb-10 pt-5')}><SkillList compact /></div></div>
}
