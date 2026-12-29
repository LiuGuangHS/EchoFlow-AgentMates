import { SETTINGS_TAB_ID, useTabStore } from '../stores/tabStore'
import { t } from '../i18n'
import { useUIStore } from '../stores/uiStore'
import { canOpenPhoneSettingsTab, getPhoneWorkspace } from './phoneWorkspace'

/** The context inspector, memory events and tool summaries all point to the same file. */
export function memorySettingsLink() {
  const workspace = getPhoneWorkspace()
  if (workspace && !canOpenPhoneSettingsTab('memory', workspace)) return
  return (path?: string) => {
    const ui = useUIStore.getState()
    ui.setPendingMemoryPath(path ?? null)
    ui.setPendingSettingsTab('memory')
    useTabStore.getState().openTab(SETTINGS_TAB_ID, t('sidebar.settings'), 'settings')
  }
}
