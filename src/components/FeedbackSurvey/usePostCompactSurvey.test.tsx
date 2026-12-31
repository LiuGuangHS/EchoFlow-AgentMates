import '../../../preload.ts'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import { renderTestTerminal } from '../../../tests/fixtures/terminal.js'
import reconciler from '../../ink/reconciler.js'
import * as config from '../../services/analytics/config.js'
import * as gates from '../../services/analytics/growthbook.js'
import * as analytics from '../../services/analytics/index.js'
import * as compact from '../../services/compact/sessionMemoryCompact.js'
import * as policies from '../../services/policyLimits/index.js'
import type { Message } from '../../types/message.js'
import { createCompactBoundaryMessage, createUserMessage } from '../../utils/messages.js'
import * as telemetry from '../../utils/telemetry/events.js'
import { usePostCompactSurvey } from './usePostCompactSurvey.js'

afterEach(() => mock.restore())

type Input = {
  messages: Message[]
  loading?: boolean
  prompt?: boolean
  enabled?: boolean
}

async function survey(enabled?: boolean) {
  const gate = spyOn(gates, 'checkStatsigFeatureGate_CACHED_MAY_BE_STALE').mockReturnValue(true)
  const disabled = spyOn(config, 'isFeedbackSurveyDisabled').mockReturnValue(false)
  const policy = spyOn(policies, 'isPolicyAllowed').mockReturnValue(true)
  spyOn(compact, 'shouldUseSessionMemoryCompaction').mockReturnValue(false)
  spyOn(analytics, 'logEvent').mockImplementation(() => {})
  const events = spyOn(telemetry, 'logOTelEvent').mockResolvedValue()
  spyOn(Math, 'random').mockReturnValue(0)

  let update!: (input: Input) => void
  let current!: ReturnType<typeof usePostCompactSurvey>
  function Probe() {
    const [input, setInput] = React.useState<Input>({ messages: [], enabled })
    update = setInput
    current = usePostCompactSurvey(input.messages, input.loading ?? false, input.prompt, { enabled: input.enabled })
    return null
  }
  const view = renderTestTerminal(<Probe />)
  await setImmediate()
  return {
    ...view, gate, disabled, policy,
    get current() { return current },
    appearances: () => events.mock.calls.filter(([, metadata]) => metadata?.event_type === 'appeared').length,
    async show(messages: Message[], flags: Omit<Input, 'messages'> = {}) {
      reconciler.flushSyncFromReconciler(() => update({ messages, ...flags }))
      reconciler.flushPassiveEffects()
      await setImmediate()
    },
    dismiss() {
      reconciler.flushSyncFromReconciler(() => current.handleSelect('dismissed'))
    },
  }
}

test('post-compact survey waits for a follow-up, loading and active prompts, then samples a boundary once', async () => {
  await using view = await survey()
  const boundary = createCompactBoundaryMessage('auto', 200)
  const messages = [boundary, createUserMessage({ content: 'continue' })]
  expect(view.current).toMatchObject({ state: 'closed', lastResponse: null })
  await view.show([boundary])
  await view.show(messages, { loading: true })
  await view.show(messages, { prompt: true })
  expect(view.appearances()).toBe(0)
  await view.show(messages)
  expect(view.current.state).toBe('open')
  view.dismiss()
  await view.show([...messages])
  await view.show([...messages])
  expect(view.current.state).toBe('closed')
  expect(view.appearances()).toBe(1)
})

test('restoring a previously sampled boundary after another compaction cannot prompt twice', async () => {
  await using view = await survey()
  const a = createCompactBoundaryMessage('manual', 100)
  const b = createCompactBoundaryMessage('auto', 200)
  for (const boundary of [a, b, { ...a }]) {
    await view.show([boundary])
    await view.show([boundary, createUserMessage({ content: 'next' })])
    if (view.current.state === 'open') view.dismiss()
  }
  expect(view.appearances()).toBe(2)
})

test('disabled sessions skip the gate and feedback restrictions block survey events', async () => {
  await using view = await survey(false)
  const boundary = createCompactBoundaryMessage('auto', 100)
  const messages = [boundary, createUserMessage({ content: 'continue' })]
  await view.show([boundary], { enabled: false })
  await view.show(messages, { enabled: false })
  expect(view.gate).not.toHaveBeenCalledWith('tengu_post_compact_survey')
  view.disabled.mockReturnValue(true)
  await view.show([boundary])
  await view.show(messages)
  expect(view.appearances()).toBe(0)
  view.disabled.mockReturnValue(false)
  view.policy.mockReturnValue(false)
  await view.show([boundary])
  await view.show(messages)
  expect(view.current.state).toBe('closed')
  expect(view.appearances()).toBe(0)
})

test('re-enabling the survey checks the gate again before using a pending boundary', async () => {
  await using view = await survey()
  const boundary = createCompactBoundaryMessage('manual', 100)
  await view.show([boundary])
  const messages = [boundary, createUserMessage({ content: 'continue' })]
  await view.show(messages, { enabled: false })
  view.gate.mockReturnValue(false)
  await view.show(messages)
  expect(view.gate).toHaveBeenLastCalledWith('tengu_post_compact_survey')
  expect(view.current.state).toBe('closed')
  expect(view.appearances()).toBe(0)
})
