import { expect, it } from 'vitest'
import { splitStreamingMarkdown, type StreamingMarkdownSegments } from './streamingMarkdownSegments'

it('reuses the complete prefix frame by frame and restarts on replacement', () => {
  const source = ('sample '.repeat(180) + '\n\n').repeat(9) + 'live'
  let previous: StreamingMarkdownSegments | undefined
  for (let end = 1; end <= source.length; end += 83) {
    const partial = source.slice(0, end)
    const parts = splitStreamingMarkdown(partial, previous)
    expect(parts.settled.join('') + parts.live).toBe(partial)
    expect(parts).toEqual(splitStreamingMarkdown(partial))
    previous = parts
  }
  expect(previous!.settled.length).toBeGreaterThan(1)
  expect(splitStreamingMarkdown('replaced', previous)).toEqual({ settled: [], live: 'replaced' })
})

it.each(['````', '~~~~'])('keeps shorter markers, info strings and blank lines inside %s', fence => {
  const body = [fence + 'ts', 'const a = 2', fence.slice(1), '', 'code', fence + 'ts', '', 'code', fence].join('\n')
  const content = body + '\n\nafter'
  const parts = splitStreamingMarkdown(content, undefined, { minSegmentChars: 2, maxSegmentChars: 10 })
  expect(parts.settled).toEqual([body + '\n\n'])
  expect(parts.live).toBe('after')
})

it('keeps indented continuations and tables together and bounds ordinary multi-line prose', () => {
  const start = '- one\n\n  more\n\n'
  const table = '| key | value |\n| --- | --- |\n' + '| a | b |\n'.repeat(50) + '\n'
  const parts = splitStreamingMarkdown(start + table + 'ordinary line\n'.repeat(25), undefined, { minSegmentChars: 3, maxSegmentChars: 60 })
  expect(parts.settled.slice(0, 2)).toEqual([start, table])
  expect(parts.live.length).toBeLessThan(80)
})

it.each([['1.', '2.'], ['1)', '2)'], ['-', '-'], ['*', '*'], ['+', '+']])(
  'keeps loose %s list items in the same segment even before the next marker is complete',
  (first, second) => {
    const intro = 'intro '.repeat(350) + '\n\n'
    const item = [first + ' item', '', '   ~~~', '   ' + 'x'.repeat(2100), '   ~~~', '', '   after', '', ''].join('\n')
    const partial = splitStreamingMarkdown(intro + item + second[0])
    const complete = splitStreamingMarkdown(intro + item + second + ' next\n\ntail', partial)
    expect(complete).toEqual({ settled: [intro, item + second + ' next\n\n'], live: 'tail' })
  },
)

it('recognizes tab-separated items as one loose list', () => {
  const content = '1.\t' + 'x'.repeat(2100) + '\n\n2.\tsecond'
  expect(splitStreamingMarkdown(content).settled).toEqual([])
})
