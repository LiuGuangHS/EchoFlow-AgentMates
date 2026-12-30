import { expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LEGACY_TRANSCRIPT_BYTES, readLegacyTranscriptFiles } from './legacyTranscriptBudget.js'

test('bounds reads at the initial sizes and closes every handle on missing or shortened fragments', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'legacy-history-change-'))
  const first = join(dir, 'first.jsonl')
  const second = join(dir, 'second.jsonl')
  const handles: fs.FileHandle[] = []
  const open = fs.open
  let newSize = LEGACY_TRANSCRIPT_BYTES + 1
  const intercepted = spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    // Resize between the first fragment's stat and its bounded read.
    if (args[0] === second) await fs.truncate(first, newSize)
    const handle = await open(...args)
    handles.push(handle)
    return handle
  })
  try {
    expect(await readLegacyTranscriptFiles([])).toEqual([])
    await fs.writeFile(first, '{}\n')
    await fs.writeFile(second, '')
    await expect(readLegacyTranscriptFiles([first, join(dir, 'missing.jsonl')])).rejects.toMatchObject({ code: 'ENOENT' })
    expect(handles.map(handle => handle.fd)).toEqual([-1])

    const fragments = await readLegacyTranscriptFiles([first, second])
    expect(fragments.map(({ stat, bytes }) => [stat.size, bytes.toString()])).toEqual([[3, '{}\n'], [0, '']])

    await fs.truncate(first, 3)
    newSize = 0
    await expect(readLegacyTranscriptFiles([first, second])).rejects.toMatchObject({ statusCode: 409, code: 'HISTORY_CHANGED' })
    expect(handles).toHaveLength(5)
    expect(handles.every(handle => handle.fd === -1)).toBe(true)
  } finally {
    intercepted.mockRestore()
    await Promise.all(handles.filter(handle => handle.fd !== -1).map(handle => handle.close()))
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('rejects oversized single and combined fragments before body allocation', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'legacy-history-budget-'))
  try {
    const first = join(dir, 'first.jsonl')
    const second = join(dir, 'second.jsonl')
    await fs.writeFile(first, '{}\n')
    expect((await readLegacyTranscriptFiles([first]))[0]!.bytes.toString()).toBe('{}\n')
    await fs.truncate(first, 500 * 1024 * 1024)
    await expect(readLegacyTranscriptFiles([first])).rejects.toMatchObject({ statusCode: 413, code: 'TEAM_TRANSCRIPT_TOO_LARGE' })
    await fs.truncate(first, LEGACY_TRANSCRIPT_BYTES / 2 + 1)
    await fs.writeFile(second, '')
    await fs.truncate(second, LEGACY_TRANSCRIPT_BYTES / 2 + 1)
    await expect(readLegacyTranscriptFiles([first, second])).rejects.toMatchObject({ statusCode: 413 })
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})
