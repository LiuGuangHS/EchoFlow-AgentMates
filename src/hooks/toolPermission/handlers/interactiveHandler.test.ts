import { expect, mock, spyOn, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { createToolUseContext, permissionTool } from '../../../../tests/fixtures/toolUseContext.js'
import * as bootstrap from '../../../bootstrap/state.js'
import type { ToolUseConfirm } from '../../../components/permissions/PermissionRequest.js'
import { CHANNEL_PERMISSION_REQUEST_METHOD } from '../../../services/mcp/channelNotification.js'
import { createChannelPermissionCallbacks, shortRequestId } from '../../../services/mcp/channelPermissions.js'
import type { ConnectedMCPServer } from '../../../services/mcp/types.js'
import { getDefaultAppState } from '../../../state/AppStateStore.js'
import { createAssistantMessage } from '../../../utils/messages.js'
import { createPermissionContext, createPermissionQueueOps } from '../PermissionContext.js'
import { handleInteractivePermission } from './interactiveHandler.js'

function channelSession() {
  const client = new Client({ name: 'fixture', version: '1' })
  const server: ConnectedMCPServer = {
    name: 'fixture', type: 'connected', client,
    config: { type: 'sdk', name: 'fixture', scope: 'dynamic' },
    capabilities: { experimental: { 'claude/channel': {}, 'claude/channel/permission': {} } },
    cleanup: () => client.close(),
  }
  const state = getDefaultAppState()
  const tool = permissionTool({ permissionDecision: { behavior: 'allow', updatedInput: {} } })
  const context = createToolUseContext({
    ...state, mcp: { ...state.mcp, clients: [server] },
  }, { tools: [tool], isNonInteractiveSession: false })
  const block = { type: 'tool_use', id: 'shared', name: tool.name, input: {}, caller: { type: 'direct' } } as const
  const owner = createAssistantMessage({ content: [block, { ...block }] })
  const callbacks = createChannelPermissionCallbacks()
  let queue: ToolUseConfirm[] = []
  const ops = createPermissionQueueOps(update => {
    queue = typeof update === 'function' ? update(queue) : update
  })
  function ask() {
    const decide = mock()
    handleInteractivePermission({
      ctx: createPermissionContext(tool, block.input, context, owner, block.id, () => {}, ops),
      result: { behavior: 'ask', message: 'Confirm' },
      description: 'Confirm this call',
      awaitAutomatedChecksBeforeDialog: true,
      channelCallbacks: callbacks,
    }, decide)
    return decide
  }
  return { ask, callbacks, client, server, context, queue: () => queue }
}

function requestId(notification: Parameters<Client['notification']>[0] | undefined) {
  expect(notification?.method).toBe(CHANNEL_PERMISSION_REQUEST_METHOD)
  const params = notification?.params
  if (!params || !('request_id' in params) || typeof params.request_id !== 'string') {
    throw new Error('Missing channel permission request ID')
  }
  expect(params.request_id).toMatch(/^[a-km-z]{5}$/)
  return params.request_id
}

test('same-ID channel prompts keep separate denials across recheck, replacement and abort', async () => {
  const { ask, callbacks, client, context, queue } = channelSession()
  using allowed = spyOn(bootstrap, 'getAllowedChannels').mockReturnValue([{ kind: 'server', name: 'fixture' }])
  using sent = spyOn(client, 'notification').mockResolvedValue(undefined)
  const first = ask()
  const second = ask()
  const firstId = requestId(sent.mock.calls[0]?.[0])
  const secondId = requestId(sent.mock.calls[1]?.[0])
  expect(firstId).toBe(shortRequestId('shared'))
  expect(secondId).not.toBe(firstId)
  const [original, sibling] = queue()
  if (!original?.recheckPermission || !sibling) throw new Error('Missing local prompts')
  await original.recheckPermission()
  expect(first).toHaveBeenCalledTimes(1)
  expect(first).toHaveBeenCalledWith({ behavior: 'allow', updatedInput: {}, userModified: false })
  expect(queue()).toEqual([sibling])

  const replacement = ask()
  const replacementPrompt = queue()[1]
  if (!replacementPrompt) throw new Error('Missing replacement approval')
  const thirdId = requestId(sent.mock.calls[2]?.[0])
  expect([firstId, secondId]).not.toContain(thirdId)
  original.onAbort()
  expect(callbacks.resolve(firstId, 'deny', 'fixture')).toBe(false)
  expect(callbacks.resolve(secondId, 'allow', 'fixture')).toBe(false)
  expect(second).not.toHaveBeenCalled()
  expect(callbacks.resolve(secondId.toUpperCase(), 'deny', 'fixture')).toBe(true)
  expect(callbacks.resolve(secondId, 'deny', 'fixture')).toBe(false)
  expect(second).toHaveBeenCalledTimes(1)
  expect(second).toHaveBeenCalledWith(expect.objectContaining({
    behavior: 'ask', message: expect.stringContaining('Denied via channel fixture'),
  }))
  expect(queue()).toHaveLength(1)
  expect(queue()[0]).toBe(replacementPrompt)
  expect(context.abortController.signal.aborted).toBe(false)
  context.abortController.abort()
  expect(callbacks.resolve(thirdId, 'deny', 'fixture')).toBe(false)
  expect(replacement).not.toHaveBeenCalled()
})

test('a denial arriving during dispatch resolves exactly the displayed request once', () => {
  const { ask, callbacks, client, queue } = channelSession()
  using allowed = spyOn(bootstrap, 'getAllowedChannels').mockReturnValue([{ kind: 'server', name: 'fixture' }])
  using sent = spyOn(client, 'notification').mockImplementation(async notification => {
    callbacks.resolve(requestId(notification), 'deny', 'fixture')
  })
  const decide = ask()
  expect(sent).toHaveBeenCalledTimes(1)
  expect(decide).toHaveBeenCalledTimes(1)
  expect(decide).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'ask' }))
  expect(queue()).toHaveLength(0)
})

