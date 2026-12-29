import {
  getTerminalFocusState,
  subscribeTerminalFocus,
} from '../ink/terminal-focus-state.js'
import { oscColor, type TerminalQuerier } from '../ink/terminal-querier.js'
import { OSC } from '../ink/termio/osc.js'
import {
  getSystemThemeName,
  setCachedSystemTheme,
  type SystemTheme,
  themeFromOscColor,
} from './systemTheme.js'

/** Check the terminal background immediately and when focus returns. */
export function watchSystemTheme(
  querier: TerminalQuerier,
  onChange: (theme: SystemTheme) => void,
): () => void {
  let current = getSystemThemeName()
  let notify: typeof onChange | undefined = onChange
  let pending = false
  let queued = false

  async function refresh(): Promise<void> {
    if (pending) {
      queued = true
      return
    }
    pending = true
    do {
      queued = false
      const batch = await Promise.all([
        querier.send(oscColor(OSC.SET_BG_COLOR)).catch(() => undefined),
        querier.flush(),
      ]).catch(() => undefined)
      if (!notify) return
      if (!batch) {
        // A failed DA1 write leaves the batch in the shared query queue.
        stop()
        return
      }
      const [reply] = batch
      if (!reply) continue
      const theme = themeFromOscColor(reply.data)
      if (!theme || theme === current) continue
      current = theme
      setCachedSystemTheme(theme)
      notify(theme)
    } while (queued)
    pending = false
  }

  const unsubscribe = subscribeTerminalFocus(() => {
    if (getTerminalFocusState() === 'focused') void refresh()
  })
  function stop(): void {
    unsubscribe()
    queued = false
    notify = undefined
  }

  void refresh()
  return stop
}
