import { expect, spyOn, test } from 'bun:test'
import { delimiter, dirname, join } from 'node:path'
import { resolveTestNodeExecutable } from '../../../scripts/pr/test-environment.js'
import { startMockLlmServer } from '../../../scripts/quality-gate/mock-llm/server.js'
import { forwardProvenanceRequest } from '../../../scripts/quality-gate/mock-llm/leanSkillProvenance.js'
import * as launchers from '../../utils/desktopBundledCli.js'
import { withTimeout } from '../../utils/sleep.js'
import { ProviderService } from '../services/providerService.js'
import { observeSessionTurns } from '../services/sessionTurnEvents.js'
import type { ServerMessage } from '../ws/events.js'
import { startAcpWorkspace } from './acpWorkspace.js'

const runtimes = ['cli', 'native', 'acp'] as const
const idle = (event: ServerMessage) => event.type === 'status' && event.state === 'idle'
const finished = (event: ServerMessage) => idle(event) || event.type === 'message_complete'
const turns = (events: ServerMessage[]) => events.filter(e => e.type === 'runtime_turn').map(e => e.runtime)
const text = (events: ServerMessage[]) => events.filter(e => e.type === 'content_delta').map(e => e.text).join('')

async function startGatedModel(cleanup: AsyncDisposableStack, node: string) {
  process.env.PATH = [dirname(node), process.env.PATH].join(delimiter)
  const model = startMockLlmServer(() => ({
    kind: 'message', stopReason: 'end_turn', content: [{ type: 'text', text: 'native answer' }],
  }))
  cleanup.defer(model.stop)
  // Hold the model response until the chosen session has actually stopped.
  const requested = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const gate = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const response = await forwardProvenanceRequest(model.url, req, await req.text())
      requested.resolve()
      await release.promise
      return response
    },
  })
  cleanup.defer(() => gate.stop(true))
  cleanup.defer(() => release.resolve())
  const modelId = 'fixture-model'
  const provider = await new ProviderService().addProvider({
    presetId: 'custom', name: 'Offline', apiKey: 'loopback-only', apiFormat: 'anthropic', authStrategy: 'api_key',
    baseUrl: 'http://127.0.0.1:' + gate.port, models: { main: modelId, haiku: modelId, sonnet: modelId, opus: modelId },
  })
  return {
    selection: { type: 'open_native_agent', providerId: provider.id, modelId },
    requests: model.requests,
    requested: requested.promise,
    release: release.resolve,
  }
}

test.each(['native', 'acp'] as const)('%s replies follow the IM owner across reconnect until the turn ends', async engine => {
  await using cleanup = new AsyncDisposableStack()
  const node = process.env.ECHOFLOW_TEST_NODE ?? resolveTestNodeExecutable()
  const previousPort = ProviderService.getServerPort()
  cleanup.defer(() => ProviderService.setServerPort(previousPort))
  const lab = await startAcpWorkspace()
  cleanup.defer(lab.close)
  const { sessionId } = await lab.sessionService.createSession(lab.home)
  const model = engine === 'native' ? await startGatedModel(cleanup, node) : undefined
  const desktop = await lab.client(sessionId)
  if (model) {
    await desktop.wait(e => e.type === 'native_agent_session' && e.state === 'available')
    desktop.send(model.selection)
    await desktop.wait(e => e.type === 'native_agent_session' && e.state === 'active')
  } else {
    await desktop.open()
  }
  const owner = crypto.randomUUID()
  const sender = await lab.client(sessionId, false, owner)
  const replyAnchor = 'original-thread'
  sender.send({ type: 'user_message', content: model ? 'native input' : 'hold-references', replyAnchor })
  await sender.wait(e => model ? e.type === 'native_delivery' && e.state === 'consumed' : e.type === 'content_delta')
  const replay = sender.events.find(e => e.type === 'user_message_replay')
  if (typeof replay?.messageUuid !== 'string' || !replay.messageUuid) throw new Error('Missing replay message UUID')
  const messageUuid = replay.messageUuid
  expect(messageUuid).toBeString()
  expect(sender.events.filter(e => e.type === 'user_message_replay')).toHaveLength(1)
  const committed = { type: 'input_committed', messageUuid, replyAnchor } as const
  expect(sender.events.filter(e => e.type === 'input_committed')).toEqual([committed])
  expect(sender.events.findIndex(e => e.type === 'input_committed')).toBeLessThan(sender.events.indexOf(replay))
  sender.socket.close()

  const other = await lab.client(sessionId, false, crypto.randomUUID())
  await other.wait(e => e.type === 'input_turn_snapshot')
  const reconnected = await lab.client(sessionId, false, owner)
  await reconnected.wait(e => e.type === 'input_turn_snapshot')
  const receipts = (events: ServerMessage[]) => events.filter(e => e.type === 'input_committed' || e.type === 'input_turn_snapshot')
  expect(receipts(reconnected.events)).toEqual([committed, { type: 'input_turn_snapshot', messageUuids: [messageUuid] }])
  if (model) model.release()
  else reconnected.send({ type: 'stop_generation' })
  await reconnected.wait(idle)
  for (const peer of [desktop, other]) {
    await peer.wait(idle)
    expect(JSON.stringify(peer.events)).not.toContain(replyAnchor)
  }
  const after = await lab.client(sessionId, false, owner)
  await after.wait(e => e.type === 'input_turn_snapshot')
  expect(receipts(after.events)).toEqual([{ type: 'input_turn_snapshot', messageUuids: [] }])
  expect(model ? model.requests.length : lab.calls('session/prompt').length).toBe(1)
}, 30_000)

