export type StreamingMarkdownSegments = { settled: string[]; live: string }

/** A closing fence may be longer than its opener, but can carry no info string. */
export function nextFence(open: string | null, line: string) {
  const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)
  if (!marker) return open
  const run = marker[1]!
  const suffix = line.slice(marker[0].length)
  if (!open) return run[0] === '`' && suffix.includes('`') ? null : run
  return run.startsWith(open) && !suffix.trim() ? null : open
}

export function splitStreamingMarkdown(
  content: string,
  previous?: StreamingMarkdownSegments,
  { minSegmentChars = 2000, maxSegmentChars = 6000 } = {},
): StreamingMarkdownSegments {
  let start = 0
  const settled: string[] = []
  for (const segment of previous?.settled ?? []) {
    if (!content.startsWith(segment, start) || start + segment.length >= content.length) {
      start = 0
      settled.length = 0
      break
    }
    settled.push(segment)
    start += segment.length
  }

  let fence: string | null = null
  let math = false
  let position = start
  let container = false
  while (position < content.length) {
    const newline = content.indexOf('\n', position)
    if (newline < 0 || newline + 1 === content.length) break
    const line = content.slice(position, newline)
    position = newline + 1
    const wasFenced = !!fence
    if (!math) fence = nextFence(fence, line)
    if (fence || wasFenced) continue
    if (/^\s*\$\$\s*$/.test(line)) math = !math
    if (math) continue

    // Blank lines inside an indented continuation belong to the same list
    // or quote. A long table must keep its column header and delimiter row.
    const blank = !line.trim()
    if (/^\s|^>|^(?:[-+*]|\d+[.)])(?:\s|$)|\|/.test(line)) container = true
    const length = position - start
    const next = content[position]!
    // A loose list can continue after a blank line. Even a lone "2" may
    // become "2. " on the next frame, after the prefix has been committed.
    const blankBreak = blank && !/\s/.test(next) && !(container && /[\d*+-]/.test(next))
    const plainBreak = !container && length >= maxSegmentChars && !/[=|>\s-]/.test(next)
    if (length >= minSegmentChars && (blankBreak || plainBreak)) {
      settled.push(content.slice(start, position))
      start = position
    }
    if (blankBreak) container = false
  }
  return { settled, live: content.slice(start) }
}
