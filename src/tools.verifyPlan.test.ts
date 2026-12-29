import { expect, test } from 'bun:test'
import { getEmptyToolPermissionContext } from './Tool.js'
import { getAllBaseTools, getTools } from './tools.js'
import { createAttachmentMessage } from './utils/attachments.js'
import {
  createUserMessage,
  normalizeAttachmentForAPI,
  normalizeMessagesForAPI,
} from './utils/messages.js'
import { isAutoModeAllowlistedTool } from './utils/permissions/classifierDecision.js'

test('replaying a legacy verification reminder preserves history and omits the unavailable call', () => {
  const reminder = createAttachmentMessage({ type: 'verify_plan_reminder' })
  const history = [reminder, createUserMessage({ content: 'continue' })]
  const original = structuredClone(history)
  const tools = getTools(getEmptyToolPermissionContext())

  const request = normalizeMessagesForAPI(history, tools)
  expect(request.map(item => item.message.content)).toEqual(['continue'])
  expect(normalizeAttachmentForAPI(reminder.attachment)).toEqual([])
  expect(history).toEqual(original)
})

test('the missing verification tool is excluded from registration and auto approval', () => {
  const names = getAllBaseTools().map(tool => tool.name)
  expect(names).not.toContain('VerifyPlanExecution')
  expect(isAutoModeAllowlistedTool('VerifyPlanExecution')).toBe(false)
  expect(names).toContain('Read')
  expect(isAutoModeAllowlistedTool('Read')).toBe(true)
  expect(names).toContain('Write')
  expect(isAutoModeAllowlistedTool('Write')).toBe(false)
})
