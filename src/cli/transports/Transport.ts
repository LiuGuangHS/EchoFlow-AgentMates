import type { StdoutMessage } from '../../entrypoints/sdk/controlTypes.js'

export interface Transport {
  connect(): Promise<void>
  write(message: StdoutMessage): Promise<void>
  close(): void
  isConnectedStatus(): boolean
  isClosedStatus(): boolean
  setOnData(callback: (data: string) => void): void
  setOnClose(callback: (closeCode?: number) => void): void
}

/** Keep the session endpoint for writes and derive a separate URL for SSE reads. */
export function workerEventsUrl(sessionUrl: string): URL {
  const stream = new URL(sessionUrl)
  stream.pathname = stream.pathname.replace(/\/$/, '') + '/worker/events/stream'
  return stream
}
