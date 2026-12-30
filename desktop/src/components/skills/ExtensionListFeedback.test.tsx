import '@testing-library/jest-dom'
import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ExtensionListFeedback } from './ExtensionListFeedback'

vi.mock('@/i18n', () => ({ useTranslation: () => (key: string) => key }))

it('announces the error and only offers retry when the caller can repeat the read', () => {
  const retry = vi.fn()
  const view = render(<ExtensionListFeedback error="List unavailable" />)
  expect(screen.getByRole('alert')).toHaveTextContent('List unavailable')
  expect(screen.queryByRole('button')).toBeNull()
  view.rerender(<ExtensionListFeedback error="Detail unavailable" retry={retry} />)
  expect(screen.getByRole('alert')).toHaveTextContent('Detail unavailable')
  fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))
  expect(retry).toHaveBeenCalledOnce()
})

it('allows returning to the list while a detail is still loading', () => {
  const back = vi.fn()
  render(<ExtensionListFeedback backLabel="Back to plugins" onBack={back} />)
  expect(screen.getByRole('status')).toHaveTextContent('common.loading')
  fireEvent.click(screen.getByRole('button', { name: 'Back to plugins' }))
  expect(back).toHaveBeenCalledOnce()
})
