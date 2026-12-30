export type ConversationFindController = {
  /** A retained panel takes precedence over the conversation only while its root is visible. */
  scope?: HTMLElement
  /** A background transcript may have cleared the document-wide highlights. */
  restoreHighlights?: () => void
  search: (query: string, preferredIndex?: number) => number
  /** A resumable list can resolve its saved match to a new index within the same search. */
  searchWithPosition?: (query: string, preferredIndex: number, session: symbol) => { count: number; index: number }
  navigate: (index: number) => void
  clear: () => void
}

let activeController: ConversationFindController | null = null
const panels = new Map<HTMLElement, ConversationFindController>()
let revision = 0
const listeners = new Set<() => void>()

function notifyControllerChanged() {
  revision += 1
  for (const listener of listeners) listener()
}

export function registerConversationFindController(controller: ConversationFindController) {
  const { scope } = controller
  if (scope) panels.set(scope, controller)
  else activeController = controller
  notifyControllerChanged()
  return () => {
    if (scope) {
      if (panels.get(scope) !== controller) return
      panels.delete(scope)
    } else {
      if (activeController !== controller) return
      activeController = null
    }
    notifyControllerChanged()
  }
}

export function isFindScopeVisible(root: HTMLElement) {
  return root.isConnected && !root.closest('[hidden], [inert], [aria-hidden="true"], .hidden, .invisible')
}

export function getConversationFindController() {
  for (const [scope, controller] of panels) {
    if (isFindScopeVisible(scope)) return controller
  }
  return activeController
}

export function getConversationFindRevision() {
  return revision
}

export function notifyConversationFindContentChanged(controller: ConversationFindController) {
  const visible = getConversationFindController()
  if (visible === controller) notifyControllerChanged()
  else if (activeController === controller) visible?.restoreHighlights?.()
}

export function subscribeConversationFindController(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
