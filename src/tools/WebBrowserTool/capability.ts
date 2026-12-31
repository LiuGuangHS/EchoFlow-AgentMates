import { feature } from 'bun:bundle'
import type { ComponentType } from 'react'
import type { TerminalInput } from '../../ink/terminal.js'

// Checking the constructor must never open a view or start a browser.
export function hasWebView(runtime: { WebView?: unknown } | undefined): boolean {
  try {
    return typeof runtime?.WebView === 'function'
  } catch {
    return false
  }
}

export function hasBrowserInput(stdin: TerminalInput): boolean {
  return stdin.isTTY === true && typeof stdin.setRawMode === 'function' && stdin.readable
}

// The optional UI is independent of the tool. Resolve it only for an
// interactive session whose final tool pool contains the built-in.
export function loadWebBrowserPanel(): ComponentType | null {
  if (!feature('WEB_BROWSER_TOOL')) return null
  try {
    const source: { WebBrowserPanel: ComponentType } | { __stubMissing: true } =
      require('./WebBrowserPanel.js')
    if ('__stubMissing' in source) return null
    const panel = source.WebBrowserPanel
    if (typeof panel === 'function') return panel
    // React.memo and forwardRef expose component objects, not functions.
    return panel && typeof panel === 'object' && '$$typeof' in panel ? panel : null
  } catch {
    return null
  }
}
