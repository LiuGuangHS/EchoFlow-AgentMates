import { afterEach, beforeEach, expect, test, spyOn } from 'bun:test'
import { mkdtemp, rm, writeFile, appendFile, rename } from 'node:fs/promises'
import * as fs from 'node:fs/promises'
import { workflowService } from './workflowService.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as workflowRuntime from '../../utils/workflows/runtime.js'
import { readWorkflowTranscriptProjection } from './workflowTranscriptProjection.js'

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'workflow-projection-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })
const launch = JSON.stringify({ toolUseResult: { runId: 'wf_run', taskId: 'task', taskType: 'local_workflow', status: 'async_launched' } }) + '\n'
const ordinaryRow = JSON.stringify({ type: 'user', message: { content: 'x'.repeat(8192) } }) + '\n'
const receipt = JSON.stringify({
  type: 'agentmates-task-notification',
  taskNotification: { taskId: 't', workflowRunId: 'wf_sample', status: 'completed' },
}) + '\n'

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

test('an unfinished UTF-8 tail can grow across chunks before the next record', async () => {
  const file = join(dir, 'tail.jsonl')
  const line = Buffer.from(JSON.stringify({ message: { content: '文'.repeat(64 * 1024) } }) + '\n')
  await writeFile(file, launch)
  let start = 0
  for (const end of [1, 60, 131073, line.length - 1, line.length]) {
    await appendFile(file, line.subarray(start, end))
    const result = await readWorkflowTranscriptProjection(file)
    expect(result.complete).toBe(end === line.length)
    expect(result.messages).toEqual([JSON.parse(launch)])
    expect(result.readBytes).toBe(start === 0 ? end + Buffer.byteLength(launch) : end)
    start = end
  }
  await appendFile(file, receipt)
  const result = await readWorkflowTranscriptProjection(file)
  expect(result.readBytes).toBe(Buffer.byteLength(receipt))
  expect(result.messages).toEqual([JSON.parse(launch), JSON.parse(receipt)])
})

test.each([false, true])('concurrent growth with a rewritten prefix (%s) is checked before publication', async rewrite => {
  const file = join(dir, 'race.jsonl')
  const contents = ordinaryRow.repeat(40) + receipt
  await writeFile(file, contents)
  const realStat = fs.stat
  const grow = spyOn(fs, 'stat').mockImplementationOnce((async (...args: Parameters<typeof realStat>) => {
    if (rewrite) await writeFile(file, contents.slice(0, 512) + '\u0000' + contents.slice(513))
    await appendFile(file, launch)
    return realStat(...args)
  }) as typeof realStat)
  try {
    const scan = readWorkflowTranscriptProjection(file)
    if (rewrite) await expect(scan).rejects.toMatchObject({ code: 'WORKFLOW_HISTORY_INCOMPLETE' })
    else expect((await scan).messages).toEqual([JSON.parse(receipt)])
  } finally {
    grow.mockRestore()
  }
  const current = await readWorkflowTranscriptProjection(file)
  expect(current.complete).toBe(!rewrite)
  expect(current.messages).toEqual([JSON.parse(receipt), JSON.parse(launch)])
})

test.each([0, 512, 7301])('damage at byte %i of an ordinary record before growth invalidates a cached terminal', async offset => {
  const file = join(dir, 'session.jsonl')
  const prefix = ordinaryRow.repeat(240) + receipt + ordinaryRow.repeat(80)
  const suffix = ordinaryRow.repeat(320)
  await writeFile(file, prefix + ordinaryRow + suffix)
  const original = await fs.stat(file)
  const initial = await readWorkflowTranscriptProjection(file)
  expect(initial.complete).toBe(true)
  expect(initial.readBytes).toBe(5_277_476)
  expect(Buffer.byteLength(prefix)).toBe(2_634_683)

  const damaged = prefix + ordinaryRow.slice(0, offset) + '\u0000' + ordinaryRow.slice(offset + 1) + suffix + '{}\n'
  await writeFile(file, damaged)
  expect((await fs.stat(file)).ino).toBe(original.ino)
  const warm = await readWorkflowTranscriptProjection(file)
  const copy = join(dir, 'cold.jsonl')
  await writeFile(copy, damaged)
  const cold = await readWorkflowTranscriptProjection(copy)
  expect(cold.readBytes).toBe(5_277_479)
  expect(cold.complete).toBe(false)
  expect(warm.complete).toBe(cold.complete)
  expect(warm.messages).toEqual(cold.messages)
  expect((await readWorkflowTranscriptProjection(file)).readBytes).toBe(0)
})

test('in-place edits refresh only the affected workflow history without dispatching work', async () => {
  const project = join(dir, 'project')
  const file = join(project, 'edited.jsonl')
  for (const session of ['edited', 'healthy']) {
    const scripts = join(project, session, 'workflows')
    await fs.mkdir(scripts, { recursive: true })
    await writeFile(join(scripts, 'audit.wf_sample.js'), "export const meta = { name: 'audit' }\nreturn 1")
    await writeFile(join(project, session + '.jsonl'), ordinaryRow.repeat(12))
  }
  const roots = spyOn(workflowService as unknown as { projectsDir(): string }, 'projectsDir').mockReturnValue(dir)
  const execute = spyOn(workflowRuntime, 'executeWorkflowScript').mockImplementation(() => {
    throw new Error('Reading workflow history must never execute the workflow')
  })
  try {
    const statuses = async () => {
      const runs = await workflowService.listRuns()
      return Object.fromEntries(runs.map(run => [run.sessionId, run.status]))
    }
    expect(await statuses()).toEqual({ edited: 'running', healthy: 'running' })
    const handle = await fs.open(file, 'r+')
    try {
      const replacement = receipt.trimEnd().padEnd(ordinaryRow.length - 1)
      await handle.write(replacement, Buffer.byteLength(ordinaryRow) * 3)
      await appendFile(file, '{}\n')
      expect(await statuses()).toEqual({ edited: 'completed', healthy: 'running' })
      await handle.write('!', Buffer.byteLength(ordinaryRow) * 8)
      await appendFile(file, '{}\n')
    } finally {
      await handle.close()
    }
    const incomplete = { statusCode: 503, code: 'WORKFLOW_HISTORY_INCOMPLETE' }
    for (let poll = 0; poll < 2; poll++) {
      expect(await statuses()).toEqual({ edited: 'unknown', healthy: 'running' })
      await expect(workflowService.getRun('edited', 'wf_sample')).rejects.toMatchObject(incomplete)
      await expect(workflowService.reconstructSessionRuns('edited')).rejects.toMatchObject(incomplete)
    }
    expect(execute).not.toHaveBeenCalled()
  } finally {
    execute.mockRestore()
    roots.mockRestore()
  }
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
