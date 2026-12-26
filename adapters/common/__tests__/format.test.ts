import { describe, it, expect } from 'bun:test'
import {
  convertMarkdownTablesToBullets,
  formatImHelp,
  formatImStatus,
  splitMessage,
  splitMessageByBytes,
  utf8Length,
  formatToolUse,
  formatPermissionRequest,
  truncateInput,
  escapeMarkdownV2,
} from '../format.js'

describe('splitMessage', () => {
  it('returns single chunk for short text', () => {
    expect(splitMessage('hello', 100)).toEqual(['hello'])
  })

  it('splits at paragraph boundary', () => {
    const text = 'First paragraph.\n\nSecond paragraph.'
    const chunks = splitMessage(text, 20)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.join(' ').replace(/\s+/g, ' ')).toContain('First paragraph')
    expect(chunks.join(' ').replace(/\s+/g, ' ')).toContain('Second paragraph')
  })

  it('splits at newline if no paragraph break', () => {
    const text = 'Line one\nLine two\nLine three\nLine four'
    const chunks = splitMessage(text, 20)
    expect(chunks.length).toBeGreaterThan(1)
  })

  it('hard-splits at limit if no natural break', () => {
    const text = 'a'.repeat(50)
    const chunks = splitMessage(text, 20)
    expect(chunks.length).toBe(3) // 20 + 20 + 10
    expect(chunks.every((c) => c.length <= 20)).toBe(true)
  })

  it('preserves all content after splitting', () => {
    const text = 'Hello world. This is a test. Foo bar baz.'
    const chunks = splitMessage(text, 15)
    const joined = chunks.join(' ')
    // All words should be present
    expect(joined).toContain('Hello')
    expect(joined).toContain('test')
    expect(joined).toContain('baz')
  })

  it('keeps a surrogate pair together when the budget is smaller than one pair', () => {
    expect(splitMessage('🙂🙂', 1)).toEqual(['🙂', '🙂'])
  })

  it('backs up before a supplementary character without losing the following pair', () => {
    const text = '前🙂𠮷🙂后'
    const chunks = splitMessage(text, 3)

    expect(chunks).toEqual(['前🙂', '𠮷', '🙂后'])
    expect(chunks.map(chunk => Buffer.from(chunk).toString()).join('')).toBe(text)
    expect(splitMessage(text, 3)).toEqual(chunks)
  })

  it('moves an emoji to the next chunk if only half would fit', () => {
    const chunks = splitMessage('a🙂b', 2)

    expect(chunks).toEqual(['a', '🙂', 'b'])
    expect(chunks.join('')).toBe('a🙂b')
    expect(chunks.every(chunk => Buffer.from(chunk).toString('utf8') === chunk)).toBe(true)
  })

  it('only includes a period when it fits the character budget', () => {
    expect(splitMessage('abcd. OK', 4)).toEqual(['abcd', '. OK'])
    expect(splitMessage('abcd.ef', 4)).toEqual(['abcd', '.ef'])
    expect(splitMessage('abc. more', 4)).toEqual(['abc.', 'more'])
  })

  it('keeps paragraph, line, sentence and word priority at the limit', () => {
    expect(splitMessage('甲\n乙\n\n丙 丁', 3)).toEqual(['甲\n乙', '丙 丁'])
    expect(splitMessage('甲\n乙\n丙 丁', 3)).toEqual(['甲\n乙', '丙 丁'])
    expect(splitMessage('A B. C D E', 7)).toEqual(['A B.', 'C D E'])
    expect(splitMessage('a b c de', 5)).toEqual(['a b c', 'de'])
  })
})

describe('convertMarkdownTablesToBullets', () => {
  it('converts pipe tables into row-labeled bullets', () => {
    const markdown = [
      'Before',
      '',
      '| Feature | Status | Notes |',
      '| --- | --- | --- |',
      '| Auth | Done | OAuth2 |',
      '| API | WIP | REST only |',
      '',
      'After',
    ].join('\n')

    expect(convertMarkdownTablesToBullets(markdown)).toBe([
      'Before',
      '',
      'Auth',
      '• Status: Done',
      '• Notes: OAuth2',
      '',
      'API',
      '• Status: WIP',
      '• Notes: REST only',
      '',
      'After',
    ].join('\n'))
  })

  it('skips empty table cells', () => {
    const markdown = [
      '| Item | Value | Notes |',
      '| --- | --- | --- |',
      '| One | 1 | |',
    ].join('\n')

    expect(convertMarkdownTablesToBullets(markdown)).toBe([
      'One',
      '• Value: 1',
    ].join('\n'))
  })

  it('leaves non-table pipe text unchanged', () => {
    const markdown = 'Use foo | bar as plain text.'
    expect(convertMarkdownTablesToBullets(markdown)).toBe(markdown)
  })

  it('does not rewrite pipe tables inside fenced code blocks', () => {
    const markdown = [
      '```',
      '| Feature | Status |',
      '| --- | --- |',
      '| Auth | Done |',
      '```',
    ].join('\n')

    expect(convertMarkdownTablesToBullets(markdown)).toBe(markdown)
  })
})

