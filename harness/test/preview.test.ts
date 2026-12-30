import { describe, expect, onTestFinished, test } from 'vitest'
import { agent, client, type RequestPermissionRequest, type RequestPermissionResponse } from '@agentclientprotocol/sdk'
import { registerPermissionHandler } from '../src/acpClient.js'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const TEST_TIMEOUT = 120_000
const harnessRoot = join(fileURLToPath(new URL('..', import.meta.url)))

async function runPreview(args = [join(harnessRoot, 'preview.mjs')]) {
  const child = spawn(process.execPath, args, {
    cwd: harnessRoot,
    env: { ...process.env, NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  let failure: Error | undefined
  const collect = (chunk: string) => { output += chunk }
  const onError = (error: Error) => { failure = error }
  child.once('error', onError)
  const closed = new Promise<number | null>(resolve => child.once('close', resolve))
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
    child.off('error', onError)
    child.stdout?.off('data', collect)
    child.stderr?.off('data', collect)
  })
  if (!child.stdout || !child.stderr) throw new Error('Expected both preview diagnostic pipes')
  child.stdout.setEncoding('utf8').on('data', collect)
  child.stderr.setEncoding('utf8').on('data', collect)
  const status = await closed
  if (failure) throw failure
  return { status, output }
}

test('preview captures both pipes and the exit status of a short-lived child', async () => {
  const result = await runPreview(['-e', 'console.log("output"); console.error("diagnostic"); process.exitCode = 7'])
  expect(result.status).toBe(7)
  expect(result.output).toContain('output')
  expect(result.output).toContain('diagnostic')
})

describe('the ACP permission handler', () => {
  const params: RequestPermissionRequest = {
    sessionId: 'session-test',
    toolCall: { toolCallId: 'tool-test', title: 'run', kind: 'execute', status: 'pending' },
    options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
  }

  test('passes request params to policy and returns its selected allow option', async () => {
    const seen: RequestPermissionRequest[] = []
    const app = client({ name: 'permission-test' })
    registerPermissionHandler(app, (request: RequestPermissionRequest): RequestPermissionResponse => {
      seen.push(request)
      return { outcome: { outcome: 'selected', optionId: 'allow-once' } }
    })
    const fakeAgent = agent()

    const result = await fakeAgent.connectWith(app, context => context.request('session/request_permission', params))

    expect(seen).toEqual([params])
    expect(result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
  })

  test('cancels when the policy returns no decision', async () => {
    const app = client({ name: 'permission-test' })
    registerPermissionHandler(app, () => undefined)
    const result = await agent().connectWith(app, context => context.request('session/request_permission', params))
    expect(result).toEqual({ outcome: { outcome: 'cancelled' } })
  })
})

describe('the real local preview', () => {
  test('preview runs the real tool loop against the official mock', async () => {
    const result = await runPreview()
    expect(result.status).toBe(0)
    expect(result.output.match(/请求数\s+(\d+)/)?.[1]).toBeDefined()
    expect(Number(result.output.match(/请求数\s+(\d+)/)?.[1])).toBeGreaterThanOrEqual(2)
    expect(result.output).toContain('工具调用')
    expect(result.output).toContain('工具状态')
    expect(result.output).toContain('stopReason end_turn')
    expect(result.output).toContain('DeepSeek 路由 已移除')
    expect(result.output).toContain('hello from the echoflow agent')
    expect(result.output).not.toContain('echoflow-preview-key')
  }, TEST_TIMEOUT)
})
