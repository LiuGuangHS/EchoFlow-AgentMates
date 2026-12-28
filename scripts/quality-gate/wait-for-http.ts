export async function waitForHttp(url: string, timeoutMs: number, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  let remaining = timeoutMs
  while (remaining > 0) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(remaining) })
      await response.body?.cancel()
      if (response.ok && Date.now() < deadline) return
      lastError = `HTTP ${response.status}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    remaining = deadline - Date.now()
    if (remaining <= 0) break
    await Bun.sleep(Math.min(intervalMs, remaining))
    remaining = deadline - Date.now()
  }
  throw new Error(`Timed out waiting for ${url}${lastError ? ` (${lastError})` : ''}`)
}
