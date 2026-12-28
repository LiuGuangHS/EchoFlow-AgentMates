import { join } from 'node:path'
import type { MockReply, MockRequest } from './scriptedModel'

export const writePrompt = '请把待办清单写入 tasks.md'
const writeId = 'toolu_mobile_test'

export function matchesMobilePrompt(request: MockRequest, prompt: string): boolean {
  const last = request.messages?.at(-1)
  if (last?.role !== 'user') return false
  if (Array.isArray(last.content) && last.content.some(block => block.type === 'tool_result')) return false
  const blocks = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content ?? []
  // CLI reminders can share a text block with the prompt after OpenAI conversion.
  const texts = blocks
    .filter(block => block.type === 'text')
    .map(block => block.text?.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim())
    .filter(Boolean)
  return texts.at(-1) === prompt
}

export function writeOnce(project: string) {
  let requested = false
  return (request: MockRequest): MockReply => {
    const last = request.messages?.at(-1)
    const result = requested && last?.role === 'user' && Array.isArray(last.content) &&
      last.content.find(block => block.type === 'tool_result' && block.tool_use_id === writeId)
    if (!requested && request.tools?.some(tool => tool.name === 'Write') && matchesMobilePrompt(request, writePrompt)) {
      requested = true
      return {
        kind: 'message', stopReason: 'tool_use',
        content: [{
          type: 'tool_use', id: writeId, name: 'Write',
          input: {
            file_path: join(project, 'tasks.md'),
            content: '# 待办清单\n\n- [ ] 确认本机运行\n',
          },
        }],
      }
    }
    const text = result ? (result.is_error ? '已拒绝写入。' : '已写入 tasks.md。') : '本机写入测试'
    return { kind: 'message', stopReason: 'end_turn', content: [{ type: 'text', text }] }
  }
}
