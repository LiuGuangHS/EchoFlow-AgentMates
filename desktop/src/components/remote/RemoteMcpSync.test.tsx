import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { RemoteMcpSync } from './RemoteMcpSync'

vi.mock('@/i18n', () => ({ useTranslation: () => (key: string) => key }))
afterEach(cleanup)

it.each(['replace', 'rollback'] as const)('confirms %s and displays preflight checks', operation => {
  const onAction = vi.fn()
  const label = operation === 'replace' ? 'remoteHost.mcpReplace' : 'remoteHost.mcpRollback'
  const choice = {
    id: 'example', name: 'Example', operation, status: operation === 'replace' ? 'conflict' as const : 'added' as const,
    checks: { command: 'ok' as const, connection: 'ok' as const }, changes: ['command'],
  }
  const { rerender } = render(<RemoteMcpSync busy choice={choice} onAction={onAction} />)
  expect(screen.getByRole('button', { name: label })).toBeDisabled()
  expect(screen.getByRole('status')).toHaveTextContent('remoteHost.mcpConnection')
  rerender(<RemoteMcpSync busy={false} choice={choice} onAction={onAction} />)
  fireEvent.click(screen.getByRole('button', { name: label }))
  expect(onAction).not.toHaveBeenCalled()
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: label }))
  expect(onAction).toHaveBeenCalledWith(operation)
})
