import { afterEach, beforeEach, expect, test, spyOn } from 'bun:test'
import { mkdtemp, rm, writeFile, appendFile, rename } from 'node:fs/promises'
import * as fs from 'node:fs/promises'
import { workflowService } from './workflowService.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readWorkflowTranscriptProjection } from './workflowTranscriptProjection.js'

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'workflow-projection-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })
const launch = JSON.stringify({ toolUseResult: { runId: 'wf_run', taskId: 'task', taskType: 'local_workflow', status: 'async_launched' } }) + '\n'

test('a cancelled reader does not interrupt a shared projection or poison the next read', async () => {
  const file = join(dir, 'cancel.jsonl')
  await writeFile(file, launch)
  const first = new AbortController()
  const cancelled = readWorkflowTranscriptProjection(file, first.signal)
  const other = readWorkflowTranscriptProjection(file)
  first.abort()
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
  expect((await other).messages).toHaveLength(1)

  await appendFile(file, launch)
  const last = new AbortController()
  const alone = readWorkflowTranscriptProjection(file, last.signal)
  last.abort()
  await expect(alone).rejects.toMatchObject({ name: 'AbortError' })
  expect((await readWorkflowTranscriptProjection(file)).messages).toHaveLength(2)
})

test('a transcript replaced during a scan cannot publish a stale projection', async () => {
  const file = join(dir, 'race.jsonl')
  await writeFile(file, launch)
  await writeFile(file + '.replacement', '{}\n')
  const realStat = fs.stat
  const replace = spyOn(fs, 'stat').mockImplementationOnce((async (...args: Parameters<typeof realStat>) => {
    await fs.rename(file + '.replacement', file)
    return realStat(...args)
  }) as typeof realStat)
  try {
    await expect(readWorkflowTranscriptProjection(file)).rejects.toMatchObject({ code: 'WORKFLOW_HISTORY_INCOMPLETE' })
  } finally {
    replace.mockRestore()
  }
  expect((await readWorkflowTranscriptProjection(file)).messages).toEqual([])
})

test('large histories without workflows retain no bodies and subsequent polls read zero bytes', async () => {
  const file = join(dir, 'session.jsonl')
  await writeFile(file, (JSON.stringify({ message: { content: 'x'.repeat(8192) } }) + '\n').repeat(640))
  const [first, concurrent] = await Promise.all([readWorkflowTranscriptProjection(file), readWorkflowTranscriptProjection(file)])
  expect(first).toBe(concurrent)
  expect(first.complete).toBe(true)
  expect(first.messages).toEqual([])
  expect(first.readBytes).toBeGreaterThan(5 * 1024 * 1024)
  expect((await readWorkflowTranscriptProjection(file)).readBytes).toBe(0)
  await appendFile(file, launch)
  const appended = await readWorkflowTranscriptProjection(file)
  expect(appended.readBytes).toBe(Buffer.byteLength(launch))
  expect(appended.messages).toHaveLength(1)
})

test.each(['repair', 'damage', 'replace', 'join'])(
  'a same-inode middle %s plus growth matches a cold read',
  async change => {
    const file = join(dir, 'session.jsonl')
    const padding = (JSON.stringify({ message: { content: '文'.repeat(2048) } }) + '\n').repeat(24)
    const terminal = JSON.stringify({
      type: 'agentmates-task-notification',
      taskNotification: { taskId: 'task', status: 'completed' },
    }) + '\n'
    const broken = '!' + terminal.slice(1)
    await writeFile(file, padding + (change === 'repair' ? broken : terminal) + padding)
    const original = await fs.stat(file)
    const initial = await readWorkflowTranscriptProjection(file)
    expect(initial.complete).toBe(change !== 'repair')
    await appendFile(file, launch)
    const appended = await readWorkflowTranscriptProjection(file)
    expect(appended.readBytes).toBe(Buffer.byteLength(launch))
    expect(appended.complete).toBe(initial.complete)

    let middle = terminal
    if (change === 'damage') middle = broken
    if (change === 'replace') middle = terminal.replace('completed', 'failed').replace('\n', '   \n')
    const prefix = change === 'join' ? padding.slice(0, -1) + ' ' : padding
    const changed = prefix + middle + padding + launch + '{}\n'
    await writeFile(file, changed)
    expect((await fs.stat(file)).ino).toBe(original.ino)
    const warm = await readWorkflowTranscriptProjection(file)
    const copy = join(dir, 'copy.jsonl')
    await writeFile(copy, changed)
    const cold = await readWorkflowTranscriptProjection(copy)
    expect(cold.complete).toBe(change !== 'damage' && change !== 'join')
    expect(warm.complete).toBe(cold.complete)
    expect(warm.messages).toEqual(cold.messages)
    expect((await readWorkflowTranscriptProjection(file)).readBytes).toBe(0)
  },
)

