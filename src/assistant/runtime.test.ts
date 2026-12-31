import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import * as costs from '../cost-tracker.js'
import { SDKControlGetSessionUsageResponseSchema } from '../entrypoints/sdk/controlSchemas.js'
import * as config from '../utils/config.js'
import * as output from '../utils/process.js'
import {
  answerAssistantUsageRequests,
  ASSISTANT_UNAVAILABLE,
  type AssistantMode,
  checkAssistantEntitlement,
  initializeAssistantTeam,
  loadAssistantMode,
  readActivationPath,
} from './runtime.js'

const originalMode = { ...await import('./index.js') }
const originalGate = { ...await import('./gate.js') }

// Bun retains the first namespace's export keys across mock replacements.
function resetBackends() {
  delete require.cache[require.resolve('./index.js')]
  delete require.cache[require.resolve('./gate.js')]
}

function install(mode: object, gate: object = originalGate) {
  resetBackends()
  mock.module('./index.js', () => mode)
  mock.module('./gate.js', () => gate)
}

afterEach(() => install(originalMode))

const team = { teamName: 'fixture', teamFilePath: 'team.json', leadAgentId: 'lead', teammates: {} }
const configured: AssistantMode = {
  isAssistantMode: () => true,
  isAssistantForced: () => false,
  initializeAssistantTeam: async () => team,
  getAssistantSystemPromptAddendum: () => 'Fixture assistant',
}

test('the generated modules and callable placeholders grant no assistant capability', async () => {
  expect(await loadAssistantMode()).toBeNull()
  await expect(checkAssistantEntitlement(configured, false)).rejects.toThrow(ASSISTANT_UNAVAILABLE)
  const enabled = mock(async () => true)
  install({ ...configured, __stubMissing: true }, { __stubMissing: true, isKairosEnabled: enabled })
  expect(await loadAssistantMode()).toBeNull()
  await expect(checkAssistantEntitlement(configured, false)).rejects.toThrow(ASSISTANT_UNAVAILABLE)
  expect(enabled).not.toHaveBeenCalled()
})

test('a backend that fails to load is unavailable to the daemon', async () => {
  const unavailable = () => { throw new Error('Backend unavailable') }
  resetBackends()
  mock.module('./index.js', unavailable)
  mock.module('./gate.js', unavailable)
  expect(await loadAssistantMode()).toBeNull()
  await expect(checkAssistantEntitlement(configured, false)).rejects.toThrow(ASSISTANT_UNAVAILABLE)
})

test.each([
  'isAssistantMode', 'isAssistantForced', 'initializeAssistantTeam', 'getAssistantSystemPromptAddendum',
])('mode loading rejects a missing %s', async method => {
  install({ ...configured, [method]: undefined })
  expect(await loadAssistantMode()).toBeNull()
})

test('a configured daemon needs a positive gate even with a stale force latch', async () => {
  const forced = mock(() => true)
  const initialize = mock(async () => team)
  const enabled = mock(async () => true).mockResolvedValueOnce(false)
  install({ ...configured, isAssistantForced: forced, initializeAssistantTeam: initialize }, { isKairosEnabled: enabled })
  const mode = await loadAssistantMode()
  if (!mode) throw new Error('Expected a configured assistant')
  expect(mode.markAssistantForced).toBeUndefined()
  expect(await checkAssistantEntitlement(mode, false)).toBe(false)
  expect(forced).not.toHaveBeenCalled()
  expect(initialize).not.toHaveBeenCalled()
  expect(await checkAssistantEntitlement(mode, false)).toBe(true)
  expect(enabled).toHaveBeenCalledTimes(2)
  expect(await initializeAssistantTeam(mode)).toBe(team)
  expect(initialize).toHaveBeenCalledTimes(1)
  expect(readActivationPath(mode)).toBeUndefined()
})

test('only an explicitly forced daemon can skip the account gate', async () => {
  const forced = { ...configured, isAssistantForced: () => true }
  expect(await checkAssistantEntitlement(forced, true)).toBe(true)
  const enabled = mock(async () => 'true')
  install({ ...configured, isAssistantForced: () => 'true' }, { isKairosEnabled: enabled })
  const mode = await loadAssistantMode()
  if (!mode) throw new Error('Expected the mode to load')
  expect(await checkAssistantEntitlement(mode, true)).toBe(false)
  expect(enabled).toHaveBeenCalledTimes(1)
})

test('broken entitlement and team initialization fail before returning a team', async () => {
  install(configured, { isKairosEnabled: true })
  await expect(checkAssistantEntitlement(configured, true)).rejects.toThrow(ASSISTANT_UNAVAILABLE)
  const failure = new Error('Fixture unavailable')
  const reject = async () => { throw failure }
  install(configured, { isKairosEnabled: reject })
  await expect(checkAssistantEntitlement(configured, false)).rejects.toBe(failure)
  await expect(initializeAssistantTeam({ ...configured, initializeAssistantTeam: reject })).rejects.toBe(failure)
})

test.each([
  undefined, { ...team, teamName: 1 }, { ...team, teamFilePath: null },
  { ...team, leadAgentId: false }, { ...team, teammates: null },
  { ...team, teammates: 'member' }, { ...team, teammates: [] },
])('invalid team context fails closed (%#)', async value => {
  install({ ...configured, initializeAssistantTeam: async () => value })
  const mode = await loadAssistantMode()
  if (!mode) throw new Error('Expected the mode to load')
  await expect(initializeAssistantTeam(mode)).rejects.toThrow('Invalid assistant team context.')
})

