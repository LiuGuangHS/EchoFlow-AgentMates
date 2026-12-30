import { join } from 'node:path'

export const workflowScript = (name: string, description = name) =>
  'export const meta = ' + JSON.stringify({ name, description }) + '\nreturn 1\n'

export const phoneWorkflowScript = workflowScript('my-audit', 'Audit the routes')

// Pair the actual tool call, launch result and root SDK notification on disk.
export function phoneWorkflowRecording(
  dir: string, sessionId: string, cwd: string, runId: string, taskId: string, toolUseId = 'tool-1',
) {
  const scriptPath = join(dir, 'workflows', 'my-audit.' + runId + '.js')
  const transcriptDir = join(dir, 'subagents', 'workflows', runId)
  const uuid = crypto.randomUUID()
  const tool = { type: 'tool_use', id: toolUseId, name: 'Workflow', input: { script: phoneWorkflowScript } }
  const assistant = {
    type: 'assistant', uuid, sessionId, cwd, message: { role: 'assistant', content: [tool] },
  }
  const toolUseResult = {
    status: 'async_launched', taskType: 'local_workflow', workflowName: 'my-audit',
    taskId, runId, scriptPath, transcriptDir, summary: 'Audit the routes',
  }
  const result = {
    type: 'user', sessionId, cwd, sourceToolAssistantUUID: uuid, toolUseResult,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: JSON.stringify(toolUseResult) }] },
  }
  const terminal = {
    type: 'agentmates-task-notification', isMeta: true,
    taskNotification: { taskId, workflowRunId: runId, toolUseId, status: 'completed', result: 'report' },
  }
  return { scriptPath, source: phoneWorkflowScript, tool, assistant, result, terminal }
}
