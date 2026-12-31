import { PassThrough } from 'node:stream'
import { act, type ReactNode } from 'react'
import instances from '../../src/ink/instances.js'
import { renderSync } from '../../src/ink/root.js'

// A resolved handler can precede the next Ink commit. Scope React's test
// environment to the action so unrelated terminal timers keep running normally.
export async function actOnTerminal(action: () => Promise<void>) {
  const env: typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean } = globalThis
  const previous = env.IS_REACT_ACT_ENVIRONMENT
  env.IS_REACT_ACT_ENVIRONMENT = true
  try {
    await act(action)
  } finally {
    if (previous === undefined) delete env.IS_REACT_ACT_ENVIRONMENT
    else env.IS_REACT_ACT_ENVIRONMENT = previous
  }
}

// Exercise the CLI renderer without touching the process terminal or console.
export function renderTestTerminal(node: ReactNode, onOutput?: (chunk: string) => void) {
  const input = new PassThrough()
  const output = new PassThrough()
  if (onOutput) output.setEncoding('utf8').on('data', onOutput)
  output.resume()
  function closeStreams() {
    if (onOutput) output.off('data', onOutput)
    input.destroy()
    output.destroy()
  }
  try {
    const app = renderSync(node, {
      stdin: input,
      stdout: output,
      stderr: output,
      exitOnCtrlC: false,
      patchConsole: false,
    })
    async function unmount() {
      try {
        app.unmount()
        // Ink reports errors caught by the React boundary through this promise.
        await app.waitUntilExit()
      } finally {
        closeStreams()
      }
    }
    return { unmount, [Symbol.asyncDispose]: unmount }
  } catch (error) {
    try {
      instances.get(output)?.unmount()
    } finally {
      closeStreams()
    }
    throw error
  }
}
