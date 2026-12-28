import type { z } from 'zod/v4'
import type { SDKFilesPersistedEventSchema } from '../../entrypoints/sdk/coreSchemas.js'

export const DEFAULT_UPLOAD_CONCURRENCY = 5
export const FILE_COUNT_LIMIT = 100
export const OUTPUTS_SUBDIR = 'outputs'

export type FilesPersistedPayload = Pick<
  z.infer<ReturnType<typeof SDKFilesPersistedEventSchema>>,
  'files' | 'failed'
>

// Older callers used local paths in their own records. The SDK emits filenames.
export interface FailedPersistence {
  filePath: string
  error: string
}

export interface PersistedFile {
  filePath: string
  fileId?: string
}

export interface FilesPersistedEventData {
  persisted: PersistedFile[]
  failed: FailedPersistence[]
}

export type TurnStartTime = number
