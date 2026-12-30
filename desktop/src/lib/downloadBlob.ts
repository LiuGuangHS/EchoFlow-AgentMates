import { connectionSignal } from '@/api/connectionLifetime'
import { getPhoneWorkspace, isPhoneWorkspaceMode, type SessionExport } from './phoneWorkspace'

/** Only the native picker can confirm that a file was written. */
export async function downloadBlob(name: string, blob: Blob, session?: SessionExport) {
  const workspace = getPhoneWorkspace()
  if (workspace) {
    const connection = connectionSignal()
    const current = () => !connection.aborted && !session?.signal.aborted && workspace === getPhoneWorkspace()
    try {
      const saved = session
        ? await workspace.saveExport(name, blob, session)
        : await workspace.saveExport(name, blob)
      return saved && current()
    } catch (error) {
      if (current()) throw error
      return false
    }
  }
  if (isPhoneWorkspaceMode()) throw new Error('Android workspace unavailable')

  const link = document.createElement('a')
  const url = URL.createObjectURL(blob)
  try {
    link.href = url
    link.download = name
    document.body.append(link)
    link.click()
  } finally {
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return false
}
