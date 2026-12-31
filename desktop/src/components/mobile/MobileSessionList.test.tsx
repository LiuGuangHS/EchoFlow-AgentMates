import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { MobileSessionList } from './MobileSessionList'

const locale = useSettingsStore.getState().locale

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useSettingsStore.setState({ locale })
})

it('keeps the rename sheet and draft through IME candidate selection and submits once afterwards', async () => {
  useSettingsStore.setState({ locale: 'en' })
  const rename = vi.spyOn(useSessionStore.getState(), 'renameSession').mockResolvedValue(undefined)
  const open = vi.fn()
  const session = {
    id: 'rename', title: 'Notes', createdAt: '2026-01-01', modifiedAt: '2026-01-01',
    messageCount: 2, workDir: '/project', projectPath: '/project', workDirExists: true,
  }
  render(
    <MobileSessionList
      groups={[{ id: 'today', sessions: [session] }]}
      pins={{ ids: [], canPin: false, saving: false, toggle: vi.fn(), forget: vi.fn() }}
      runningIds={new Set()}
      attentionIds={new Set()}
      workspaceLabelFor={() => 'Project'}
      onOpen={open}
    />,
  )
  fireEvent.contextMenu(screen.getByText('Notes'))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
  const field = screen.getByRole('textbox', { name: 'Session name' })
  field.focus()
  fireEvent.compositionStart(field)
  fireEvent.change(field, { target: { value: ' 会议记录 ' } })
  fireEvent.keyDown(field, { key: 'Escape' })
  fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 })
  fireEvent.submit(field.closest('form')!)
  expect(rename).not.toHaveBeenCalled()
  expect(field).toHaveFocus()
  expect(field).toHaveValue(' 会议记录 ')
  fireEvent.compositionEnd(field)
  await act(async () => { fireEvent.submit(field.closest('form')!) })
  expect(rename).toHaveBeenCalledExactlyOnceWith(session.id, '会议记录')
  expect(screen.queryByTestId('mobile-session-rename')).toBeNull()
  expect(open).not.toHaveBeenCalled()
})
