import type { ComponentProps } from 'react'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ExpertisePreferences } from '../../../../src/shared/expertise'
import { sessionsApi } from '@/api/sessions'
import { Modal } from '@/components/ui/Modal'
import { en } from '@/i18n/locales/en'
import { jp } from '@/i18n/locales/jp'
import { kr } from '@/i18n/locales/kr'
import { zh } from '@/i18n/locales/zh'
import { zh as zhTW } from '@/i18n/locales/zh-TW'
import { createDefaultSessionState, useChatStore } from '@/stores/chatStore'
import { connectExpertise, useExpertiseStore } from '@/stores/expertiseStore'
import { useSessionCliRuntimeStore } from '@/stores/sessionCliRuntimeStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { ExpertiseSelector } from './ExpertiseSelector'
import { useComposerExpertise } from './useComposerExpertise'

type Props = ComponentProps<typeof ExpertiseSelector>
const preferences: ExpertisePreferences = {
  revision: 1,
  defaults: ['writing'],
  projects: {},
  presets: [{ name: '文献综述', ids: ['research', 'writing'] }],
}
const originalLocale = useSettingsStore.getState().locale

beforeEach(() => {
  useSettingsStore.setState({ locale: 'zh' })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useChatStore.setState({ sessions: {} })
  useExpertiseStore.setState(useExpertiseStore.getInitialState(), true)
  useSessionCliRuntimeStore.setState(useSessionCliRuntimeStore.getInitialState(), true)
  useSettingsStore.setState({ locale: originalLocale })
})

function mount(overrides: Partial<Props> = {}) {
  const onChange = vi.fn<Props['onChange']>()
  const onUpdate = vi.fn<Props['onUpdate']>().mockResolvedValue(undefined)
  let props: Props = { value: [], onChange, onUpdate, preferences, ...overrides }
  const view = render(<ExpertiseSelector {...props} />)
  const trigger = screen.getByRole('button')
  return {
    trigger,
    onChange,
    onUpdate,
    rerender(changes: Partial<Props>) {
      props = { ...props, ...changes }
      view.rerender(<ExpertiseSelector {...props} />)
    },
  }
}

const button = (name: string) => screen.getByRole('button', { name })
const checkbox = (name: string) => screen.getByRole('checkbox', { name })

function SessionControl({ sessionId }: { sessionId: string }) {
  return useComposerExpertise({ enabled: true, compact: false, disabled: false, sessionId }).control
}

it('drops a scheduled session read when the desktop connection changes before dispatch', async () => {
  const get = vi.spyOn(sessionsApi, 'getExpertise').mockResolvedValue({ expertise: { version: 1, ids: [] } })
  useExpertiseStore.setState({ status: 'ready', preferences })
  render(<SessionControl sessionId="old" />)
  await act(async () => { await connectExpertise() })
  expect(get).not.toHaveBeenCalled()
})

it('ignores a selection from the previous connection before the open menu unmounts', async () => {
  vi.spyOn(sessionsApi, 'getExpertise').mockResolvedValue({ expertise: { version: 1, ids: ['research'] } })
  const save = vi.spyOn(sessionsApi, 'updateExpertise').mockRejectedValue(new Error('unexpected session write'))
  useExpertiseStore.setState({ status: 'ready', preferences })
  render(<SessionControl sessionId="previous" />)
  fireEvent.click(await screen.findByRole('button', { name: '专长：科研' }))
  const coding = await screen.findByRole('checkbox', { name: '编程' })
  await act(async () => {
    void connectExpertise()
    fireEvent.click(coding)
  })
  expect(save).not.toHaveBeenCalled()
})

