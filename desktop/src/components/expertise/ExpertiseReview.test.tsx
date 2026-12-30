import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearDisclosureMemory } from '@/lib/disclosureMemory'
import type { ExpertiseTurn } from '@/lib/turnCompletion'
import { useChatStore } from '@/stores/chatStore'
import { useExpertiseStore } from '@/stores/expertiseStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { ExpertiseReview } from './ExpertiseReview'

const expertise = useExpertiseStore.getState()
const locale = useSettingsStore.getState().locale
const turn: ExpertiseTurn = {
  prompt: {
    type: 'user_text', id: 'user', timestamp: 1, content: '不超过 10 字',
    expertise: { version: 1, ids: ['research', 'coding', 'writing', 'data-analysis'] },
  },
  tools: [
    { type: 'tool_use', id: 'read', toolUseId: 'r', timestamp: 2, toolName: 'Read', input: { file_path: '/refs.md' } },
    { type: 'tool_result', id: 'file', toolUseId: 'r', timestamp: 3, content: '17\t10.1038/nature14539', isError: false },
    { type: 'tool_use', id: 'run', toolUseId: 'b', timestamp: 4, toolName: 'Bash', input: { command: 'bun test' } },
    { type: 'tool_result', id: 'result', toolUseId: 'b', timestamp: 5, content: 'failed', isError: true },
  ],
}
const reply = '有效率 **12/40**（35%）。执行了 `bun test`。'
const button = (name: string) => screen.getByRole('button', { name })

beforeEach(() => {
  useSettingsStore.setState({ locale: 'zh' })
  useExpertiseStore.setState({ scope: 1, status: 'ready' })
})

afterEach(() => {
  cleanup()
  clearDisclosureMemory()
  useSettingsStore.setState({ locale })
  useExpertiseStore.setState(expertise, true)
  vi.restoreAllMocks()
})

describe('ExpertiseReview', () => {
  it('keeps material DOIs independent from a combined request to recheck arithmetic, length and command results', () => {
    const queue = vi.spyOn(useChatStore.getState(), 'queueComposerInsertion').mockImplementation(() => {})
    render(<ExpertiseReview sessionId="paper" turn={turn} reply={reply} />)
    const summary = button('待复核 · 比例、篇幅、命令')
    fireEvent.click(summary)
    expect(button('本轮材料中的 DOI · 1 条')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('12/40 = 30%，回答为 35%')).toBeVisible()
    expect(screen.getByText('正文 25 个非空字符，提问上限为 10 个')).toBeVisible()
    expect(screen.getByText('bun test')).toBeVisible()
    expect(screen.getByText('Bash 返回错误')).toBeVisible()
    expect(queue).not.toHaveBeenCalled()
    fireEvent.click(button('起草修订请求'))
    expect(queue).toHaveBeenCalledOnce()
    const [sessionId, insertion] = queue.mock.calls[0]!
    expect(sessionId).toBe('paper')
    expect(insertion.appendParagraph).toBe(true)
    expect(insertion.text).toContain('12/40 = 30%')
    expect(insertion.text).toContain('正文 25 个非空字符')
    expect(insertion.text).toContain('Bash 返回错误')
    expect(insertion.text).not.toContain('bun test')
    fireEvent.click(button('本轮材料中的 DOI · 1 条'))
    expect(button('refs.md:17')).toBeVisible()
    expect(summary).toHaveAttribute('aria-expanded', 'true')
  })

  it('shows only selected checks and offers a revision only for issues', () => {
    const input: ExpertiseTurn = {
      ...turn, prompt: { ...turn.prompt, expertise: { version: 1, ids: ['data-analysis'] } },
    }
    const { rerender } = render(<ExpertiseReview sessionId="a" turn={input} reply="1/4（25%）" />)
    fireEvent.click(button('已核对 · 比例'))
    expect(screen.getByText('1/4 = 25%')).toBeVisible()
    expect(screen.queryByRole('button', { name: '起草修订请求' })).toBeNull()
    expect(screen.queryByText(/DOI/)).toBeNull()
    rerender(<ExpertiseReview sessionId="b" turn={input} reply="1/0（25%）" />)
    const check = button('待复核 · 比例')
    expect(check).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(check)
    expect(screen.getByText(/分母为零/)).toBeVisible()
    rerender(<ExpertiseReview sessionId="b" turn={input} reply="Plain prose." />)
    expect(screen.queryByRole('button')).toBeNull()
  })
})
