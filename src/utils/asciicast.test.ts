import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  _resetRecordingStateForTesting,
  flushAsciicastRecorder,
  getRecordFilePath,
  installAsciicastRecorder,
} from './asciicast.js'
import * as cleanup from './cleanupRegistry.js'
import * as env from './envUtils.js'
import { installStreamJsonStdoutGuard } from './streamJsonStdoutGuard.js'

async function captureRecording(write: typeof process.stdout.write, run: () => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'asciicast-'))
  const { USER_TYPE, CLAUDE_CODE_TERMINAL_RECORDING } = process.env
  const stdout = process.stdout.write
  const resizeListeners = process.stdout.listenerCount('resize')
  using home = spyOn(env, 'getClaudeConfigHomeDir').mockReturnValue(dir)
  using register = spyOn(cleanup, 'registerCleanup').mockReturnValue(() => {})
  try {
    process.env.USER_TYPE = 'ant'
    process.env.CLAUDE_CODE_TERMINAL_RECORDING = '1'
    process.stdout.write = write
    try {
      await run()
    } finally {
      // Match runCleanupFunctions without running unrelated shutdown handlers.
      await Promise.all(register.mock.calls.map(([dispose]) => dispose()))
    }
    expect(process.stdout.write).toBe(write)
    expect(process.stdout.listenerCount('resize')).toBe(resizeListeners)
    const file = getRecordFilePath()
    if (!file) throw new Error('Expected a recording in the temporary directory')
    const events = readFileSync(file, 'utf8').trim().split('\n').slice(1)
    return events.map(line => JSON.parse(line)[2]).join('')
  } finally {
    process.stdout.write = stdout
    if (USER_TYPE === undefined) delete process.env.USER_TYPE
    else process.env.USER_TYPE = USER_TYPE
    if (CLAUDE_CODE_TERMINAL_RECORDING === undefined) delete process.env.CLAUDE_CODE_TERMINAL_RECORDING
    else process.env.CLAUDE_CODE_TERMINAL_RECORDING = CLAUDE_CODE_TERMINAL_RECORDING
    _resetRecordingStateForTesting()
    rmSync(dir, { recursive: true, force: true })
  }
}

test.serial('asciicast records split UTF-8 and preserves stdout writes, callbacks and cleanup', async () => {
  const chunks: Array<string | Uint8Array> = []
  const results: Array<Error | null | undefined> = []
  const brokenPipe = Object.assign(new Error('broken pipe'), { code: 'EPIPE' })
  const write: typeof process.stdout.write = (
    chunk, encodingOrCallback, callback?: (error?: Error | null) => void,
  ) => {
    chunks.push(chunk)
    if (typeof encodingOrCallback === 'function') encodingOrCallback(null)
    else {
      expect(encodingOrCallback).toBe('utf8')
      callback?.(brokenPipe)
    }
    return false
  }
  const recording = await captureRecording(write, async () => {
    installAsciicastRecorder()
    const bytes = Buffer.from('A中文')
    const first = bytes.subarray(0, 2)
    const second = bytes.subarray(2)
    expect(process.stdout.write(first, error => results.push(error))).toBe(false)
    await flushAsciicastRecorder()
    expect(process.stdout.write(second, error => results.push(error))).toBe(false)
    expect(process.stdout.write('!', 'utf8', error => results.push(error))).toBe(false)
    expect(chunks).toEqual([first, second, '!'])
    expect(results).toEqual([null, null, brokenPipe])
    expect(results[2]).toBe(brokenPipe)
  })
  expect(recording).toBe('A中文!')
})

for (const first of ['guard', 'recorder']) {
  test.serial(`shutdown flushes the final JSON line and restores stdout with ${first} installed first`, async () => {
    const lines: string[] = []
    const line = '{"tail":"中文"}'
    const recording = await captureRecording(chunk => {
      lines.push(chunk.toString())
      return true
    }, () => {
      if (first === 'guard') installStreamJsonStdoutGuard()
      installAsciicastRecorder()
      if (first === 'recorder') installStreamJsonStdoutGuard()
      process.stdout.write(line)
    })
    expect(lines).toEqual([line + '\n'])
    expect(recording).toBe(first === 'guard' ? line : line + '\n')
  })
}
