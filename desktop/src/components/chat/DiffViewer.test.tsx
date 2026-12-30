import { act, render, screen } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import '@testing-library/jest-dom'

const { diffViewerMock } = vi.hoisted(() => ({
  diffViewerMock: vi.fn(),
}))

vi.mock('react-diff-viewer-continued', () => ({
  default: (props: { useDarkTheme: boolean }) => {
    diffViewerMock(props)
    return <div data-testid="diff-viewer" data-dark-theme={String(props.useDarkTheme)} />
  },
  DiffMethod: {
    WORDS: 'WORDS',
  },
}))

import { useUIStore } from '../../stores/uiStore'
import { DiffViewer } from './DiffViewer'

describe('DiffViewer', () => {
  beforeEach(() => {
    diffViewerMock.mockReset()
    useUIStore.setState({ theme: 'white' })
  })

  it.each(['cjs', 'mjs'])('highlights a JavaScript line added to a .%s file', (ext) => {
    const source = 'const label = "中文 <&>"'
    render(<DiffViewer filePath={`src/main.${ext}`} oldString="" newString={source} />)
    const { renderContent } = diffViewerMock.mock.lastCall![0]
    const { container } = render(renderContent(source))

    expect(container.textContent).toBe(source)
    expect(container.querySelector('.token.keyword')).toHaveTextContent('const')
  })

  it('keeps original input and word differences when only line endings change', () => {
    render(<DiffViewer filePath="source.ts" oldString={'a\r\nb'} newString={'a\nb\n'} />)
    expect(screen.getByText('+0')).toBeVisible()
    expect(screen.getByText('−0')).toBeVisible()
    expect(diffViewerMock).toHaveBeenCalledWith(expect.objectContaining({
      oldValue: 'a\r\nb', newValue: 'a\nb\n', compareMethod: 'WORDS',
    }))
  })

  it('keeps the original preview available without guessed totals on large replacements', () => {
    const oldString = 'first\n'.repeat(1024)
    const newString = 'second\n'.repeat(1024)
    render(<DiffViewer filePath="source.ts" oldString={oldString} newString={newString} />)
    expect(screen.queryByText(/^[+−]\d+$/)).toBeNull()
    expect(diffViewerMock).toHaveBeenCalledWith(expect.objectContaining({ oldValue: oldString, newValue: newString }))
  })

  it('passes the current app theme to the underlying diff renderer', () => {
    const { rerender } = render(
      <DiffViewer filePath="src/example.ts" oldString="const a = 1" newString="const a = 2" />,
    )

    expect(screen.getByTestId('diff-viewer')).toHaveAttribute('data-dark-theme', 'false')

    act(() => {
      useUIStore.setState({ theme: 'dark' })
    })
    rerender(<DiffViewer filePath="src/example.ts" oldString="const a = 1" newString="const a = 2" />)

    expect(screen.getByTestId('diff-viewer')).toHaveAttribute('data-dark-theme', 'true')
    expect(diffViewerMock).toHaveBeenLastCalledWith(expect.objectContaining({ useDarkTheme: true }))
  })
})
