import { useEffect, useState } from 'react'
import { useTranslation } from '@/i18n'
import { getDesktopHost, type BrowserWindowTarget } from '@/lib/desktopHost'
import { initializeDesktopServerUrl } from '@/lib/desktopRuntime'
import { BrowserViewer } from './BrowserActivityCard'

export function BrowserWindow() {
  const t = useTranslation()
  const [target, setTarget] = useState<BrowserWindowTarget>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    async function start() {
      const viewer = getDesktopHost().browserWindow
      if (!viewer) throw new Error('Viewer unavailable')
      const page = await viewer.target()
      if (!active) return
      await initializeDesktopServerUrl()
      if (active) setTarget(page)
    }
    void start().catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [])
  const title = t('workspace.browser.use.watch')
  useEffect(() => { document.title = title }, [title])
  return (
    <main aria-label={title} className="h-screen min-w-0 overflow-y-auto bg-[var(--color-surface)] p-4 text-[var(--color-text-primary)]">
      {failed ? <span role="alert">{t('workspace.browser.use.windowFailed')}</span>
        : target ? <BrowserViewer activity={target} live />
          : <span role="status">{t('workspace.browser.use.connecting')}</span>}
    </main>
  )
}
