import { expect, expectTypeOf, test } from 'bun:test'
import { isValidResponseInput } from './FeedbackSurveyView.js'
import type { TranscriptShareResponse } from './TranscriptSharePrompt.js'
import type { useFeedbackSurvey } from './useFeedbackSurvey.js'
import type { FeedbackSurveyResponse, FeedbackSurveyType } from './utils.js'

test('feedback ratings and transcript consent use separate responses', () => {
  expect(['0', '1', '2', '3', '4', '10', 'yes'].filter(isValidResponseInput))
    .toEqual(['0', '1', '2', '3'])
  type Survey = ReturnType<typeof useFeedbackSurvey>
  expectTypeOf<Survey['handleSelect']>().toEqualTypeOf<
    (response: 'dismissed' | 'bad' | 'fine' | 'good') => boolean
  >()
  expectTypeOf<Extract<FeedbackSurveyResponse, TranscriptShareResponse>>().toBeNever()
  expectTypeOf<FeedbackSurveyType>().toEqualTypeOf<'session' | 'memory' | 'post_compact'>()
})
