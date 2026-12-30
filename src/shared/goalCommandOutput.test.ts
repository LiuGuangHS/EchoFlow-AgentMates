import { describe, expect, test } from 'bun:test'
import { goalWaitingReason, looksLikeGoalCommandOutput, parseGoalCommandOutput } from './goalCommandOutput.js'

describe('goal command output', () => {
  test('recognizes only standalone goal markers or output from an explicit /goal command', () => {
    const message = 'Goal waiting for teammates: review pending'
    const event = { action: 'status', status: 'waiting_team', message } as const
    expect(parseGoalCommandOutput(`  ${message}\n`)).toEqual(event)
    expect(parseGoalCommandOutput(message, { name: 'goal' })).toEqual(event)
    expect(parseGoalCommandOutput(message, { name: 'cost' })).toBeNull()
    expect(parseGoalCommandOutput('Usage: /goal', { name: 'goal' })).toEqual({ action: 'message', message: 'Usage: /goal' })
    expect(parseGoalCommandOutput('  ', { name: 'goal' })).toBeNull()
    expect(goalWaitingReason(message)).toBe('review pending')
    expect(goalWaitingReason('Goal waiting for teammates: more work is required')).toBe('')
    expect(goalWaitingReason('Goal waiting for teammates:')).toBe('')
    expect(goalWaitingReason('raw reason')).toBe('raw reason')
    expect(goalWaitingReason(undefined)).toBe('')
    for (const output of ['Usage: /goal', 'No active goal. text', 'Goal cleared. later', 'Goal waiting for teammates', 'quoted: ' + message]) {
      expect(looksLikeGoalCommandOutput(output)).toBe(false)
    }
  })

  test('preserves the existing creation, continuation and terminal output shapes', () => {
    const outputs = [
      ['Goal set: ship\ndocs', { action: 'created', status: 'active', objective: 'ship\ndocs' }],
      ['Goal set:', { action: 'created', status: 'active', objective: undefined }],
      ['Goal continuing: check docs', { action: 'status', status: 'continuing' }],
      ['Goal cleared: ship docs', { action: 'cleared' }],
      ['Goal cleared.', { action: 'cleared' }],
      ['Goal marked complete.', { action: 'completed' }],
      ['No active goal.', { action: 'message' }],
    ] as const
    for (const [message, data] of outputs) {
      expect(looksLikeGoalCommandOutput(message)).toBe(true)
      expect(parseGoalCommandOutput(message)).toEqual({ ...data, message })
    }
  })
})
