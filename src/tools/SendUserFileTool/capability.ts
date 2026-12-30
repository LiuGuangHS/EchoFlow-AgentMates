import { feature } from 'bun:bundle'

function readToolName(
  source: { SEND_USER_FILE_TOOL_NAME: string } | { __stubMissing: true },
): string | null {
  if ('__stubMissing' in source) return null
  const name = source.SEND_USER_FILE_TOOL_NAME
  return typeof name === 'string' && name.trim() ? name : null
}

const prompt: typeof import('./prompt.js') | null = feature('KAIROS')
  ? require('./prompt.js')
  : null
export const SEND_USER_FILE_TOOL_NAME = prompt && readToolName(prompt)

// Persisted calls outlive the implementation. Only display and resume can
// use the historical name when there is no prompt for a live tool.
export const SEND_USER_FILE_HISTORY_NAME = feature('KAIROS')
  ? SEND_USER_FILE_TOOL_NAME ?? 'SendUserFile'
  : null
