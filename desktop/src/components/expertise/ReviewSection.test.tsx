import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { BookOpen } from 'lucide-react'
import { afterEach, expect, it } from 'vitest'
import { clearDisclosureMemory } from '@/lib/disclosureMemory'
import { ReviewSection } from './ReviewSection'

afterEach(() => {
  cleanup()
  clearDisclosureMemory()
})

it('associates the trigger with the visible details and restores only the matching section', () => {
  const section = (id: string) => (
    <ReviewSection disclosureKey={id} icon={BookOpen} label="Citations" warning={id === 'a'}>
      <p>One record</p>
    </ReviewSection>
  )
  const { unmount } = render(section('a'))
  const trigger = screen.getByRole('button', { name: 'Citations' })
  expect(trigger).toHaveAttribute('aria-expanded', 'false')
  expect(trigger).not.toHaveAttribute('aria-controls')
  fireEvent.click(trigger)
  const details = document.getElementById(trigger.getAttribute('aria-controls')!)
  expect(details).toHaveTextContent('One record')
  unmount()
  const { rerender } = render(section('a'))
  expect(screen.getByText('One record')).toBeVisible()
  rerender(section('b'))
  expect(screen.queryByText('One record')).toBeNull()
})
