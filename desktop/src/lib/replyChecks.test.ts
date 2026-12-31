import { describe, expect, it } from 'vitest'
import type { ExpertiseId } from '../../../src/shared/expertise'
import type { ExpertiseTurn } from './turnCompletion'
import { reviewReply } from './replyChecks'

function turn(ids: ExpertiseId[], content = '', tools: ExpertiseTurn['tools'] = []): ExpertiseTurn {
  return { prompt: { id: 'u', type: 'user_text', content, timestamp: 0, expertise: { version: 1, ids } }, tools }
}

function pair(id: string, toolName: string, input: object, isError = false): ExpertiseTurn['tools'] {
  return [
    { id, toolUseId: id, type: 'tool_use', toolName, input, timestamp: 1 },
    { id: id + '-result', toolUseId: id, type: 'tool_result', content: 'output', isError, timestamp: 2 },
  ]
}

const edit = pair('e', 'Edit', { file_path: '/project/study.py' })
const test = pair('t', 'Bash', { command: 'bun test' }, true)
const retry = pair('again', 'Bash', { command: 'bun test' })
const report = '有效率 **12/40**（35%）。执行了 `bun test`。'
const data = turn(['data-analysis'])

describe('reviewReply', () => {
  it('runs just the selected checks, with each combination sharing the same reply', () => {
    const check = (ids: ExpertiseId[]) => reviewReply(report, turn(ids, '写一段不超过 10 字的摘要。', [...edit, ...test]))
    expect(check([])).toEqual([])
    expect(check(['research'])).toEqual([])
    expect(check(['data-analysis'])).toEqual([
      { kind: 'ratio', fraction: '12/40', reported: '35%', expected: '30%', exact: true, issue: true },
    ])
    expect(check(['writing'])).toEqual([{ kind: 'characters', count: 25, limit: 10, issue: true }])
    expect(check(['coding'])).toEqual([
      { kind: 'command', command: 'bun test', tool: 'Bash', failed: true, beforeEdit: false, issue: true },
    ])
    expect(check(['coding', 'research', 'writing', 'data-analysis'])).toEqual([
      ...check(['data-analysis']), ...check(['writing']), ...check(['coding']),
    ])
  })

  it('recomputes common reporting formats at the precision used in the answer', () => {
    const checks = reviewReply('1 / 3 = 33.3%, 66.67% (2/3), 1/8 (12%), 1/8 (13%), 0/5（0％）以及 4/0 (20%).', data)
    expect(checks.map(item => item.kind === 'ratio' && [item.fraction, item.expected, item.issue])).toEqual([
      ['1/3', '33.3%', false], ['2/3', '66.67%', false],
      ['1/8', '12%', false], ['1/8', '13%', false],
      ['0/5', '0%', false], ['4/0', undefined, true],
    ])
    expect(reviewReply('123456789012/999999999999 (12.345678%)', data)[0]).toMatchObject({
      expected: '12.345679%', issue: true,
    })
  })

  it('checks each Markdown table cell separately from group names, row numbers and adjacent percentages', () => {
    const answer = [
      '| Group | Result | Other |',
      '| --- | --- | --- |',
      '| A | 12/40 (35%) | 0.2 |',
      '| 1 | **6/20**（30%） | 0.3 |',
      '| 甲 | 2/3 | (17%) |',
    ].join('\n')
    expect(reviewReply(answer, data)).toMatchObject([
      { fraction: '12/40', expected: '30%', issue: true },
      { fraction: '6/20', expected: '30%', issue: false },
    ])
  })

  it('does not derive a fraction from a URL, code, signed/decimal value, date, interval or clipped response', () => {
    const answer = [
      '2025/12/23 (0%) 1.5/3 (50%) -2/6=40% 3/6 (40–60%) 4/9 (95% CI)',
      'https://example.org/2/3 (30%) [figure](https://a.org/2/5) `2/3=40%`',
      'https://example.org/?subset=2/5 (30%)',
      '[link](https://example.org/?subset=2/5) (30%)',
      '> 2/5=30%',
      '',
      '~~2/5=30%~~',
      '~~~',
      '30/100 (10%)',
      '~~~',
    ].join('\n')
    expect(reviewReply(answer, data)).toEqual([])
    expect(reviewReply('2/3=40%\n… [truncated preview]', data)).toEqual([])
    expect(reviewReply('2/3=40%' + 'X'.repeat(100_000), data)).toEqual([])
  })

  it.each([
    ['摘要不超过 4 字', '春暖花开', 'characters', 4, 4],
    ['摘要不超过 4 个字符', '春暖花开。', 'characters', 5, 4],
    ['控制在 6 字以内。', '这是**正文**。', 'characters', 5, 6],
    ['不超過 3 字', '[来源](https://example.org)', 'characters', 2, 3],
    ['阅读 `papers.md`，撰写不超过 10 字的摘要。', '已完成。', 'characters', 4, 10],
    ['Summarize “a brief note” in at most 4 words.', 'Two words.', 'words', 2, 4],
    ['5 文字以内で', 'あいうえお。', 'characters', 6, 5],
    ['3자 이내로', '예시 글', 'characters', 3, 3],
    ['Use no more than 4 words.', 'A **short** well-written note.', 'words', 4, 4],
    ['At most 3 words', '# Main idea\n\nTwo words.', 'words', 4, 3],
  ] as const)('compares the prose with one explicit limit in %s', (prompt, reply, kind, count, limit) => {
    expect(reviewReply(reply, turn(['writing'], prompt))).toEqual([{ kind, count, limit, issue: count > limit }])
  })

  it.each([
    ['每行最多 4 字，写两行', '春暖花开\n秋高气爽'],
    ['每节 4 字以内', '春暖花开\n\n秋高气爽'],
    ['各節最多 4 個字元', '春暖花開\n\n秋高氣爽'],
    ['每个小节不超过 4 个字符', '春暖花开\n\n秋高气爽'],
    ['不超过 4 字节', '中文'],
    ['最多 4 個字節', '中文'],
  ])('skips local or byte limits in %s', (prompt, reply) => {
    expect(reviewReply(reply, turn(['writing'], prompt))).toEqual([])
  })

  it('skips approximate lengths, competing limits, quoted examples, and mixed code and prose', () => {
    for (const prompt of ['写 80 字左右', '标题不超过10字，正文不超过50字', '每段不超过 10 字', '例如 `不超过 20 字`', 'under 10 minutes']) {
      expect(reviewReply('Some prose', turn(['writing'], prompt))).toEqual([])
    }
    expect(reviewReply('Example\n~~~js\nfoo()\n~~~', turn(['writing'], 'At most 5 words'))).toEqual([])
  })

  it('shows the latest exactly quoted foreground command and its position relative to file edits', () => {
    const answer = '`bun test` and `bun test --watch`'
    const latest = reviewReply(answer, turn(['coding'], '', [...test, ...edit, ...retry]))
    expect(latest).toEqual([
      { kind: 'command', tool: 'Bash', command: 'bun test', failed: false, beforeEdit: false, issue: false },
    ])
    expect(reviewReply(answer, turn(['coding'], '', [...retry, ...edit]))).toEqual([
      { kind: 'command', tool: 'Bash', command: 'bun test', failed: false, beforeEdit: true, issue: true },
    ])
    expect(reviewReply('All done.', turn(['coding'], '', [...retry, ...edit]))).toEqual([
      { kind: 'noCommand', issue: true },
    ])
    expect(reviewReply('All done.', turn(['coding'], '', [...edit, ...retry]))).toEqual([])
    expect(reviewReply('`dotnet test`', turn(['coding'], '', pair('p', 'PowerShell', { command: 'dotnet test' }))))
      .toMatchObject([{ tool: 'PowerShell', failed: false }])
  })

  it('keeps detached, mismatched, incomplete or duplicate calls out of command evidence', () => {
    const background = pair('bg', 'Bash', { command: 'bun test', run_in_background: true })
    const detached = pair('h', 'Bash', { command: 'bun test' })
    const result = detached[1]!
    if (result.type === 'tool_result') result.content = 'Command running in background with ID: 44. Output is being written to: test'
    for (const tools of [
      background, detached, [...test, ...test], [test[0]!], [test[1]!], [...retry, test[0]!],
      [...retry, ...test, ...test], [...retry, ...background],
      test.map(item => ({ ...item, parentToolUseId: 'child' })),
      pair('edit', 'Write', { file_path: '/a' }, true),
      pair('other', 'Bash', { command: 'bun test --watch' }),
    ]) expect(reviewReply('`bun test`', turn(['coding'], '', tools))).toEqual([])
  })
})
