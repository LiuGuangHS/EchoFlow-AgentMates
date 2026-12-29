import type { TaskType } from '../Task.js'
import type { AgentId } from './ids.js'
import type {
  AssistantMessage,
  NormalizedAssistantMessage,
  NormalizedUserMessage,
} from './message.js'

export type { WorkflowProgressEvent as SdkWorkflowProgress } from '../utils/workflows/types.js'

type ShellOutput = {
  output: string
  fullOutput: string
  elapsedTimeSeconds: number
  totalLines: number
  taskId?: string
  timeoutMs?: number
}

export type BashProgress = ShellOutput & {
  type: 'bash_progress'
  totalBytes?: number
}

export type PowerShellProgress = ShellOutput & {
  type: 'powershell_progress'
  totalBytes: number
}

export type ShellProgress = BashProgress | PowerShellProgress

export type AgentToolProgress = {
  type: 'agent_progress'
  // Forked slash commands can forward a whole assistant turn.
  message: AssistantMessage | NormalizedUserMessage
  agentId: AgentId
  prompt: string
}

export type SkillToolProgress = {
  type: 'skill_progress'
  message: NormalizedAssistantMessage | NormalizedUserMessage
  agentId: AgentId
  prompt: string
}

type MCPToolStatus = {
  progress?: never
  total?: never
  progressMessage?: never
} & (
  | { status: 'started' }
  | { status: 'completed' | 'failed'; elapsedTimeMs: number }
)

export type MCPProgress = {
  type: 'mcp_progress'
  serverName: string
  toolName: string
} & (
  | MCPToolStatus
  | {
      status: 'progress'
      progress: number
      total?: number
      progressMessage?: string
    }
)

export type WebSearchProgress =
  | { type: 'query_update'; query: string }
  | { type: 'search_results_received'; query: string; resultCount: number }

export type TaskOutputProgress = {
  type: 'waiting_for_task'
  taskDescription: string
  taskType: TaskType
}

export type REPLToolProgress = {
  type: 'repl_tool_call'
  phase: 'start'
  toolName: string
  toolInput: Record<string, unknown>
}

export type ToolProgressData =
  | ShellProgress
  | AgentToolProgress
  | SkillToolProgress
  | MCPProgress
  | WebSearchProgress
  | TaskOutputProgress
  | REPLToolProgress
