export function parseReviewHunkHeader(line: string) {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
  if (!match) return null
  return {
    oldStart: Number(match[1]),
    oldCount: Number(match[2] ?? 1),
    newStart: Number(match[3]),
    newCount: Number(match[4] ?? 1),
    context: line.slice(match[0].length).replace(/\r$/, ''),
  }
}

/** Keep raw patch bytes: CR is content and Git's no-newline marker is structural. */
export function splitReviewHunks(diff: string): Array<{ patch: string }> {
  const starts: number[] = []
  // Only LF starts another patch line. A source line can contain CR, U+2028 or U+2029.
  for (const match of diff.matchAll(/[^\n]+/g)) {
    const line = match[0]
    if (/^(?:old mode|new mode|rename from|rename to|copy from|copy to|GIT binary patch|Binary files)/.test(line)) return []
    if (parseReviewHunkHeader(line)) starts.push(match.index!)
  }
  if (starts.length === 0) return []
  const header = diff.slice(0, starts[0])
  return starts.map((start, index) => ({ patch: header + diff.slice(start, starts[index + 1] ?? diff.length) }))
}
