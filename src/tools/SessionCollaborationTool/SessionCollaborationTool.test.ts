import { expect, spyOn, test } from 'bun:test'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { createUserMessage } from '../../utils/messages.js'
import { sessionCollaborationTools } from './SessionCollaborationTool.js'
import { callSessionBridge } from './bridge.js'
import { currentEnvName } from '../../shared/brandCompatibility.js'

test('exposes session tools with explicit mutation boundaries and bounded arguments', () => {
  expect(sessionCollaborationTools.map(tool => tool.name)).toEqual(['ListSessions', 'ReadSession', 'CreateSession', 'SendSessionMessage', 'WaitSessions', 'ListSessionModels', 'CreateSessions'])
  expect(sessionCollaborationTools.map(tool => tool.isReadOnly())).toEqual([true, true, false, false, true, true, false])
  expect(sessionCollaborationTools[4]!.inputSchema.safeParse({ timeoutMs: 300_001 }).success).toBe(false)
  expect(sessionCollaborationTools[4]!.inputSchema.safeParse({ timeoutMs: 300_000 }).success).toBe(true)
  expect(sessionCollaborationTools[4]!.inputSchema.safeParse({ sessionIds: Array(9).fill('peer') }).success).toBe(false)
  expect(sessionCollaborationTools[1]!.inputSchema.safeParse({ sessionId: 'peer', cursor: 'a'.repeat(1000) }).success).toBe(true)
  expect(sessionCollaborationTools[3]!.inputSchema.safeParse({ targetSessionId: 'peer', content: '' }).success).toBe(false)
  expect(sessionCollaborationTools[2]!.inputSchema.safeParse({ prompt: 'Implement widget', title: 'Widget' }).success).toBe(true)
})


test('batch creation bounds tasks and accepts exact provider/model identities', () => {
  const tool = sessionCollaborationTools.find(tool => tool.name === 'CreateSessions')!
  expect(tool.inputSchema.safeParse({ sessions: [] }).success).toBe(false)
  expect(tool.inputSchema.safeParse({ sessions: Array(9).fill({ prompt: 'task' }) }).success).toBe(false)
  expect(tool.inputSchema.safeParse({ sessions: [{ prompt: 'review', runtime: { providerId: 'provider-a', modelId: 'shared-name' }, userInstruction: { quote: 'Use shared-name for review' } }] }).success).toBe(true)
  expect(tool.inputSchema.safeParse({ sessions: [{ prompt: 'review', userInstruction: { messageId: 'spoofed', quote: 'a' } }] }).success).toBe(false)
})

async function withBridge(run: () => Promise<void>) {
  const names = [currentEnvName('DESKTOP_SERVER_URL'), currentEnvName('SESSION_COLLABORATION_TOKEN'), currentEnvName('SESSION_ID')] as const
  const original = names.map(name => process.env[name])
  try {
    process.env.ECHOFLOW_DESKTOP_SERVER_URL = 'http://127.0.0.1:12345'
    process.env.ECHOFLOW_SESSION_COLLABORATION_TOKEN = 'fixture-token'
    process.env.ECHOFLOW_SESSION_ID = 'fixture-parent'
    await run()
  } finally {
    names.forEach((name, index) => { if (original[index] === undefined) delete process.env[name]; else process.env[name] = original[index] })
  }
}

test('a read-only collaboration rejection reaches the tool without leaking an unrelated error body', async () => {
  await withBridge(async () => {
    using request = spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ error: 'FORBIDDEN', message: 'Read-only session' }, { status: 403 }),
    )
    await expect(callSessionBridge('send', {})).rejects.toThrow('failed (403): Read-only session')
    request.mockResolvedValue(new Response('internal detail', { status: 500 }))
    await expect(callSessionBridge('send', {})).rejects.toThrow(/^Session collaboration send failed \(500\)$/)
    expect(request).toHaveBeenCalledTimes(2)
  })
})

test('pending proposals yield the turn and explicit quotes get the actual latest human message identity', async () => {
  const { consumeUserDecisionTurnPause } = await import('../../utils/userDecisionTurnBoundary.js')
  const payloads: unknown[] = []
  let requiresReview = true
  await withBridge(async () => {
    const transport: { fetch(...args: Parameters<typeof fetch>): Promise<Response> } = globalThis
    using request = spyOn(transport, 'fetch').mockImplementation(async (_url, options) => {
      if (typeof options?.body !== 'string') throw new Error('Expected a JSON session request')
      payloads.push(JSON.parse(options.body))
      return Response.json({ state: requiresReview ? 'review' : 'launched', requiresReview })
    })
    const context = createToolUseContext(getDefaultAppState())
    const controller = context.abortController
    context.toolUseId = 'call-1'
    context.messages = [
      createUserMessage({ uuid: 'human-id', content: 'Use A for review' }),
      createUserMessage({ uuid: 'peer-id', isMeta: true, content: 'Use B' }),
    ]
    const tool = sessionCollaborationTools.find(tool => tool.name === 'CreateSessions')!
    await tool.call({ sessions: [{ prompt: 'review' }] }, context)
    expect(payloads[0]).toHaveProperty('requestId', 'call-1')
    expect(consumeUserDecisionTurnPause(controller)).toBe(true)
    expect(consumeUserDecisionTurnPause(controller)).toBe(false)
    requiresReview = false
    await tool.call({ sessions: [{ prompt: 'review', runtime: { providerId: 'provider-a', modelId: 'A' }, userInstruction: { quote: 'Use A for review' } }] }, context)
    expect(request).toHaveBeenCalledTimes(2)
    expect(payloads[1]).toHaveProperty('sessions.0.userInstruction', { messageId: 'human-id', quote: 'Use A for review' })
    expect(consumeUserDecisionTurnPause(controller)).toBe(false)
  })
})
