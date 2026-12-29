type NotebookText = string | string[]

type RichOutput = {
  data: {
    'text/plain'?: NotebookText
    [mimeType: string]: unknown
  }
  metadata?: Record<string, unknown>
}

export type NotebookCellOutput =
  | { output_type: 'stream'; name?: 'stdout' | 'stderr'; text: NotebookText }
  | (RichOutput & { output_type: 'execute_result'; execution_count?: number | null })
  | (RichOutput & { output_type: 'display_data' })
  | { output_type: 'error'; ename: string; evalue: string; traceback: string[] }

export type NotebookCell = {
  // Notebooks before nbformat 4.5 may omit cell IDs.
  id?: string
  metadata: Record<string, unknown>
  attachments?: Record<string, Record<string, unknown>>
  source: NotebookText
} & (
  | {
      cell_type: 'code'
      execution_count: number | null
      outputs: NotebookCellOutput[]
    }
  // Existing markdown-to-code edits can leave both execution fields absent.
  | { cell_type: 'code'; execution_count?: undefined; outputs?: undefined }
  | { cell_type: 'markdown' | 'raw'; execution_count?: undefined; outputs?: undefined }
  // Older code-to-markdown conversions left an empty execution state behind.
  | { cell_type: 'markdown'; execution_count: null; outputs: [] }
)

export type NotebookCellType = NotebookCell['cell_type']

export type NotebookContent = {
  nbformat: number
  nbformat_minor: number
  metadata: {
    language_info?: { name?: string; [key: string]: unknown }
    [key: string]: unknown
  }
  cells: NotebookCell[]
}

export type NotebookOutputImage = {
  image_data: string
  media_type: 'image/png' | 'image/jpeg'
}

export type NotebookCellSourceOutput =
  | { output_type: 'stream' | 'error'; text: string; image?: undefined }
  | {
      output_type: 'execute_result' | 'display_data'
      text: string
      image?: NotebookOutputImage
    }

// readNotebook joins source lines and supplies a positional ID for legacy cells.
export type NotebookCellSource = {
  cell_id: string
  cellType: NotebookCellType
  source: string
  execution_count?: number
  language?: string
  outputs?: NotebookCellSourceOutput[]
}