it('edits a restored selection for one message without persisting it on the session', async () => {
  const sessionId = 'restored-edit'
  const get = vi.spyOn(sessionsApi, 'getExpertise').mockResolvedValue({ expertise: { version: 1, ids: ['writing'] } })
  const save = vi.spyOn(sessionsApi, 'updateExpertise').mockRejectedValue(new Error('unexpected session write'))
  useExpertiseStore.setState({ status: 'ready', preferences })
  useChatStore.setState({
    sessions: { [sessionId]: { ...createDefaultSessionState(), composerExpertise: { version: 1, ids: [] } } },
  })
  render(<SessionControl sessionId={sessionId} />)
  await waitFor(() => expect(button('仅本条：通用')).toBeEnabled())
  fireEvent.click(button('仅本条：通用'))
  fireEvent.click(await screen.findByRole('checkbox', { name: '编程' }))
  expect(useChatStore.getState().sessions[sessionId]?.composerExpertise).toEqual({ version: 1, ids: ['coding'] })
  expect(button('仅本条：编程')).toBeEnabled()
  act(() => useChatStore.getState().setComposerExpertise(sessionId))
  expect(button('专长：专业写作')).toBeEnabled()
  expect(get).toHaveBeenCalledExactlyOnceWith(sessionId)
  expect(save).not.toHaveBeenCalled()
})

it('waits for an installed CLI to switch to bundled before reading or sending with session expertise', async () => {
  const sessionId = 'switch-runtime'
  const get = vi.spyOn(sessionsApi, 'getExpertise').mockResolvedValue({ expertise: { version: 1, ids: ['coding'] } })
  useExpertiseStore.setState({ status: 'ready', preferences })
  useSessionCliRuntimeStore.setState({ defaultRuntime: 'installed' })
  const runtime = useSessionCliRuntimeStore.getState()
  const { result } = renderHook(() => useComposerExpertise({ enabled: true, compact: false, disabled: false, sessionId }))
  expect(result.current).toMatchObject({ control: null, blocked: false, selection: undefined })

  act(() => runtime.request(sessionId, 'bundled'))
  expect(result.current).toMatchObject({ control: null, blocked: true, selection: undefined })
  expect(get).not.toHaveBeenCalled()
  act(() => runtime.fail(sessionId))
  expect(result.current.blocked).toBe(false)
  expect(get).not.toHaveBeenCalled()

  act(() => runtime.request(sessionId, 'bundled'))
  act(() => runtime.apply(sessionId, 'bundled'))
  expect(result.current.blocked).toBe(true)
  await waitFor(() => expect(result.current.blocked).toBe(false))
  expect(result.current.selection).toEqual({ version: 1, ids: ['coding'] })
  expect(get).toHaveBeenCalledExactlyOnceWith(sessionId)
})

