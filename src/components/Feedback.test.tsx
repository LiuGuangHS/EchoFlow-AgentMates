import '../../preload.ts'
import { expect, spyOn, test } from 'bun:test'
import React from 'react'
import { renderTestTerminal } from '../../tests/fixtures/terminal.js'
import * as memory from '../memdir/paths.js'
import * as surveyConfig from '../services/analytics/config.js'
import * as gates from '../services/analytics/growthbook.js'
import * as analytics from '../services/analytics/index.js'
import * as policy from '../services/policyLimits/index.js'
import * as config from '../utils/config.js'
import * as detection from '../utils/memoryFileDetection.js'
import { createAssistantMessage } from '../utils/messages.js'
import { withTimeout } from '../utils/sleep.js'
import * as events from '../utils/telemetry/events.js'
import { createGitHubIssueUrl } from './Feedback.js'
import * as transcript from './FeedbackSurvey/submitTranscriptShare.js'
import { useMemorySurvey } from './FeedbackSurvey/useMemorySurvey.js'
import type { FeedbackSurveyResponse } from './FeedbackSurvey/utils.js'

test('feedback builds the public issue URL with the original labels and encoded description', () => {
  const url = new URL(createGitHubIssueUrl('fixture', 'Rewind & edit', 'Note #2 + details', []))
  expect(url.origin).toBe('https://github.com')
  expect(url.pathname).toBe('/anthropics/claude-code/issues/new')
  expect(url.searchParams.get('title')).toBe('Rewind & edit')
  expect(url.searchParams.get('labels')).toBe('user-reported,bug')
  expect(url.searchParams.get('body')).toContain('Note #2 + details')
})

const answers: FeedbackSurveyResponse[] = ['good', 'bad']
test.each(answers)('a %s memory survey response goes straight to thanks without sharing', async answer => {
  using gate = spyOn(gates, 'getFeatureValue_CACHED_MAY_BE_STALE').mockReturnValue(true)
  using enabled = spyOn(memory, 'isAutoMemoryEnabled').mockReturnValue(true)
  using read = spyOn(detection, 'isAutoManagedMemoryFile').mockReturnValue(true)
  using survey = spyOn(surveyConfig, 'isFeedbackSurveyDisabled').mockReturnValue(false)
  using allowed = spyOn(policy, 'isPolicyAllowed').mockReturnValue(true)
  using preferences = spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  using log = spyOn(analytics, 'logEvent').mockImplementation(() => {})
  using telemetry = spyOn(events, 'logOTelEvent').mockResolvedValue(undefined)
  using share = spyOn(transcript, 'submitTranscriptShare').mockRejectedValue(new Error('unexpected sharing'))
  using sample = spyOn(Math, 'random').mockReturnValue(0.1)
  const messages = [
    createAssistantMessage({ content: [{
      type: 'tool_use', id: 'read-memory', name: 'Read', caller: { type: 'direct' },
      input: { file_path: '/fixture/MEMORY.md' },
    }] }),
    createAssistantMessage({ content: 'I found the note in memory.' }),
  ]
  const states: string[] = []
  const answered = Promise.withResolvers<void>()
  function Survey() {
    const { state, lastResponse, handleSelect } = useMemorySurvey(messages, false)
    React.useEffect(() => {
      states.push(state + ':' + lastResponse)
      if (state === 'open') handleSelect(answer)
      if (state === 'thanks' || state === 'transcript_prompt') answered.resolve()
    }, [state, lastResponse, handleSelect])
    return null
  }

  using timers = spyOn(globalThis, 'setTimeout')
  try {
    await using app = renderTestTerminal(<Survey />)
    await withTimeout(answered.promise, 1000, 'Memory survey did not process a response')
    expect(states).toEqual(['closed:null', 'open:null', 'thanks:' + answer])
    expect(share).not.toHaveBeenCalled()
  } finally {
    for (const [i, [, delay]] of timers.mock.calls.entries()) {
      const timer = timers.mock.results[i]
      if (delay === 3000 && timer?.type === 'return') clearTimeout(timer.value)
    }
  }
})
