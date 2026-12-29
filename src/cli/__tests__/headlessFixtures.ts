import type { LocalAgentTaskState } from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import type { __runHeadlessStreamingForTests } from '../print.js'

export const streamJsonOptions = {
  outputFormat: 'stream-json',
  verbose: undefined,
  jsonSchema: undefined,
  permissionPromptToolName: undefined,
  allowedTools: undefined,
  thinkingConfig: undefined,
  maxTurns: undefined,
  maxBudgetUsd: undefined,
  taskBudget: undefined,
  systemPrompt: undefined,
  appendSystemPrompt: undefined,
  userSpecifiedModel: undefined,
  fallbackModel: undefined,
} satisfies Parameters<typeof __runHeadlessStreamingForTests>[10]

export async function unexpectedToolCall(): Promise<never> {
  throw new Error('A headless control request must not invoke a tool')
}

export function runningAgentTask(agentId: string): LocalAgentTaskState {
  return {
    id: agentId,
    agentId,
    type: 'local_agent',
    status: 'running',
    description: 'Review the requested changes',
    prompt: 'Review the requested changes',
    agentType: 'general-purpose',
    startTime: 1,
    outputFile: `${agentId}.output`,
    outputOffset: 0,
    notified: false,
    retrieved: false,
    lastReportedToolCount: 0,
    lastReportedTokenCount: 0,
    isBackgrounded: true,
    pendingMessages: [],
    retain: false,
    diskLoaded: false,
  }
}
