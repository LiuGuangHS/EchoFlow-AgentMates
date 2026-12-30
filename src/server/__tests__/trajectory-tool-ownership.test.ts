import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractDetailContent } from '../../../desktop/src/lib/trajectory/detailContent.js'
import { mergeRows } from '../../../desktop/src/lib/trajectory/mergeRows.js'
import { projectPhoneTrajectory, type TrajectoryPage, type TrajectoryRow, type TrajectoryRowDetail } from '../../shared/trajectory.js'
import { handleApiRequest } from '../router.js'
import { resetTrajectoryCachesForTests } from '../services/trajectoryService.js'

const session = '11111111-2222-4333-8444-555555555555'
const toolUseId = 'Agent:0'
const previousConfig = process.env.CLAUDE_CONFIG_DIR
let config: string
let transcript: string
let agents: string

beforeEach(async () => {
  config = await mkdtemp(join(tmpdir(), 'trajectory-tools-'))
  process.env.CLAUDE_CONFIG_DIR = config
  const project = join(config, 'projects', '-tmp-trajectory-tools')
  transcript = join(project, session + '.jsonl')
  agents = join(project, session, 'subagents')
  await mkdir(agents, { recursive: true })
})

afterEach(async () => {
  resetTrajectoryCachesForTests()
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  await rm(config, { recursive: true, force: true })
})

async function read<T = TrajectoryPage>(suffix = '', status = 200): Promise<T> {
  const url = new URL('/api/sessions/' + session + '/trajectory' + suffix, 'http://localhost')
  const response = await handleApiRequest(new Request(url), url)
  expect(response.status).toBe(status)
  return await response.json() as T
}

const call = (label: string, name = 'Agent') => ({
  type: 'assistant', uuid: 'issue-' + label, requestId: 'request-' + label,
  message: { role: 'assistant', id: 'shared', content: [
    { type: 'tool_use', id: toolUseId, name, input: { description: 'private ' + label } },
  ] },
})
const receipt = (label: string) => ({
  type: 'user', uuid: 'receipt-' + label,
  message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: toolUseId, content: 'result ' + label, is_error: label === 'A' },
  ] },
  toolUseResult: { agentId: 'child-' + label }, sourceToolAssistantUUID: 'issue-' + label,
})
const lines = (records: unknown[]) => records.map(record => JSON.stringify(record) + '\n').join('')
const padding = Array.from({ length: 998 }, (_, i) => ({ type: 'progress', uuid: 'progress-' + i }))
const loc = (row: TrajectoryRow) => row.loc.map(range => range.join('-')).join(',')
const tools = (rows: Iterable<TrajectoryRow>) => Array.from(rows).filter(row => row.kind === 'tool')

async function checkCalls(pages: TrajectoryPage[]) {
  let rows = new Map<string, TrajectoryRow>()
  let phone = new Map<string, TrajectoryRow>()
  for (const page of pages) {
    rows = mergeRows(rows, page.rows)
    const summary = projectPhoneTrajectory(projectPhoneTrajectory(page))
    expect(JSON.stringify(summary)).not.toMatch(/private|child-|issue-|receipt-|result [AB]|"agentId"|"toolUseId"/)
    phone = mergeRows(phone, summary.rows)
  }
  const calls = tools(rows.values()).sort((a, b) => a.loc[0]![0] - b.loc[0]![0])
  expect(calls).toHaveLength(2)
  expect(tools(phone.values())).toHaveLength(2)
  for (const [index, label] of ['A', 'B'].entries()) {
    const row = calls[index]!
    expect(row.id).toMatch(/^T:[0-9a-f]{64}$/)
    expect(row.toolUseId).toBe(toolUseId)
    expect(row.partial).toBeUndefined()
    expect(row.agentId).toBe('child-' + label)
    expect(row.isError).toBe(label === 'A' ? true : undefined)
    expect(rows.get(row.parentId!)?.requestId).toBe('request-' + label)
    const route = '/rows/' + encodeURIComponent(row.id) + '?loc='
    const detail = await read<TrajectoryRowDetail>(route + loc(row))
    expect(detail.entries.map(entry => entry.uuid)).toEqual(['issue-' + label, 'receipt-' + label])
    expect(extractDetailContent(row, detail.entries)).toMatchObject({
      toolInput: { description: 'private ' + label }, toolResult: 'result ' + label,
      toolResultStructured: { agentId: 'child-' + label },
    })
    await read(route + loc(calls[1 - index]!), 409)
  }
}