test('retains structured launch, persisted terminal and XML terminal evidence', async () => {
  const file = join(dir, 'session.jsonl')
  const terminal = { type: 'agentmates-task-notification', taskNotification: { taskId: 'task', status: 'completed' } }
  const xml = { message: { content: [{ type: 'text', text: '<task-notification><task-id>task</task-id><status>completed</status></task-notification>' }] } }
  await writeFile(file, launch + JSON.stringify(terminal) + '\n' + JSON.stringify(xml) + '\n')
  expect((await readWorkflowTranscriptProjection(file)).messages).toEqual([JSON.parse(launch), terminal, xml])
  await writeFile(join(dir, 'replacement'), '{}\n')
  await rename(join(dir, 'replacement'), file)
  expect((await readWorkflowTranscriptProjection(file)).messages).toEqual([])
})

test('oversized records and excessive lifecycle evidence explicitly report incomplete', async () => {
  const file = join(dir, 'session.jsonl')
  await writeFile(file, JSON.stringify({ toolUseResult: { taskType: 'local_workflow', body: 'x'.repeat(2 * 1024 * 1024) } }) + '\n')
  expect((await readWorkflowTranscriptProjection(file)).complete).toBe(false)
  expect((await readWorkflowTranscriptProjection(file)).readBytes).toBe(0)
  await writeFile(file, launch.repeat(10_001))
  const projection = await readWorkflowTranscriptProjection(file)
  expect(projection.complete).toBe(false)
  expect(projection.messages).toHaveLength(10_000)
})

test('recovers when an oversized middle record is split into valid records before an append', async () => {
  const file = join(dir, 'oversized.jsonl')
  const padding = JSON.stringify({ content: 'x'.repeat(8192) }) + '\n'
  const lines = padding.repeat(130)
  await writeFile(file, padding + lines.replaceAll('\n', ' ') + '\n' + padding)
  expect((await readWorkflowTranscriptProjection(file)).complete).toBe(false)
  await writeFile(file, padding + lines + '\n' + padding + launch)
  const current = await readWorkflowTranscriptProjection(file)
  expect(current.complete).toBe(true)
  expect(current.messages).toEqual([JSON.parse(launch)])
})

test('workflow reconstruction consumes projected evidence without a whole-file read fallback', async () => {
  const file = join(dir, 'session.jsonl')
  await writeFile(file, launch)
  const readAll = spyOn(fs, 'readFile').mockImplementation(() => { throw new Error('Unbounded read forbidden') })
  try {
    const lifecycle = await (workflowService as unknown as {
      readSessionWorkflowLifecycle(id: string, dirs: Array<{ sessionId: string; dir: string }>): Promise<{ launchesByRunId: Map<string, unknown> }>
    }).readSessionWorkflowLifecycle('session', [{ sessionId: 'session', dir: join(dir, 'session') }])
    expect(lifecycle.launchesByRunId.has('wf_run')).toBe(true)
    expect(readAll).not.toHaveBeenCalled()
  } finally { readAll.mockRestore() }
})

test('retains persisted notifications recorded under the EchoFlow type', async () => {
  const file = join(dir, 'echoflow-type.jsonl')
  const terminal = { type: 'echoflow-code-task-notification', taskNotification: { taskId: 'task', status: 'completed' } }
  await writeFile(file, JSON.stringify(terminal) + '\n')
  expect((await readWorkflowTranscriptProjection(file)).messages).toEqual([terminal])
})

test('interprets EchoFlow-typed notifications as terminal evidence', async () => {
  const file = join(dir, 'session.jsonl')
  const terminal = { type: 'echoflow-code-task-notification', taskNotification: { taskId: 'task', status: 'completed', summary: 'done' } }
  await writeFile(file, JSON.stringify(terminal) + '\n')
  const lifecycle = await (workflowService as unknown as {
    readSessionWorkflowLifecycle(id: string, dirs: Array<{ sessionId: string; dir: string }>): Promise<{ terminals: Array<{ taskId: string; status: string; summary?: string }> }>
  }).readSessionWorkflowLifecycle('session', [{ sessionId: 'session', dir: join(dir, 'session') }])
  expect(lifecycle.terminals).toMatchObject([{ taskId: 'task', status: 'completed', summary: 'done' }])
})

test('XML owner-agent-id takes precedence over the transcript owner', async () => {
  const subagents = join(dir, 'session', 'subagents')
  await fs.mkdir(subagents, { recursive: true })
  const xmlText = '<task-notification><task-id>task</task-id><status>completed</status><owner-agent-id>xml-owner</owner-agent-id></task-notification>'
  await writeFile(join(subagents, 'agent-transcript-owner.jsonl'), JSON.stringify({ message: { content: [{ type: 'text', text: xmlText }] } }) + '\n')
  const lifecycle = await (workflowService as unknown as {
    readSessionWorkflowLifecycle(id: string, dirs: Array<{ sessionId: string; dir: string }>): Promise<{ terminals: Array<{ taskId: string; ownerAgentId?: string }> }>
  }).readSessionWorkflowLifecycle('session', [{ sessionId: 'session', dir: join(dir, 'session') }])
  expect(lifecycle.terminals).toMatchObject([{ taskId: 'task', ownerAgentId: 'xml-owner' }])
})
