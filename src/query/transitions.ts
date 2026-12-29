/** Returned by query() once its message stream ends. */
export type Terminal =
  | { reason: 'completed' }
  | { reason: 'aborted_streaming' }
  | { reason: 'aborted_tools' }
  | { reason: 'blocking_limit' }
  | { reason: 'rapid_refill_breaker' }
  | { reason: 'prompt_too_long' }
  | { reason: 'image_error' }
  | { reason: 'model_error'; error: unknown }
  | { reason: 'stop_hook_prevented' }
  | { reason: 'hook_stopped' }
  // The same next-turn count is exposed in the max_turns_reached attachment.
  | { reason: 'max_turns'; turnCount: number }

/** Carried into the next loop iteration. Only next_turn advances turnCount. */
export type Continue =
  | { reason: 'next_turn' }
  | { reason: 'collapse_drain_retry'; committed: number }
  | { reason: 'reactive_compact_retry' }
  | { reason: 'max_output_tokens_escalate' }
  | { reason: 'max_output_tokens_recovery'; attempt: number }
  | { reason: 'stop_hook_blocking' }
  | { reason: 'token_budget_continuation' }
