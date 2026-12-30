import React from 'react'
import { getPhoneWorkspace, initializePhoneWorkspace } from './lib/phoneWorkspace'
import ReactDOM from 'react-dom/client'
import '@xterm/xterm/css/xterm.css'
import './theme/globals.css'
import { initializeAppZoom } from './lib/appZoom'
import { initializeTouchH5 } from './lib/touchH5'
import { runDesktopPersistenceMigrations } from './lib/persistenceMigrations'
import { getDesktopHost } from './lib/desktopHost'
import { initializeLocale } from './i18n/locale'
import { initializeChatAppearance } from './stores/chatAppearanceStore'
import { initializeOpenTargetPreferences } from './stores/openTargetStore'

declare global {
  interface Window {
    __AGENTMATES_BOOTSTRAPPED__?: boolean
    __AGENTMATES_SHOW_STARTUP_ERROR__?: (reason: unknown) => void
  }
}

type DesktopBootstrapModules = [
  { App: React.ComponentType },
  { ErrorBoundary: React.ComponentType<{ children: React.ReactNode }> },
  { installClientDiagnosticsCapture: () => void },
  { initializeTheme: () => void },
]

export function isPetWindowLocation(search = window.location.search): boolean {
  return new URLSearchParams(search).get('petWindow') === '1'
}

/**
 * Whether this renderer is the one that owns workspace state.
 *
 * Every window — main and pet — loads this same entry. They share one
 * `localStorage` origin, and the workspace document is written whole rather
 * than merged per session, so a second writer would overwrite the main
 * window's state with whatever it hydrated at open time.
 */
export function isPrimaryWorkspaceWindow(search = window.location.search): boolean {
  return !isPetWindowLocation(search) && !isThemeWindowLocation(search) && !isBrowserWindowLocation(search)
}

function isBrowserWindowLocation(search = window.location.search) {
  return getDesktopHost().isDesktop && new URLSearchParams(search).get('browserWindow') === '1'
}

function isThemeWindowLocation(search = window.location.search) {
  return getDesktopHost().isDesktop && new URLSearchParams(search).get('themeWindow') === '1'
}

function loadDesktopBootstrapModules() {
  const appModule = isPetWindowLocation()
    ? import('./features/pets/PetApp').then(({ PetApp }) => ({ App: PetApp }))
    : isThemeWindowLocation()
      ? import('./features/theme/ThemeWindow').then(({ ThemeWindow }) => ({ App: ThemeWindow }))
      : isBrowserWindowLocation()
        ? import('./components/workspace/BrowserWindow').then(({ BrowserWindow }) => ({ App: BrowserWindow }))
        : import('./App')
  return Promise.all([
    appModule,
    import('./components/ErrorBoundary'),
    import('./lib/diagnosticsCapture'),
    import('./stores/uiStore'),
  ])
}

if (isPetWindowLocation()) {
  document.documentElement.dataset.windowKind = 'pet'
}

export async function bootstrapDesktopApp(
  root: HTMLElement | null = document.getElementById('root'),
  loadModules: () => Promise<DesktopBootstrapModules> = loadDesktopBootstrapModules,
) {
  try {
    const phoneWorkspace = import.meta.env?.MODE === 'phone-workspace'
    if (phoneWorkspace) {
      await initializePhoneWorkspace()
      const storage = getPhoneWorkspace()!.preferenceStorage(window.localStorage)
      Object.defineProperty(window, 'localStorage', { configurable: true, value: storage })
    }
    if (!isBrowserWindowLocation()) {
      runDesktopPersistenceMigrations(undefined, { phoneWorkspace })
      initializeChatAppearance()
      initializeOpenTargetPreferences()
    }
    // This module imports stores that read preferences when first loaded. Wait
    // for the selected device's snapshot and migrations before instantiating them.
    if (isPrimaryWorkspaceWindow()) {
      const { initWorkspacePersistence } = await import('./lib/workspace/persistenceBridge')
      initWorkspacePersistence()
    }
    void initializeAppZoom()
    await initializeLocale(getDesktopHost().app)
    const [{ App }, { ErrorBoundary }, { installClientDiagnosticsCapture }, { initializeTheme }] = await loadModules()
    initializeTheme()
    installClientDiagnosticsCapture()

    if (!root) {
      throw new Error('Desktop root element not found')
    }

    ReactDOM.createRoot(root).render(
      <React.StrictMode>
        <ErrorBoundary>
          <App />
        </ErrorBoundary>
      </React.StrictMode>,
    )
    window.__AGENTMATES_BOOTSTRAPPED__ = true
  } catch (error) {
    getPhoneWorkspace()?.startup('failed')
    console.error('[desktop] Failed to bootstrap app', error)
    if (root) {
      if (window.__AGENTMATES_SHOW_STARTUP_ERROR__) {
        window.__AGENTMATES_SHOW_STARTUP_ERROR__(error)
      } else {
        root.textContent = error instanceof Error ? error.message : String(error)
      }
    }
  }
}

initializeTouchH5()

void bootstrapDesktopApp()