test.each(runtimes)('stop only %s while legacy CLI, native DSH and external ACP are all in flight', async stopped => {
  await using cleanup = new AsyncDisposableStack()
  const node = process.env.ECHOFLOW_TEST_NODE ?? resolveTestNodeExecutable()
  const previousPort = ProviderService.getServerPort()
  cleanup.defer(() => ProviderService.setServerPort(previousPort))
  const lab = await startAcpWorkspace()
  cleanup.defer(lab.close)
  const model = await startGatedModel(cleanup, node)
  const launcher = spyOn(launchers, 'resolveClaudeCliLauncher').mockReturnValue({
    kind: 'script', command: join(import.meta.dir, 'fixtures/mock-sdk-cli.ts'), requiresAppRoot: false,
  })
  cleanup.defer(() => { launcher.mockRestore() })
  const { conversationService } = await import('../services/conversationService.js')
  const { getSessionTurnState } = await import('../ws/handler.js')
  const { sessionService, host } = lab
  const { sessionId: cliId } = await sessionService.createSession(lab.home)
  const { sessionId: nativeId } = await sessionService.createSession(lab.home)
  const { sessionId: acpId } = await sessionService.createSession(lab.home)
  const ids = { cli: cliId, native: nativeId, acp: acpId }
  const cli = await lab.client(cliId)
  const native = await lab.client(nativeId)
  const acp = await lab.client(acpId)
  const clients = { cli, native, acp }
  cli.send({ type: 'set_cli_runtime', cliRuntimeId: 'bundled' })
  await cli.wait(e => e.type === 'cli_runtime_applied')
  await native.wait(e => e.type === 'native_agent_session' && e.state === 'available')
  native.send(model.selection)
  await native.wait(e => e.type === 'native_agent_session' && e.state === 'active')
  await acp.open()
  const bindings = await Promise.all(runtimes.map(async key =>
    (await sessionService.getSessionLaunchInfo(ids[key]))?.executionBinding?.driverId))
  expect(bindings).toEqual(['legacy-echoflow-runtime', 'dsh-native', 'antigravity-acp'])

  const stops: string[] = []
  cleanup.defer(observeSessionTurns(event => {
    if (event.type === 'stopped') stops.push(event.sessionId)
  }))
  // Each fixture now waits for a different release. Send all three before waiting for any reply.
  for (const client of Object.values(clients)) client.events.length = 0
  cli.send({ type: 'user_message', content: 'MOCK_RECONNECT_GATE cli input' })
  native.send({ type: 'user_message', content: 'native input' })
  acp.send({ type: 'user_message', content: 'start-guided' })
  await Promise.all([
    cli.wait(e => e.type === 'content_start'),
    native.wait(e => e.type === 'native_delivery' && e.state === 'consumed'),
    withTimeout(model.requested, 10_000, 'Native model did not receive a request'),
    acp.wait(e => e.type === 'content_delta' && e.text === 'Answer start-guided'),
  ])
  expect(runtimes.map(key => getSessionTurnState(ids[key]))).toEqual(['running', 'running', 'running'])
  expect(runtimes.map(key => conversationService.hasSession(ids[key]))).toEqual([true, false, false])
  expect(runtimes.map(key => host.driverOf(ids[key]))).toEqual([undefined, 'dsh-native', 'antigravity-acp'])
  const nativeRun = host.getSession(nativeId).snapshot?.runId
  const acpRun = host.getSession(acpId).snapshot?.runId
  if (!nativeRun || !acpRun) throw new Error('Missing native or ACP run ID during concurrent turns')
  const runs = { native: nativeRun, acp: acpRun }
  const agentId = host.getSession(acpId).nativeSessionId
  expect(runs.native).not.toBe(runs.acp)
  for (const client of Object.values(clients)) expect(client.events.some(finished)).toBeFalse()

  clients[stopped].send({ type: 'stop_generation' })
  await clients[stopped].wait(idle)
  if (stopped === 'cli') await cli.wait(e => e.type === 'message_complete')
  expect(getSessionTurnState(ids[stopped])).toBe('idle')
  for (const key of runtimes) {
    if (key === stopped) continue
    expect(getSessionTurnState(ids[key])).toBe('running')
    expect(clients[key].events.some(finished)).toBeFalse()
  }

  // Resume the surviving turns only after the requested stop has taken effect.
  model.release()
  if (stopped !== 'acp') acp.send({ type: 'user_message', content: 'guide-final', guideId: 'finish-acp' })
  if (stopped !== 'cli') await conversationService.requestControl(cliId, { subtype: 'mock_release_reconnect_stream' }, 3000)
  await Promise.all([cli.wait(e => e.type === 'message_complete'), native.wait(idle), acp.wait(idle)])

  expect(stops).toEqual([ids[stopped]])
  const cliText = stopped === 'cli' ? '' : 'Echo: MOCK_RECONNECT_GATE cli input'
  const empty = { input_tokens: 0, output_tokens: 0 }
  const cliUsage = stopped === 'cli' ? empty : { input_tokens: 3, output_tokens: 2 }
  const results = conversationService.getRecentSdkMessages(cliId).filter(m => m.type === 'result')
  expect(results).toHaveLength(1)
  expect(results).toMatchObject([{ session_id: cliId, result: cliText || 'Interrupted', usage: cliUsage }])
  expect(text(cli.events)).toBe(cliText)
  expect(turns(cli.events)).toEqual([])
  expect(cli.events.filter(e => e.type === 'message_complete').map(e => e.usage)).toEqual([cliUsage])

  const prompts = stopped === 'acp' ? ['start-guided'] : ['start-guided', 'guide-final']
  expect(lab.calls('session/prompt').map(call => [call.sessionId, call.prompt?.[0]?.text]))
    .toEqual(prompts.map(prompt => [agentId, prompt]))
  expect(lab.calls('session/cancel').map(call => call.sessionId)).toEqual(stopped === 'acp' ? [agentId] : [])
  expect(model.requests).toHaveLength(1)
  const messages = JSON.stringify(model.requests[0].body.messages)
  expect(messages).toContain('native input')
  expect(messages).not.toContain('MOCK_RECONNECT_GATE')
  expect(messages).not.toContain('start-guided')
  const replay = { cli: [], native: ['native input'], acp: prompts }
  const answers = {
    native: stopped === 'native' ? '' : 'native answer',
    acp: prompts.map(prompt => 'Answer ' + prompt).join(''),
  }
  const usage = { native: { inputTokens: 12, outputTokens: 8 }, acp: { inputTokens: 13, outputTokens: 7 } }
  for (const key of runtimes) {
    const events = clients[key].events
    expect(getSessionTurnState(ids[key])).toBe('idle')
    expect(events.filter(e => e.type === 'error')).toEqual([])
    expect(events.filter(e => e.type === 'user_message_replay').map(e => e.content)).toEqual(replay[key])
    const delivery = events.filter(e => e.type === 'native_delivery').map(e => e.state)
    expect(delivery).toEqual(key === 'native' ? ['accepted', 'consumed', stopped === 'native' ? 'cancelled' : 'completed'] : [])
    const saved = await sessionService.getInspectionTranscriptSnapshot(ids[key])
    const expectedUsage = key === 'cli' || key === stopped ? undefined : usage[key]
    expect(saved?.runtimeUsage?.sessionUsage).toEqual(expectedUsage)
    if (key === 'cli') continue

    const frames = turns(events)
    expect(new Set(frames.map(frame => frame.turnId)).size).toBe(1)
    expect(frames.every(frame => frame.sessionId === ids[key] && frame.runId === runs[key])).toBeTrue()
    expect(text(events)).toBe(answers[key])
    expect(frames.filter(frame => frame.kind === 'assistant.delta').map(frame => frame.text).join('')).toBe(answers[key])
    const terminal = frames.filter(frame => frame.kind === 'turn.completed')
    expect(terminal.map(frame => frame.reason)).toEqual([key === stopped ? 'cancelled' : 'end_turn'])
    expect(terminal[0].sessionUsage).toEqual(expectedUsage)
    expect(host.getSession(ids[key]).snapshot?.sessionUsage).toEqual(expectedUsage)
    // Session totals must never be reported as per-turn CLI usage.
    const completions = events.filter(e => e.type === 'message_complete')
    expect(completions.map(e => [e.usageScope, e.usage])).toEqual(key === stopped ? [] : [['unavailable', empty]])
  }
}, 35_000)