describe('trajectory tool ownership across HTTP reads', () => {
  it('keeps two individually unique calls on either side of the 1,000-record boundary', async () => {
    await writeFile(transcript, lines([call('A'), receipt('A'), call('B'), receipt('B'), ...padding]))
    const newest = await read()
    const older = await read('?cursor=' + newest.olderCursor)
    expect(tools(older.rows)).toHaveLength(1)
    expect(tools(newest.rows)).toHaveLength(1)
    await checkCalls([newest, older, newest])
    await checkCalls([older, newest, older])
  })

  it('joins reversed receipts to the right call across the cut and one-record live appends', async () => {
    await writeFile(transcript, lines([call('A')]))
    const pages = [await read()]
    for (const entry of [call('B'), receipt('B'), receipt('A')]) {
      await appendFile(transcript, lines([entry]))
      pages.push(await read('?after=' + pages.at(-1)!.tailToken))
    }
    await checkCalls([...pages, ...pages])
    await checkCalls([...pages].reverse())
    await writeFile(transcript, lines([call('A'), call('B'), ...padding, receipt('B'), receipt('A')]))
    const tail = await read()
    const head = await read('?cursor=' + tail.olderCursor)
    await checkCalls([tail, head])
    await checkCalls([head, tail])
  })

  it('keeps one unambiguous legacy call and its receipt together in either loading order', async () => {
    const legacyCall = { ...call('A'), uuid: undefined }
    const legacyReceipt = { ...receipt('A'), uuid: undefined, sourceToolAssistantUUID: undefined }
    await writeFile(transcript, lines([legacyCall]))
    const first = await read()
    await appendFile(transcript, lines([legacyReceipt]))
    const second = await read('?after=' + first.tailToken)
    for (const [a, b] of [[first, second], [second, first]] as const) {
      const rows = mergeRows(mergeRows(new Map(), a.rows), b.rows)
      const tool = rows.get('t:Agent:0')!
      expect(tool).toMatchObject({ inputSummary: 'private A', resultPreview: 'result A', agentId: 'child-A' })
      expect(tool.loc).toHaveLength(2)
      const detail = await read<TrajectoryRowDetail>('/rows/t%3AAgent%3A0?loc=' + loc(tool))
      expect(detail.entries.map(entry => entry.type)).toEqual(['assistant', 'user'])
      const phone = mergeRows(mergeRows(new Map(), projectPhoneTrajectory(a).rows), projectPhoneTrajectory(b).rows)
      expect(tools(phone.values())).toHaveLength(1)
    }
  })

  it('keeps two complete UUID-less pairs distinct when each page has one call', async () => {
    const pair = (label: string) => [
      { ...call(label), uuid: undefined },
      { ...receipt(label), uuid: undefined, sourceToolAssistantUUID: undefined },
    ]
    await writeFile(transcript, lines(pair('A')))
    const first = await read()
    await appendFile(transcript, lines(pair('B')))
    const second = await read('?after=' + first.tailToken)
    const rows = mergeRows(mergeRows(new Map(), second.rows), first.rows)
    const calls = tools(rows.values())
    expect(calls).toHaveLength(2)
    for (const row of calls) {
      const detail = await read<TrajectoryRowDetail>('/rows/' + encodeURIComponent(row.id) + '?loc=' + loc(row))
      expect(detail.entries).toHaveLength(2)
      expect(extractDetailContent(row, detail.entries).toolResult).toBe(row.resultPreview)
    }
  })

  it('still expands a legacy pair delivered in separate polls after the tool id is reused', async () => {
    await writeFile(transcript, lines([{ ...call('A'), uuid: undefined }]))
    const first = await read()
    await appendFile(transcript, lines([{ ...receipt('A'), uuid: undefined, sourceToolAssistantUUID: undefined }]))
    const result = await read('?after=' + first.tailToken)
    await appendFile(transcript, lines([call('B'), receipt('B')]))
    const last = await read('?after=' + result.tailToken)
    const rows = mergeRows(mergeRows(mergeRows(new Map(), first.rows), result.rows), last.rows)
    const calls = tools(rows.values())
    expect(calls).toHaveLength(2)
    for (const row of calls) {
      const detail = await read<TrajectoryRowDetail>('/rows/' + encodeURIComponent(row.id) + '?loc=' + loc(row))
      expect(detail.entries).toHaveLength(2)
      expect(extractDetailContent(row, detail.entries).toolResult).toBe(row.resultPreview)
    }
  })

  it('keeps unowned receipts separate when multiple legacy calls are outstanding across reads', async () => {
    const legacyCall = (label: string) => ({ ...call(label, 'Read'), uuid: undefined })
    const legacyResult = (label: string) => ({
      ...receipt(label), uuid: undefined, sourceToolAssistantUUID: undefined, toolUseResult: undefined,
    })
    await writeFile(transcript, lines([legacyCall('A'), legacyCall('B')]))
    const page = await read()
    let rows = mergeRows(new Map(), page.rows)
    let token = page.tailToken
    for (const label of ['B', 'A']) {
      await appendFile(transcript, lines([legacyResult(label)]))
      const next = await read('?after=' + token)
      token = next.tailToken
      rows = mergeRows(rows, next.rows)
    }
    const calls = tools(rows.values())
    expect(calls.map(row => row.resultPreview)).toEqual([undefined, undefined, 'result B', 'result A'])
    for (const row of calls) {
      const detail = await read<TrajectoryRowDetail>('/rows/' + encodeURIComponent(row.id) + '?loc=' + loc(row))
      expect(detail.entries).toHaveLength(1)
    }
    // Moving the cut between calls must not turn the newer call into the
    // sole candidate for a receipt whose issuer is unknown.
    await writeFile(transcript, lines([legacyCall('A'), legacyCall('B'), legacyResult('A'), ...padding]))
    const tail = await read()
    expect(tools(tail.rows).map(row => [row.toolName, row.resultPreview])).toEqual([
      ['Read', undefined], [undefined, 'result A'],
    ])
  })

  it('never lends a single launch file to both same-owner calls or overrides a real receipt', async () => {
    await writeFile(join(agents, 'agent-guessed.meta.json'), JSON.stringify({
      agentType: 'general-purpose', toolUseId, description: 'private A',
    }))
    await writeFile(transcript, lines([call('A'), call('B', 'Task')]))
    expect(tools((await read()).rows).map(row => row.agentId)).toEqual([undefined, undefined])
    await appendFile(transcript, lines([receipt('A')]))
    expect(tools((await read()).rows).map(row => row.agentId)).toEqual(['child-A', undefined])
  })

  it('checks launch uniqueness across pages and withdraws a provisional link after reuse', async () => {
    await writeFile(join(agents, 'agent-guessed.meta.json'), JSON.stringify({ agentType: 'Explore', toolUseId }))
    await writeFile(transcript, lines([call('A')]))
    const initial = await read()
    expect(tools(initial.rows)[0]?.agentId).toBe('guessed')
    await appendFile(transcript, lines([call('B'), ...padding, { type: 'progress' }]))
    const latest = await read('?after=' + initial.tailToken)
    expect(tools(latest.rows)[0]?.agentId).toBeUndefined()
    const merged = mergeRows(mergeRows(new Map(), initial.rows), latest.rows)
    expect(tools(merged.values()).map(row => row.agentId)).toEqual([undefined, undefined])
    const tail = await read()
    const head = await read('?cursor=' + tail.olderCursor)
    expect(tools([...head.rows, ...tail.rows]).map(row => row.agentId)).toEqual([undefined, undefined])
  })
})