describe('formatToolUse', () => {
  it('includes tool name and input preview', () => {
    const result = formatToolUse('Bash', { command: 'npm test' })
    expect(result).toContain('🔧 Bash')
    expect(result).toContain('npm test')
  })

  it('summarizes file tools with a shortened path', () => {
    const result = formatToolUse('Read', { file_path: '/Users/test/project/src/index.ts' })

    expect(result).toBe('🔧 Read  …/project/src/index.ts')
  })

  it('shortens Windows paths in file tool summaries', () => {
    const result = formatToolUse('Read', { file_path: 'C:\\Users\\test\\project\\src\\index.ts' })
    expect(result).toBe('🔧 Read  …/project/src/index.ts')
  })
})


describe('formatPermissionRequest', () => {
  it('includes tool name, input preview, and request ID', () => {
    const result = formatPermissionRequest('Bash', { command: 'rm -rf /' }, 'abcde')
    expect(result).toContain('🔐')
    expect(result).toContain('Bash')
    expect(result).toContain('abcde')
    expect(result).toContain('rm -rf')
  })
})

describe('truncateInput', () => {
  it('returns short input as-is', () => {
    expect(truncateInput('hello', 100)).toBe('hello')
  })

  it('truncates long input with ellipsis', () => {
    const long = 'x'.repeat(300)
    const result = truncateInput(long, 100)
    expect(result.length).toBe(101) // 100 chars + '…'
    expect(result.endsWith('…')).toBe(true)
  })

  it('preserves pretty JSON, property order and truncation boundaries', () => {
    const input = { z: [1, undefined, null], a: { key: 'value' }, omitted: undefined }
    const pretty = '{\n  "z": [\n    1,\n    null,\n    null\n  ],\n  "a": {\n    "key": "value"\n  }\n}'

    expect(truncateInput(input, pretty.length + 1)).toBe(pretty)
    expect(truncateInput(input, pretty.length)).toBe(pretty)
    expect(truncateInput(input, pretty.length - 1)).toBe(pretty.slice(0, -1) + '…')
    expect(truncateInput(input, 0)).toBe('…')
  })

  it('handles unserializable input', () => {
    const circular: any = {}
    circular.self = circular
    expect(truncateInput(circular, 100)).toBe('(unserializable)')
  })

  it('serializes shared noncyclic references in each property', () => {
    const shared = { value: 1 }
    expect(truncateInput({ first: shared, second: shared }, 100)).toBe(
      '{\n  "first": {\n    "value": 1\n  },\n  "second": {\n    "value": 1\n  }\n}',
    )
  })

  it('reads getters only once without prewalking input', () => {
    let reads = 0
    const input = { get value() { return ++reads } }

    expect(truncateInput(input, 100)).toBe('{\n  "value": 1\n}')
    expect(reads).toBe(1)
  })

  it('lets root toJSON replace a raw cycle with one call and the root key', () => {
    const keys: string[] = []
    const input = {
      self: null as unknown,
      toJSON(key: string) {
        keys.push(key)
        return { safe: true }
      },
    }
    input.self = input

    expect(truncateInput(input, 100)).toBe('{\n  "safe": true\n}')
    expect(keys).toEqual([''])
  })

  it('uses nested toJSON replacement once with its property key', () => {
    const keys: string[] = []
    const input = {
      payload: {
        raw: 'not serialized',
        toJSON(key: string) {
          keys.push(key)
          return ['replacement', key]
        },
      },
    }

    expect(truncateInput(input, 100)).toBe('{\n  "payload": [\n    "replacement",\n    "payload"\n  ]\n}')
    expect(keys).toEqual(['payload'])
  })

  it.each([
    ['throwing getter', { get value() { throw new Error('getter failed') } }],
    ['throwing toJSON', { toJSON() { throw new Error('toJSON failed') } }],
    ['BigInt', 1n],
    ['top-level undefined', undefined],
    ['toJSON returning undefined', { toJSON() { return undefined } }],
  ])('preserves the fallback for %s', (_name, input) => {
    expect(truncateInput(input, 100)).toBe('(unserializable)')
  })
})