test('optional activation metadata can fail without losing the initialized team', async () => {
  const path = mock(() => 'settings').mockImplementationOnce(() => { throw new Error('No analytics') })
  const mode = { ...configured, getAssistantActivationPath: path }
  expect(await initializeAssistantTeam(mode)).toBe(team)
  expect(readActivationPath(mode)).toBeUndefined()
  expect(readActivationPath(mode)).toBe('settings')
  install({ ...configured, getAssistantActivationPath: () => ({ path: 'unexpected' }) })
  const invalid = await loadAssistantMode()
  if (!invalid) throw new Error('Expected the mode to load')
  expect(readActivationPath(invalid)).toBeUndefined()
})

const sdk = { print: true, verbose: true, inputFormat: 'stream-json', outputFormat: 'stream-json' }
const usage = JSON.stringify({
  type: 'control_request', request_id: 'usage', request: { subtype: 'get_session_usage' },
})

function stream() {
  const stdin = Object.assign(new PassThrough(), { isTTY: false })
  const descriptor = Object.getOwnPropertyDescriptor(process, 'stdin')!
  const write = spyOn(output, 'writeToStdout').mockImplementation(() => {})
  Object.defineProperty(process, 'stdin', { configurable: true, value: stdin })
  return {
    stdin, write,
    [Symbol.dispose]() {
      Object.defineProperty(process, 'stdin', descriptor)
      write.mockRestore()
      stdin.destroy()
    },
  }
}

test('denied assistant accepts only verbose local SDK streams without a resume or other owner', async () => {
  using io = stream()
  io.stdin.end(usage)
  using lookup = spyOn(config, 'getGlobalConfig').mockReturnValue({ ...config.DEFAULT_GLOBAL_CONFIG, verbose: true })
  for (const override of [
    { print: false }, { sdkUrl: 'fixture' }, { teleport: true }, { continue: true },
    { resume: 'id' }, { fromPr: 3 }, { rewindFiles: 'file' }, { inputFormat: 'text' },
    { outputFormat: 'json' }, { verbose: false },
  ]) {
    expect(await answerAssistantUsageRequests({ ...sdk, ...override })).toBe(false)
  }
  io.stdin.isTTY = true
  expect(await answerAssistantUsageRequests(sdk)).toBe(false)
  expect(lookup).not.toHaveBeenCalled()
  expect(io.write).not.toHaveBeenCalled()
  expect(io.stdin.readableLength).toBe(usage.length)
  io.stdin.isTTY = false
  expect(await answerAssistantUsageRequests({ ...sdk, verbose: undefined })).toBe(true)
  expect(lookup).toHaveBeenCalledTimes(1)
  expect(io.write).toHaveBeenCalledTimes(1)
})

test('usage replies follow the live snapshot and normalize legacy request IDs on separate NDJSON lines', async () => {
  using io = stream()
  const snapshot = costs.getSessionUsageSnapshot()
  using read = spyOn(costs, 'getSessionUsageSnapshot')
    .mockReturnValueOnce({ ...snapshot, totalInputTokens: 7 })
    .mockReturnValueOnce({ ...snapshot, totalInputTokens: 11 })
  const legacy = usage.replace('request_id', 'requestId').replace('"usage"', '"legacy\\u2028id"')
  io.stdin.end(['', '{"type":"keep_alive"}', legacy, usage].join('\r\n'))
  expect(await answerAssistantUsageRequests(sdk)).toBe(true)
  expect(read).toHaveBeenCalledTimes(2)
  const replies = io.write.mock.calls.map(([line]) => {
    expect(line).toMatch(/^[^\r\n\u2028\u2029]+\n$/)
    const frame = JSON.parse(line)
    expect(frame.type).toBe('control_response')
    expect(frame.response.subtype).toBe('success')
    const value = SDKControlGetSessionUsageResponseSchema().parse(frame.response.response)
    return [frame.response.request_id, value.totalInputTokens]
  })
  expect(replies).toEqual([['legacy\u2028id', 7], ['usage', 11]])
  expect(io.stdin.listenerCount('data')).toBe(0)
})

test.each(['', '{"type":"keep_alive"}', 'bad JSON', usage.replace('"usage"', '"  "')])(
  'an empty or invalid usage stream grants no fallback (%#)', async input => {
    using io = stream()
    io.stdin.end(input)
    expect(await answerAssistantUsageRequests(sdk)).toBe(false)
    expect(io.write).not.toHaveBeenCalled()
  },
)

test.each([
  { type: 'user', session_id: '', message: { role: 'user', content: 'offline' } },
  { type: 'control_request', request_id: 'mode', request: { subtype: 'set_permission_mode', mode: 'plan' } },
])('a $type frame ends a denied daemon stream at the first non-usage request', async frame => {
  using io = stream()
  io.stdin.write([usage, JSON.stringify(frame), usage, ''].join('\n'))
  expect(await answerAssistantUsageRequests(sdk)).toBe(false)
  expect(io.write).toHaveBeenCalledTimes(1)
  expect(io.stdin.listenerCount('data')).toBe(0)
  expect(io.stdin.listenerCount('error')).toBe(0)
})

test('an output failure releases the usage reader without destroying the caller stream', async () => {
  using io = stream()
  const failure = new Error('Output closed')
  io.write.mockImplementation(() => { throw failure })
  io.stdin.write(usage + '\n')
  await expect(answerAssistantUsageRequests(sdk)).rejects.toBe(failure)
  expect(io.stdin.listenerCount('data')).toBe(0)
  expect(io.stdin.listenerCount('error')).toBe(0)
  expect(io.stdin.destroyed).toBe(false)
})
