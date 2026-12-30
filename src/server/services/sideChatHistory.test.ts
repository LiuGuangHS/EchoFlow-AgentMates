import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { link, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import { captureSideChatHistory, prepareSideChatHistory, type SideChatHistory } from './sideChatHistory.js'

let home: string
let scratch: string
let history: SideChatHistory
let previous: NodeJS.ProcessEnv

beforeEach(async () => {
  previous = { ...process.env }
  home = await mkdtemp(join(tmpdir(), 'side-input-'))
  const env = createSandboxedTestEnvironment(home, {
    CLAUDE_CODE_SIMPLE: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
  const path = join(home, 'parent.jsonl')
  await writeFile(path, JSON.stringify({
    type: 'user', uuid: crypto.randomUUID(), sessionId: crypto.randomUUID(), parentUuid: null,
    cwd: home, isSidechain: false, timestamp: new Date().toISOString(),
    message: { role: 'user', content: 'parent question' },
  }) + '\n')
  scratch = join(getEchoFlowInternalDir(), 'tmp')
  history = await captureSideChatHistory(path, async () => {}, new AbortController().signal)
})

afterEach(async () => {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, previous)
  await rm(home, { recursive: true, force: true })
})

test.each(['cancel', 'future marker', 'linked marker', 'linked input'] as const)(
  'interrupted side chat copy respects %s after the first write', async change => {
    const controller = new AbortController()
    const parent = await readFile(history.path)
    const handle = await open(history.path)
    const prototype = Object.getPrototypeOf(handle) as {
      write(data: Buffer, offset: number, length: number, position: number): Promise<{ bytesWritten: number }>
    }
    await handle.close()
    const write = prototype.write
    let writes = 0
    let marker = ''
    let expected = ''
    const spy = spyOn(prototype, 'write').mockImplementation(async function (this: typeof handle, data, offset, length, position) {
      if (!data.includes('parent question')) return write.call(this, data, offset, length, position)
      writes++
      if (writes > 1) return write.call(this, data, offset, length, position)
      const result = await write.call(this, data, offset, change === 'cancel' ? 1 : length, position)
      if (change === 'cancel') {
        controller.abort(new Error('copy cancelled'))
        return result
      }
      const directory = (await readdir(scratch)).find(name => name.startsWith('side-chat-'))!
      marker = join(scratch, directory, '.echoflow-side-chat')
      expected = await readFile(marker, 'utf8')
      if (change === 'future marker') {
        expected = JSON.stringify({ ...JSON.parse(expected), version: 2 })
        await writeFile(marker, expected)
      } else {
        const target = change === 'linked marker' ? marker : join(scratch, directory, 'resume.jsonl')
        await link(target, join(home, 'other-link'))
      }
      return result
    })
    try {
      const copy = prepareSideChatHistory(history, controller.signal)
      if (change === 'cancel') {
        await expect(copy).rejects.toThrow('copy cancelled')
        expect((await readdir(scratch)).filter(name => name.startsWith('side-chat-'))).toEqual([])
      } else {
        await expect(copy).rejects.toMatchObject({ statusCode: 409 })
        expect(await readFile(marker, 'utf8')).toBe(expected)
        expect(await readFile(join(dirname(marker), 'resume.jsonl'))).toEqual(parent)
      }
      expect(writes).toBe(1)
      expect(await readFile(history.path)).toEqual(parent)
    } finally {
      spy.mockRestore()
    }
  },
)

test('a rejected side chat copy cleans up its own input and preserves a rewritten parent', async () => {
  const edited = (await readFile(history.path, 'utf8')).replace('parent question', 'edited question')
  await writeFile(history.path, edited)
  await expect(prepareSideChatHistory(history, new AbortController().signal)).rejects.toMatchObject({ statusCode: 409 })
  expect((await readdir(scratch)).filter(name => name.startsWith('side-chat-'))).toEqual([])
  expect(await readFile(history.path, 'utf8')).toBe(edited)
})

test.each(['another device', 'a different marker owner'] as const)('a side chat with %s cannot be used or reclaimed', async change => {
  const copy = await prepareSideChatHistory(history, new AbortController().signal)
  const marker = join(dirname(copy.path), '.echoflow-side-chat')
  const original = fs.lstatSync
  // Keep the recorded identities intact without mounting a device or changing file ownership.
  const metadata = spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike, options?: fs.StatOptions) => {
    const file = original(path, options)
    if (file && typeof file.dev === 'bigint' && path === scratch && change === 'another device') file.dev += 1n
    if (file && typeof file.uid === 'bigint' && path === marker && change === 'a different marker owner') file.uid += 1n
    return file
  }) as typeof fs.lstatSync)
  try {
    await expect(copy.verify()).rejects.toMatchObject({ statusCode: 409 })
    copy.release()
    expect(await readFile(copy.path)).toEqual(await readFile(history.path))
    expect(fs.existsSync(marker)).toBe(true)
  } finally {
    metadata.mockRestore()
  }
})

test('normal side chat release preserves replacements and unrelated files and is idempotent', async () => {
  const prepare = () => prepareSideChatHistory(history, new AbortController().signal)
  const replaced = await prepare()
  await rename(replaced.path, join(home, 'old'))
  await writeFile(replaced.path, 'replacement')
  replaced.release()
  expect(await readFile(replaced.path, 'utf8')).toBe('replacement')
  const extra = await prepare()
  const notes = join(dirname(extra.path), 'notes')
  await writeFile(notes, 'keep')
  extra.release()
  expect(await readFile(notes, 'utf8')).toBe('keep')
  expect(fs.existsSync(extra.path)).toBe(true)
  const clean = await prepare()
  clean.release()
  clean.release()
  expect(fs.existsSync(dirname(clean.path))).toBe(false)
})
