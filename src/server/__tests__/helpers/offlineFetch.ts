/** Supply Bun's preconnect without opening a connection or replacing the mock. */
export function offlineFetch(
  handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return Object.assign(handler, { preconnect() {} })
}
