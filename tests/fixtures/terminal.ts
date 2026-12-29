import { PassThrough } from 'node:stream'
import type { ReactNode } from 'react'
import instances from '../../src/ink/instances.js'
import { renderSync } from '../../src/ink/root.js'

// Exercise the CLI renderer without touching the process terminal or console.
export function renderTestTerminal(node: ReactNode) {
  const input = new PassThrough()
  const output = new PassThrough()
  output.resume()
  function closeStreams() {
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
