import type { TerminalEvent } from './terminal-event.js'

export type PasteEvent = TerminalEvent & { readonly type: 'paste' }
