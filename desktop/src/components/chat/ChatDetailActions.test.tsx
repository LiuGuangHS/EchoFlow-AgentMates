import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { copyTextToClipboard } from '@/lib/clipboard'
import { clearDisclosureMemory } from '@/lib/disclosureMemory'
import { useSettingsStore } from '@/stores/settingsStore'
import { CodeViewer } from '@/components/chat/CodeViewer'
import { DiffViewer } from '@/components/chat/DiffViewer'
import { ToolCallBlock } from '@/components/chat/ToolCallBlock'
import { ToolResultBlock } from '@/components/chat/ToolResultBlock'
import { MessageActionBar } from './MessageActionBar'

vi.mock('@/lib/clipboard', () => ({ copyTextToClipboard: vi.fn(async () => true) }))

const initialLocale = useSettingsStore.getState().locale

afterEach(() => {
  cleanup()
  clearDisclosureMemory()
  vi.clearAllMocks()
  useSettingsStore.setState({ locale: initialLocale })
})

it('copies the full code from a collapsed preview and keeps its toggle local', async () => {
  useSettingsStore.setState({ locale: 'en' })
  const code = 'first\nsecond\nthird'
  render(<CodeViewer code={code} maxLines={1} />)
  const toggle = screen.getByRole('button', { expanded: false })
  expect(toggle).not.toHaveAttribute('data-chat-disclosure')
  fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
  expect(copyTextToClipboard).toHaveBeenCalledWith(code)
  expect(await screen.findByRole('button', { name: 'Copied' })).toBeEnabled()
  fireEvent.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
})

it.each(['src/example.ts', '/项目/源 代码/示例.ts', 'C:\\Work Space\\示例.ts'])(
  'copies the exact diff path %s on both the failed attempt and the retry',
  async (filePath) => {
    useSettingsStore.setState({ locale: 'en' })
    vi.mocked(copyTextToClipboard).mockResolvedValueOnce(false)
    render(<DiffViewer filePath={filePath} oldString="before" newString="after" />)
    const copy = screen.getByRole('button', { name: 'Copy path' })
    await act(async () => { fireEvent.click(copy) })
    expect(copy).toHaveAccessibleName('Copy path')
    fireEvent.click(copy)
    expect(await screen.findByRole('button', { name: 'Copied' })).toBe(copy)
    expect(vi.mocked(copyTextToClipboard).mock.calls).toEqual([[filePath], [filePath]])
  },
)

it('shows a localized failure and retry in place in both the code block and the message bar', async () => {
  useSettingsStore.setState({ locale: 'zh' })
  render(<><CodeViewer code="hello" /><MessageActionBar copyText="message" copyLabel="复制消息" /></>)
  for (const name of ['复制', '复制消息']) {
    const button = screen.getByRole('button', { name })
    const classes = button.className
    vi.mocked(copyTextToClipboard).mockResolvedValueOnce(false)
    await act(async () => { fireEvent.click(button) })
    expect(button).toHaveAccessibleName(name)
    expect(button).toHaveAccessibleDescription('复制失败。')
    expect(button).toHaveAttribute('title', '复制失败。')
    expect(button.querySelector('svg.lucide-circle-alert')).toBeVisible()
    expect(button.className).toBe(classes)
    await act(async () => { fireEvent.click(button) })
    expect(button).toHaveAccessibleName('已复制')
    expect(button.className).toBe(classes)
  }
})

it('shares tool expansion across header, footer and virtual row remounts', () => {
  useSettingsStore.setState({ locale: 'en' })
  const result = <ToolResultBlock content={'x'.repeat(200) + 'tail'} isError disclosureKey="row" />
  const row = render(result)
  const more = screen.getByRole('button', { name: 'Show 4 more characters', expanded: false })
  expect(more).toHaveAttribute('data-chat-disclosure', 'true')
  fireEvent.click(more)
  expect(screen.getByText(/tail$/)).toBeVisible()
  row.unmount()
  render(result)
  const less = screen.getByRole('button', { name: 'Show less', expanded: true })
  fireEvent.click(screen.getByRole('button', { name: /Tool result/, expanded: true }))
  expect(screen.queryByText(/tail$/)).toBeNull()
  expect(less).toHaveAttribute('aria-expanded', 'false')
})

it('collapses a restored tool call on the first click', () => {
  const call = <ToolCallBlock toolName="Bash" input={{ command: 'echo example' }} disclosureKey="call" />
  const row = render(call)
  fireEvent.click(screen.getByRole('button', { expanded: false }))
  row.unmount()
  render(call)
  const header = screen.getByRole('button', { expanded: true })
  fireEvent.click(header)
  expect(header).toHaveAttribute('aria-expanded', 'false')
})
