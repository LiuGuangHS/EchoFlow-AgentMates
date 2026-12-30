export type McpWritableScope = 'local' | 'project' | 'user'

export type McpImportItem = {
  name: string
  transport?: 'stdio' | 'http' | 'sse'
  status: 'add' | 'invalid' | 'conflict' | 'added' | 'failed'
}
