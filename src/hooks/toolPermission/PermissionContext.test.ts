import { expect, mock, test } from 'bun:test'
import { createToolUseContext, permissionTool } from '../../../tests/fixtures/toolUseContext.js'
import type { ToolUseConfirm } from '../../components/permissions/PermissionRequest.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { createAssistantMessage } from '../../utils/messages.js'
import { handleInteractivePermission } from './handlers/interactiveHandler.js'
import { createPermissionContext, createPermissionQueueOps } from './PermissionContext.js'

function pendingApprovals() {
  const input = { path: 'fixture' }
  const tool = permissionTool({ permissionDecision: { behavior: 'allow', updatedInput: input } })
  const context = createToolUseContext(getDefaultAppState(), {
    tools: [tool], isNonInteractiveSession: false,
  })
  const block = {
    type: 'tool_use', id: 'shared', name: tool.name, input, caller: { type: 'direct' },
  } as const
  const owner = createAssistantMessage({ content: [block, { ...block }] })
  let queue: ToolUseConfirm[] = []
  const ops = createPermissionQueueOps(update => {
    queue = typeof update === 'function' ? update(queue) : update
  })
  function request() {
    const ctx = createPermissionContext(tool, input, context, owner, block.id, () => {}, ops)
    const decide = mock()
    handleInteractivePermission({
      ctx,
      description: 'Confirm this call',
      result: { behavior: 'ask', message: 'Confirm' },
      awaitAutomatedChecksBeforeDialog: true,
    }, decide)
    const item = queue.at(-1)
    if (!item?.recheckPermission) throw new Error('Expected a local approval')
    return { ctx, item, decide, recheck: item.recheckPermission }
  }
  return { first: request(), second: request(), request, queue: () => queue, ops, owner }
}

test('classifier updates follow one approval across copies with the same message and tool ID', () => {
  const { first, second, queue } = pendingApprovals()
  first.ctx.updateQueueItem({ classifierCheckInProgress: true })
  expect(queue()[0]?.classifierCheckInProgress).toBe(true)
  expect(queue()[1]).toBe(second.item)
  first.ctx.updateQueueItem({ classifierCheckInProgress: false, classifierAutoApproved: true })
  expect(queue()[0]?.classifierAutoApproved).toBe(true)
  expect(queue()[0]?.classifierCheckInProgress).toBe(false)
  expect(queue()[1]).toBe(second.item)
  first.ctx.removeFromQueue()
  expect(queue()).toHaveLength(1)
  expect(queue()[0]).toBe(second.item)
})

test('rechecking one same-ID approval leaves its sibling and later requests independently decidable', async () => {
  const { first, second, request, queue } = pendingApprovals()
  await first.recheck()
  expect(first.decide).toHaveBeenCalledTimes(1)
  expect(first.decide).toHaveBeenCalledWith({
    behavior: 'allow', updatedInput: first.item.input, userModified: false,
  })
  expect(queue()).toHaveLength(1)
  expect(queue()[0]).toBe(second.item)
  const replacement = request()
  first.item.onAbort()
  first.ctx.updateQueueItem({ classifierAutoApproved: true })
  first.ctx.removeFromQueue()
  expect(first.decide).toHaveBeenCalledTimes(1)
  expect(queue()[0]).toBe(second.item)
  expect(queue()[1]).toBe(replacement.item)
  second.item.onReject('Keep this request blocked')
  await second.item.onAllow(second.item.input, [])
  expect(second.decide).toHaveBeenCalledTimes(1)
  expect(second.decide).toHaveBeenCalledWith(expect.objectContaining({
    behavior: 'ask', message: expect.stringContaining('Keep this request blocked'),
  }))
  expect(replacement.decide).not.toHaveBeenCalled()
  expect(replacement.ctx.toolUseContext.abortController.signal.aborted).toBe(false)
})

test('legacy queue operations require a unique local prompt for the owner and ID', () => {
  const { first, second, queue, ops, owner } = pendingApprovals()
  ops.update('shared', owner, { classifierAutoApproved: true })
  ops.remove('shared', owner)
  expect(queue()[0]).toBe(first.item)
  expect(queue()[1]).toBe(second.item)
  second.ctx.removeFromQueue()
  ops.update('shared', owner, { classifierAutoApproved: true })
  expect(queue()[0]?.classifierAutoApproved).toBe(true)
  ops.remove('shared', owner)
  expect(queue()).toEqual([])
})
