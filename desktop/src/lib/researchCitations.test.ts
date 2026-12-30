import { describe, expect, it } from 'vitest'
import { reviewResearchCitations } from './researchCitations'
import type { ExpertiseTurn } from './turnCompletion'

type Tool = ExpertiseTurn['tools'][number]

function turn(content = '', ...tools: Tool[]): ExpertiseTurn {
  return {
    prompt: { type: 'user_text', id: 'u', timestamp: 0, content, expertise: { version: 1, ids: ['research'] } },
    tools,
  }
}

function call(toolName: string, input: unknown, toolUseId = 'call'): Extract<Tool, { type: 'tool_use' }> {
  return { type: 'tool_use', id: 'a', timestamp: 1, toolName, toolUseId, input }
}

function result(content: unknown, toolUseId = 'call'): Extract<Tool, { type: 'tool_result' }> {
  return { type: 'tool_result', id: 'b', timestamp: 2, toolUseId, content, isError: false }
}

describe('reviewResearchCitations', () => {
  it('offers material DOIs when the reply omits every identifier, without counting them as citations', () => {
    const input = turn('10.1038/prompt',
      call('Read', { file_path: '/papers.md' }),
      result('17\thttps://doi.org/10.1038/Nature14539\n18\t10.1038/nature14539\n19\thttps://example.org'),
    )
    expect(reviewResearchCitations('LeCun et al. (2015). Deep learning.', input)).toEqual({
      citations: [{ kind: 'doi', value: '10.1038/nature14539', source: { type: 'file', path: '/papers.md', line: 17 } }],
      materialOnly: true, partial: false,
    })
    expect(reviewResearchCitations('A summary.', turn('10.1038/prompt')).citations).toEqual([])
    expect(reviewResearchCitations('A summary.', turn('',
      call('Read', { file_path: '/papers.md' }), { ...result('1\t10.1038/failed'), isError: true },
    )).citations).toEqual([])
    expect(reviewResearchCitations('A summary.\n… [truncated preview]', input).materialOnly).toBeUndefined()
  })

  it('checks actual Markdown destinations and deduplicates DOI spellings without eating Chinese prose', () => {
    const answer = [
      '见 [原论文](https://doi.org/10.1038/NATURE14539?from=a)，DOI: 10.1038/nature14539。',
      '- [补充材料][extra]',
      '- (10.1016/s1234-5678(09)80001-2) 和 10.1111/foo(abc).',
      '- https://example.org/图表?id=2，另见 https://example.org/图表?id=1。',
      '',
      '[extra]: https://dx.doi.org/10.1038%2Fnature14539',
    ].join('\n')
    const review = reviewResearchCitations(answer, turn('https://doi.org/10.1038/nature14539 和 https://example.org/图表?id=1。'))
    expect(review.partial).toBe(false)
    expect(review.citations.map(item => [item.value, item.source?.type])).toEqual([
      ['10.1038/nature14539', 'prompt'],
      ['10.1016/s1234-5678(09)80001-2', undefined],
      ['10.1111/foo(abc)', undefined],
      ['https://example.org/%E5%9B%BE%E8%A1%A8?id=2', undefined],
      ['https://example.org/%E5%9B%BE%E8%A1%A8?id=1', 'prompt'],
    ])
  })

  it('skips image links, examples, credentials, unused definitions and non-web schemes', () => {
    const answer = [
      '![10.1111/alt](https://example.org/img)',
      '~~~',
      'Example DOI: 10.1038/nature14539',
      '~~~',
      '[private](https://user:pass@example.com/secret) [file](file:///project/paper.pdf)',
      'https://private:pass@example.com/10.1038/secret https://token@lab.example/data',
      'An embedded URL https://example.org/10.5555/also-a-path is just one link.',
      '',
      '[unused]: https://example.org/unused',
    ].join('\n')
    expect(reviewResearchCitations(answer, turn()).citations).toEqual([
      { kind: 'url', value: 'https://example.org/10.5555/also-a-path' },
    ])
    expect(reviewResearchCitations('ordinary text and [1] with no identifier', turn()).citations).toEqual([])
  })

  it('does not treat a username or a path from an authenticated link as a source', () => {
    const input = turn('https://login@lab.example/10.1234/a',
      call('Read', { file_path: '/library.md' }),
      result('2\thttps://member:pass@example.org/10.1234/b'),
    )
    const review = reviewResearchCitations('https://login https://member 10.1234/a 10.1234/b', input)
    expect(review.citations).toHaveLength(4)
    expect(review.citations.every(item => !item.source)).toBe(true)
  })

  it('keeps semicolons inside a DOI and separates compact DOI lists', () => {
    const review = reviewResearchCitations('10.1000/part;2-X;10.1000/test', turn('10.1000/part;2-X'))
    expect(review.citations.map(item => [item.value, item.source?.type])).toEqual([
      ['10.1000/part;2-x', 'prompt'], ['10.1000/test', undefined],
    ])
  })

  it('flags a visible DOI that contradicts its hyperlink even if both exist in the file', () => {
    const input = turn('', call('Read', { file_path: '/sources.md' }),
      result('1\t10.1038/nature14539\n2\t10.1038/nature14538'))
    const answer = '10.1038/nature14539 and [10.1038/NATURE14538](https://doi.org/10.1038/nature14539)'
    expect(reviewResearchCitations(answer, input).citations).toEqual([{
      kind: 'doi', value: '10.1038/nature14539', labelDoi: '10.1038/nature14538',
      source: { type: 'file', path: '/sources.md', line: 1 },
    }])
  })

  it.each(['https://doi.org/10.1038/NATURE14538', '**10.1038/NATURE14538**', '`10.1038/NATURE14538`'])(
    'catches a DOI link with a conflicting label %s', label => {
      const answer = '[' + label + '](https://doi.org/10.1038/nature14539)'
      expect(reviewResearchCitations(answer, turn()).citations).toEqual([{
        kind: 'doi', value: '10.1038/nature14539', labelDoi: '10.1038/nature14538',
      }])
    },
  )

  it('finds the actual file and both line formats in successful Read blocks, ahead of mere prompt mentions', () => {
    const path = 'C:\\notes\\papers.md'
    const input = turn('10.5555/paper',
      call('Read', { file_path: path }),
      result({ status: 'completed', content: [
        { type: 'text', text: '    12→Study, https://doi.org/10.5555/PAPER' },
        { type: 'image', data: '10.5555/image' },
        { type: 'text', text: '13\tOther study [site](https://example.com/page).' },
        { type: 'text', text: '<system-reminder>10.5555/reminder</system-reminder>' },
      ] }),
    )
    const review = reviewResearchCitations('10.5555/paper https://example.com/page 10.5555/image 10.5555/reminder', input)
    expect(review.citations.map(item => item.source)).toEqual([
      { type: 'file', path, line: 12 }, { type: 'file', path, line: 13 }, undefined, undefined,
    ])
  })

  it('takes only real web search links and successful fetch output, excluding summaries, prompts and redirects', () => {
    const query = 'find 10.5555/query'
    const input = turn('',
      call('WebSearch', { query }, 'q'),
      result('Web search results for query: "' + query + '"\n\n10.5555/summary\n\nLinks: [{"url":"https://doi.org/10.5555/found","title":"10.5555/title"},{"url":"https://example.org/paper"}]\n\nREMINDER: See above.', 'q'),
      call('WebFetch', { url: 'https://example.com', prompt: '10.5555/prompt' }, 'f'),
      result('Page mentions 10.5555/returned.', 'f'),
      call('WebFetch', { url: 'https://example.net' }, 'r'),
      result('REDIRECT DETECTED: The URL redirects to a different host.\nRedirect URL: https://doi.org/10.5555/redirect', 'r'),
    )
    const answer = '10.5555/query 10.5555/summary 10.5555/found 10.5555/title https://example.org/paper 10.5555/prompt 10.5555/returned 10.5555/redirect'
    expect(reviewResearchCitations(answer, input).citations.map(item => item.source?.type)).toEqual([
      undefined, undefined, 'search', undefined, 'search', undefined, 'web', undefined,
    ])
  })

  it('shows one possible transcription error with a source, without accepting it as a match or choosing between papers', () => {
    const input = turn('10.1038/nature14539',
      call('Read', { file_path: '/papers.md' }),
      result('7\t10.1038/nature14539\n8\t10.2222/paper-11\n9\t10.2222/paper-12'),
    )
    const { citations } = reviewResearchCitations('10.1038/nature14538 10.2222/paper-13 10.1039/nature14539', input)
    expect(citations.every(item => !item.source)).toBe(true)
    expect(citations[0]?.suggestion).toEqual({
      value: '10.1038/nature14539', source: { type: 'file', path: '/papers.md', line: 7 },
    })
    expect(citations[1]?.suggestion).toBeUndefined()
    expect(citations[2]?.suggestion).toBeUndefined()
  })

  it('does not match an identifier through tool inputs, JSON metadata, duplicate or unpaired results, errors or ignored tools', () => {
    const path = { file_path: '/papers.md' }
    const read = call('Read', path)
    const found = result('1\t10.5555/absent')
    const invalid: Tool[][] = [
      [call('Read', { file_path: '/10.5555/absent' }), result('1\tno identifier')],
      [read, result({ message: '10.5555/absent' })],
      [read, { ...found, isError: true }],
      [read, read, found], [read, found, found], [found, read], [found],
      [{ ...read, originalToolUseId: 'one' }, { ...found, originalToolUseId: 'two' }],
      [{ ...read, isPending: true }, found], [{ ...read, status: 'stopped' }, found],
      [call('Write', path), found], [call('Bash', {}), found],
      [call('WebSearch', { query: 'x' }), result('Web search results for query: "x"\n\nLinks: [{"url":"https://doi.org/10.5555/absent"')],
    ]
    for (const tools of invalid) {
      expect(reviewResearchCitations('10.5555/absent', turn('', ...tools)).citations[0]?.source).toBeUndefined()
    }
  })

  it('marks partial scans instead of reporting a clean result when evidence or the reply is too large', () => {
    const oversized = 'x'.repeat(1_000_000)
    const input = turn('', call('Read', { file_path: '/a' }), result(oversized + ' 10.5555/target'))
    expect(reviewResearchCitations('10.5555/target', input).partial).toBe(true)
    expect(reviewResearchCitations('10.5555/target ' + oversized, turn()).partial).toBe(true)
    const many = Array.from({ length: 500 }, (_, i) => '10.1111/paper' + i).join(' ')
    const review = reviewResearchCitations(many, turn())
    expect(review.partial).toBe(true)
    expect(review.citations.length).toBeLessThan(500)
    expect(review.citations[0]?.value).toBe('10.1111/paper0')
  })

  it('does not turn a truncated identifier into a different DOI or claim to inspect PDF metadata', () => {
    const read = call('Read', { file_path: '/notes' })
    const preview = '1\t10.1234/complete\n2\t10.1234/clip\n… [truncated preview]'
    const review = reviewResearchCitations('10.1234/complete 10.1234/clip', turn('', read, result(preview)))
    expect(review.partial).toBe(true)
    expect(review.citations.map(item => item.source?.type)).toEqual(['file', undefined])
    expect(reviewResearchCitations('1. 10.1234/clip\n… [truncated preview]', turn()).citations).toEqual([])
    const input = turn('', read, result('PDF file read: /project/10.1234/clip.pdf (190 KB)'))
    expect(reviewResearchCitations('10.1234/clip.pdf', input)).toMatchObject({
      partial: true, citations: [{ value: '10.1234/clip.pdf' }],
    })
  })
})
