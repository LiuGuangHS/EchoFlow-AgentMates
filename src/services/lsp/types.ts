import type { z } from 'zod/v4'
import type { LspServerConfigSchema } from '../../utils/plugins/schemas.js'

export type LspServerConfig = z.output<ReturnType<typeof LspServerConfigSchema>>

// LSP registrations come from plugins after validation and variable expansion.
export type ScopedLspServerConfig = LspServerConfig & {
  scope: 'dynamic'
  source: string
}

export type LspServerState =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'error'