describe('ExpertiseSelector', () => {
  it('reports each turn selection immediately and reflects only the controlled value', async () => {
    const { trigger, onChange, onUpdate, rerender } = mount()
    expect(trigger).toHaveAccessibleName('专长：通用')
    expect(trigger).toHaveTextContent('专长')
    fireEvent.click(trigger)
    await waitFor(() => expect(screen.getByRole('dialog', { name: '专长' })).toBeVisible())
    expect(screen.getAllByRole('checkbox')).toHaveLength(4)
    expect(checkbox('科研')).toHaveAccessibleDescription('追溯文献出处，核对 DOI 和链接')
    expect(checkbox('编程')).toHaveAccessibleDescription('调试代码，核对命令执行记录')
    expect(checkbox('数据分析')).toHaveAccessibleDescription('分析数据，重算回答中的比例')
    expect(checkbox('专业写作')).toHaveAccessibleDescription('润色文稿，对照篇幅上限')
    expect(button('恢复通用')).toBeDisabled()
    fireEvent.click(checkbox('科研'))
    expect(onChange).toHaveBeenLastCalledWith(['research'])
    expect(checkbox('科研')).not.toBeChecked()
    rerender({ value: ['research'] })
    expect(checkbox('科研')).toBeChecked()
    fireEvent.click(checkbox('编程'))
    expect(onChange).toHaveBeenLastCalledWith(['research', 'coding'])
    rerender({ value: ['research', 'coding', 'writing'] })
    expect(trigger).toHaveTextContent('科研 +2')
    expect(trigger).toHaveAccessibleName('专长：科研、编程、专业写作')
    fireEvent.click(checkbox('编程'))
    expect(onChange).toHaveBeenLastCalledWith(['research', 'writing'])
    rerender({ value: ['writing', 'research'] })
    expect(trigger).toHaveTextContent('文献综述')
    expect(trigger).toHaveAttribute('title', '专长：专业写作、科研')
    fireEvent.click(button('恢复通用'))
    expect(onChange).toHaveBeenLastCalledWith([])
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('uses a count in compact mode, focuses a selected item, and closes when disabled', async () => {
    const { trigger, rerender } = mount({ compact: true })
    expect(trigger).toHaveAccessibleName('专长：通用')
    expect(trigger).toHaveTextContent(/^$/)
    rerender({ value: ['coding', 'writing'] })
    expect(trigger).toHaveTextContent(/^2$/)
    expect(trigger).toHaveAccessibleName('专长：编程、专业写作')
    fireEvent.click(trigger)
    await waitFor(() => expect(checkbox('编程')).toHaveFocus())
    rerender({ disabled: true })
    expect(button('专长：编程、专业写作')).toBeDisabled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('returns focus to the toolbar after Escape without closing its containing dialog', async () => {
    const close = vi.fn()
    render(
      <Modal open onClose={close}>
        <ExpertiseSelector value={[]} onChange={vi.fn()} onUpdate={vi.fn()} />
      </Modal>,
    )
    const trigger = button('专长：通用')
    fireEvent.click(trigger)
    await waitFor(() => expect(checkbox('科研')).toHaveFocus())
    fireEvent.keyDown(checkbox('科研'), { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(close).not.toHaveBeenCalled()
  })

  it('keeps the built-in combination usable without preferences and exposes no writes', () => {
    const { trigger, onChange, onUpdate } = mount({ preferences: undefined, projectKey: '/work' })
    fireEvent.click(trigger)
    expect(screen.queryByRole('button', { name: '新会话默认专长' })).not.toBeInTheDocument()
    fireEvent.click(button('组合预设'))
    expect(screen.queryByRole('button', { name: '保存为预设' })).not.toBeInTheDocument()
    expect(button('论文复现')).toHaveAccessibleDescription('科研、编程、数据分析')
    fireEvent.click(button('论文复现'))
    expect(onChange).toHaveBeenCalledWith(['research', 'coding', 'data-analysis'])
    expect(screen.getByRole('heading', { name: '专长' })).toHaveFocus()
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('keeps IME selection inside the preset editor and saves only the committed name', async () => {
    const close = vi.fn()
    const update = vi.fn<Props['onUpdate']>().mockResolvedValue(undefined)
    render(
      <Modal open onClose={close}>
        <ExpertiseSelector value={['research']} onChange={vi.fn()} onUpdate={update} preferences={preferences} />
      </Modal>,
    )
    const trigger = button('专长：科研')
    fireEvent.click(trigger)
    fireEvent.click(button('组合预设'))
    fireEvent.click(button('保存为预设'))
    const name = screen.getByRole('textbox', { name: '预设名称' })
    fireEvent.compositionStart(name)
    fireEvent.change(name, { target: { value: '资料核对' } })
    fireEvent.keyDown(name, { key: 'Escape' })
    fireEvent.keyDown(name, { key: 'Enter', keyCode: 229 })
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(close).not.toHaveBeenCalled()
    fireEvent.submit(name.closest('form')!)
    expect(update).not.toHaveBeenCalled()
    expect(name).toHaveValue('资料核对')
    fireEvent.compositionEnd(name)
    fireEvent.keyDown(name, { key: 'Escape', keyCode: 229 })
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    await act(async () => { fireEvent.submit(name.closest('form')!) })
    expect(update).toHaveBeenCalledExactlyOnceWith({ type: 'savePreset', preset: { name: '资料核对', ids: ['research'] } })
    expect(screen.queryByRole('textbox', { name: '预设名称' })).toBeNull()
    expect(close).not.toHaveBeenCalled()
  })

  it('restores the failed draft on reopen and discards it when the user goes back', async () => {
    const { trigger, onUpdate } = mount({ value: ['research'] })
    fireEvent.click(trigger)
    fireEvent.click(button('组合预设'))
    fireEvent.click(button('保存为预设'))
    const input = screen.getByRole('textbox', { name: '预设名称' })
    fireEvent.change(input, { target: { value: '实验设计' } })
    fireEvent.click(checkbox('数据分析'))
    onUpdate.mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(button('保存'))
    expect(await screen.findByRole('alert')).toHaveTextContent('保存专长偏好失败，请重试')
    fireEvent.keyDown(input, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
    fireEvent.click(trigger)
    expect(screen.getByRole('textbox', { name: '预设名称' })).toHaveValue('实验设计')
    expect(checkbox('数据分析')).toBeChecked()
    fireEvent.click(button('返回'))
    fireEvent.click(button('保存为预设'))
    expect(screen.getByRole('textbox', { name: '预设名称' })).toHaveValue('')
    expect(checkbox('数据分析')).not.toBeChecked()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(onUpdate).toHaveBeenCalledTimes(1)
  })

  it('validates a named preset, keeps the draft after a conflict and prevents concurrent saves', async () => {
    const { trigger, onUpdate, onChange, rerender } = mount({ value: ['coding'] })
    fireEvent.click(trigger)
    fireEvent.click(button('组合预设'))
    fireEvent.click(button('保存为预设'))
    const input = screen.getByRole('textbox', { name: '预设名称' })
    expect(input).toHaveFocus()
    expect(checkbox('编程')).toBeChecked()
    fireEvent.change(input, { target: { value: '  ' } })
    expect(button('保存')).toBeDisabled()
    fireEvent.change(input, { target: { value: '🧪'.repeat(48) } })
    expect(button('保存')).toBeEnabled()
    fireEvent.change(input, { target: { value: '🧪'.repeat(49) } })
    expect(input).toHaveAccessibleDescription('预设名称最多为 48 个字符')
    expect(button('保存')).toBeDisabled()
    fireEvent.change(input, { target: { value: '论文复现' } })
    expect(input).toHaveAccessibleDescription('该预设名称已被使用')
    expect(button('保存')).toBeDisabled()
    fireEvent.change(input, { target: { value: ' 文献综述 ' } })
    expect(input).toHaveAccessibleDescription('该预设名称已被使用')
    expect(button('保存')).toBeDisabled()
    fireEvent.change(input, { target: { value: '  代码报告  ' } })
    fireEvent.click(checkbox('编程'))
    expect(button('保存')).toBeDisabled()
    expect(screen.getByText('请至少选择一项专长')).toBeInTheDocument()
    fireEvent.click(checkbox('编程'))
    fireEvent.click(checkbox('专业写作'))
    onUpdate.mockRejectedValueOnce({ status: 409 })
    fireEvent.click(button('保存'))
    const conflict = await screen.findByRole('alert')
    expect(conflict).toHaveTextContent('偏好已在其他窗口更新，已刷新，请重试')
    expect(input).toHaveAccessibleDescription(conflict.textContent!)
    rerender({ preferences: { ...preferences, revision: 2 } })
    expect(input).toHaveValue('  代码报告  ')
    expect(checkbox('专业写作')).toBeChecked()
    let finish!: () => void
    onUpdate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    fireEvent.click(button('保存'))
    expect(input).toBeDisabled()
    expect(button('保存')).toBeDisabled()
    expect(button('返回')).toBeDisabled()
    expect(onUpdate).toHaveBeenCalledTimes(2)
    expect(onUpdate).toHaveBeenLastCalledWith({ type: 'savePreset', preset: { name: '代码报告', ids: ['coding', 'writing'] } })
    await act(async () => finish())
    expect(screen.getByRole('dialog', { name: '组合预设' })).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('applies a personal preset, edits its membership separately, and confirms deletion', async () => {
    const { trigger, onChange, onUpdate } = mount()
    fireEvent.click(trigger)
    fireEvent.click(button('组合预设'))
    fireEvent.click(button('文献综述'))
    expect(onChange).toHaveBeenCalledWith(['research', 'writing'])
    fireEvent.click(button('组合预设'))
    fireEvent.click(button('编辑「文献综述」'))
    expect(checkbox('专业写作')).toBeChecked()
    fireEvent.click(checkbox('数据分析'))
    fireEvent.click(button('保存'))
    expect(onUpdate).toHaveBeenCalledWith({
      type: 'savePreset', preset: { name: '文献综述', ids: ['research', 'writing', 'data-analysis'] },
    })
    fireEvent.click(await screen.findByRole('button', { name: '编辑「文献综述」' }))
    fireEvent.click(button('删除预设'))
    fireEvent.click(button('取消'))
    expect(onUpdate).toHaveBeenCalledTimes(1)
    fireEvent.click(button('删除预设'))
    expect(screen.getByRole('dialog', { name: '删除预设「文献综述」？' })).toBeVisible()
    onUpdate.mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(button('删除'))
    expect(await screen.findByRole('alert')).toHaveTextContent('保存专长偏好失败，请重试')
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('保存专长偏好失败，请重试')
    fireEvent.click(button('删除'))
    await screen.findByRole('button', { name: '保存为预设' })
    expect(onUpdate).toHaveBeenLastCalledWith({ type: 'deletePreset', name: '文献综述' })
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('distinguishes explicit general assistance from inheriting the global default', async () => {
    const projectKey = 'c:/代码 space/repo'
    const { trigger, onUpdate, onChange, rerender } = mount({ projectKey })
    fireEvent.click(trigger)
    fireEvent.click(button('新会话默认专长'))
    await waitFor(() => expect(screen.getByText('跟随全局默认')).toBeVisible())
    await act(async () => { fireEvent.click(button('设为项目默认')) })
    expect(onUpdate).toHaveBeenLastCalledWith({ type: 'project', projectKey, ids: [] })
    rerender({ preferences: { ...preferences, projects: { [projectKey]: [] } } })
    expect(button('设为项目默认')).toBeDisabled()
    await act(async () => { fireEvent.click(button('撤销项目默认')) })
    expect(onUpdate).toHaveBeenLastCalledWith({ type: 'project', projectKey, ids: null })
    rerender({ projectKey: undefined })
    expect(screen.queryByRole('button', { name: '设为项目默认' })).not.toBeInTheDocument()
    await act(async () => { fireEvent.click(button('设为全局默认')) })
    expect(onUpdate).toHaveBeenLastCalledWith({ type: 'defaults', ids: [] })
    rerender({ value: ['data-analysis', 'writing'], projectKey: '  ' })
    expect(screen.queryByRole('button', { name: '设为项目默认' })).not.toBeInTheDocument()
    await act(async () => { fireEvent.click(button('设为全局默认')) })
    expect(onUpdate).toHaveBeenLastCalledWith({ type: 'defaults', ids: ['data-analysis', 'writing'] })
    rerender({ value: ['coding'], projectKey: '__proto__' })
    expect(screen.getByText('跟随全局默认')).toBeVisible()
    await act(async () => { fireEvent.click(button('设为项目默认')) })
    expect(onUpdate).toHaveBeenLastCalledWith({ type: 'project', projectKey: '__proto__', ids: ['coding'] })
    expect(onChange).not.toHaveBeenCalled()
  })

  it.each([
    ['zh', zh, '专长', '通用'],
    ['zh-TW', zhTW, '專長', '通用'],
    ['en', en, 'Expertise', 'General'],
    ['jp', jp, '専門分野', '汎用'],
    ['kr', kr, '전문 분야', '일반'],
  ] as const)('renders localized choices and complete messages without fallback in %s', async (locale, messages, label, general) => {
    const keys = Object.keys(en).filter(key => key.startsWith('expertise.')) as (keyof typeof en)[]
    expect(keys).toEqual(expect.arrayContaining([
      'expertise.label', 'expertise.research', 'expertise.coding', 'expertise.data-analysis', 'expertise.writing',
      'expertise.loadFailed', 'expertise.saveFailed', 'expertise.conflict', 'expertise.unavailable',
    ]))
    for (const key of keys) {
      expect(messages[key]?.trim(), key).toBeTruthy()
      expect(messages[key].match(/\{\w+\}/g)?.sort(), key).toEqual(en[key].match(/\{\w+\}/g)?.sort())
    }
    useSettingsStore.setState({ locale })
    const { trigger } = mount()
    expect(trigger).toHaveTextContent(label)
    expect(trigger).toHaveAccessibleName(messages['expertise.trigger'].replace('{selection}', general))
    fireEvent.click(trigger)
    await waitFor(() => expect(screen.getByRole('dialog', { name: label })).toBeVisible())
    expect(checkbox(messages['expertise.writing'])).toHaveAccessibleDescription(messages['expertise.writing.description'])
    expect(button(messages['expertise.presets'])).toBeVisible()
  })
})