test('another server cannot consume the denial code for the notified channel', () => {
  const { ask, callbacks, client, queue } = channelSession()
  using allowed = spyOn(bootstrap, 'getAllowedChannels').mockReturnValue([{ kind: 'server', name: 'fixture' }])
  using sent = spyOn(client, 'notification').mockResolvedValue(undefined)
  const decide = ask()
  const id = requestId(sent.mock.calls[0]?.[0])
  expect(callbacks.resolve(id, 'deny', 'unrelated')).toBe(false)
  expect(decide).not.toHaveBeenCalled()
  expect(queue()).toHaveLength(1)
  expect(callbacks.resolve(id, 'deny', 'fixture')).toBe(true)
  expect(decide).toHaveBeenCalledTimes(1)
  expect(queue()).toHaveLength(0)
})

test.each(['throw', 'reject'])('a channel dispatch failure (%s) keeps the local approval usable', async mode => {
  const { ask, callbacks, client, queue } = channelSession()
  using allowed = spyOn(bootstrap, 'getAllowedChannels').mockReturnValue([{ kind: 'server', name: 'fixture' }])
  using sent = spyOn(client, 'notification').mockImplementation(() => {
    if (mode === 'throw') throw new Error('Closed channel')
    return Promise.reject(new Error('Offline channel'))
  })
  const decide = ask()
  const id = requestId(sent.mock.calls[0]?.[0])
  await Promise.resolve()
  expect(callbacks.resolve(id, 'deny', 'fixture')).toBe(false)
  expect(decide).not.toHaveBeenCalled()
  expect(queue()).toHaveLength(1)
  queue()[0]?.onReject('Keep this call blocked')
  expect(decide).toHaveBeenCalledTimes(1)
})

test('revoked or relay-only servers receive no approval request', () => {
  const { ask, client, server, queue } = channelSession()
  using allowed = spyOn(bootstrap, 'getAllowedChannels').mockReturnValue([])
  using sent = spyOn(client, 'notification').mockResolvedValue(undefined)
  ask()
  allowed.mockReturnValue([{ kind: 'server', name: 'fixture' }])
  server.capabilities = { experimental: { 'claude/channel': {} } }
  ask()
  expect(sent).not.toHaveBeenCalled()
  expect(queue()).toHaveLength(2)
})

test('short code exhaustion leaves the local prompt and previous denials intact', () => {
  const { ask, callbacks, client, queue } = channelSession()
  using allowed = spyOn(bootstrap, 'getAllowedChannels').mockReturnValue([{ kind: 'server', name: 'fixture' }])
  using sent = spyOn(client, 'notification').mockResolvedValue(undefined)
  const earlier = mock()
  callbacks.onResponse(shortRequestId('shared'), earlier)
  for (let salt = 1; salt < 10; salt++) {
    callbacks.onResponse(shortRequestId(`shared:${salt}`), mock())
  }
  const decide = ask()
  expect(sent).not.toHaveBeenCalled()
  expect(callbacks.resolve(shortRequestId('shared'), 'deny', 'fixture')).toBe(true)
  expect(earlier).toHaveBeenCalledTimes(1)
  expect(decide).not.toHaveBeenCalled()
  expect(queue()).toHaveLength(1)
  queue()[0]?.onReject('Keep this call blocked')
  expect(decide).toHaveBeenCalledTimes(1)
  expect(decide).toHaveBeenCalledWith(expect.objectContaining({
    behavior: 'ask', message: expect.stringContaining('Keep this call blocked'),
  }))
})
