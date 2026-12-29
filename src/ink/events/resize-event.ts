import type { TerminalEvent } from './terminal-event.js'

export type ResizeEvent = TerminalEvent & { readonly type: 'resize' }
