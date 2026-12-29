/** Request origin carried through the query loop, retries and prompt snapshots.
 * Only built-in names are included. User-defined agents and styles use "custom".
 */
export type QuerySource =
  | 'repl_main_thread'
  | `repl_main_thread:outputStyle:${string}`
  | 'sdk'
  | 'agent:builtin'
  | `agent:builtin:${string}`
  | 'agent:custom'
  | 'agent:default'
  | 'agent_creation'
  | 'agent_summary'
  | 'auto_dream'
  | 'auto_mode'
  | 'auto_mode_critique'
  | 'away_summary'
  | 'bash_classifier'
  | 'bash_extract_prefix'
  | 'chrome_mcp'
  | 'compact'
  | 'extract_memories'
  | 'feedback'
  | 'generate_session_title'
  | 'hook_agent'
  | 'hook_prompt'
  | 'insights'
  | 'magic_docs'
  | 'marble_origami'
  | 'mcp_datetime_parse'
  | 'memdir_relevance'
  | 'model_validation'
  | 'permission_explainer'
  | 'prompt_optimize'
  | 'prompt_suggestion'
  | 'rename_generate_name'
  | 'session_memory'
  | 'session_search'
  | 'side_question'
  | 'skill_improvement'
  | 'skill_improvement_apply'
  | 'speculation'
  | 'teleport_generate_title'
  | 'tool_use_summary_generation'
  | 'verification_agent'
  | 'web_fetch_apply'
  | 'web_search_tool'
  | 'workflow_agent'

export function isMainConversation(source: QuerySource): boolean {
  return source === 'sdk' || source === 'repl_main_thread' ||
    source.startsWith('repl_main_thread:outputStyle:')
}