describe('escapeMarkdownV2', () => {
  it('escapes special characters', () => {
    expect(escapeMarkdownV2('hello_world')).toBe('hello\\_world')
    expect(escapeMarkdownV2('a*b*c')).toBe('a\\*b\\*c')
    expect(escapeMarkdownV2('test.md')).toBe('test\\.md')
  })

  it('leaves plain text unchanged', () => {
    expect(escapeMarkdownV2('hello world')).toBe('hello world')
  })
})

describe('formatImHelp', () => {
  it('lists the lightweight IM commands', () => {
    const text = formatImHelp()
    expect(text).toContain('/new')
    expect(text).toContain('/projects')
    expect(text).toContain('/status')
    expect(text).toContain('/clear')
    expect(text).toContain('/stop')
    expect(text).toContain('/help')
    expect(text).toContain('项目列表')
    expect(text).toContain('/allow <id>')
  })
})

describe('formatImStatus', () => {
  it('formats an active session summary for mobile reading', () => {
    const text = formatImStatus({
      sessionId: 'abc1234567890',
      projectName: 'agentmates',
      branch: 'main',
      model: 'claude-sonnet',
      state: 'tool_executing',
      verb: 'Running tests',
      pendingPermissionCount: 1,
      taskCounts: {
        total: 4,
        pending: 1,
        inProgress: 2,
        completed: 1,
      },
    })

    expect(text).toContain('项目: agentmates (main)')
    expect(text).toContain('会话: abc12345…')
    expect(text).toContain('模型: claude-sonnet')
    expect(text).toContain('状态: 执行工具中 (Running tests)')
    expect(text).toContain('审批: 1 个待确认')
    expect(text).toContain('任务: 总计 4 · 进行中 2 · 待处理 1 · 已完成 1')
  })

  it('returns a friendly empty-session message when nothing is active', () => {
    const text = formatImStatus(null)
    expect(text).toContain('当前没有活动会话')
    expect(text).toContain('/new')
    expect(text).toContain('/projects')
  })
})

describe('splitMessageByBytes', () => {
  it('returns a single chunk when the text already fits', () => {
    expect(splitMessageByBytes('hello', 100)).toEqual(['hello'])
  })

  // The reason this function exists: WeCom caps on UTF-8 bytes, and a
  // character-based split silently overflows the moment the text is Chinese.
  it('keeps every chunk inside the byte budget for CJK text', () => {
    const text = Array.from({ length: 200 }, (_, i) => `第 ${i} 段中文内容。`).join('\n')

    const chunks = splitMessageByBytes(text, 300)

    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(utf8Length(chunk)).toBeLessThanOrEqual(300)
    }
    expect(chunks.join('\n').replace(/\s+/g, '')).toBe(text.replace(/\s+/g, ''))
  })

  it('prefers a line boundary over cutting mid-line', () => {
    const chunks = splitMessageByBytes('first line\nsecond line', 12)

    expect(chunks[0]).toBe('first line')
  })

  it('never splits a surrogate pair into invalid UTF-8', () => {
    const text = '🙂'.repeat(50)

    const chunks = splitMessageByBytes(text, 9)

    for (const chunk of chunks) {
      expect(chunk).not.toContain('\uFFFD')
      expect(Buffer.from(chunk, 'utf8').toString('utf8')).toBe(chunk)
    }
    expect(chunks.join('')).toBe(text)
  })

  it('makes progress even when a single token exceeds the budget', () => {
    const chunks = splitMessageByBytes('这是一个没有空格的超长中文串', 4)

    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.join('')).toBe('这是一个没有空格的超长中文串')
  })

  it.each([1, 2, 3, 4, 5, 7, 8])('isolates only oversized code points at a %i byte budget', budget => {
    const text = 'A🙂🙂𠮷中éB'
    const chunks = splitMessageByBytes(text, budget)

    for (const chunk of chunks) {
      expect(Buffer.from(chunk).toString()).toBe(chunk)
      if (Buffer.byteLength(chunk) > budget) expect(Array.from(chunk)).toHaveLength(1)
    }
    expect(chunks.join('')).toBe(text)
    expect(splitMessageByBytes(text, budget)).toEqual(chunks)
  })

  it('uses only separators inside the byte window and fills an exact fit', () => {
    expect(splitMessageByBytes('甲\n乙\n\n丙 丁', 9)).toEqual(['甲\n乙', '丙 丁'])
    expect(splitMessageByBytes('A B. C D E', 7)).toEqual(['A B. C', 'D E'])
    expect(splitMessageByBytes('a b c de', 5)).toEqual(['a b', 'c de'])
    expect(splitMessageByBytes('A🙂𠮷', 5)).toEqual(['A🙂', '𠮷'])
  })
})

describe('utf8Length', () => {
  it('counts bytes, not characters', () => {
    expect(utf8Length('abc')).toBe(3)
    expect(utf8Length('中文')).toBe(6)
  })
})
