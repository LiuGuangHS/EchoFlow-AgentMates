import { expect, test } from 'bun:test'
import { projectPhoneTrajectory, type TrajectoryPage, type TrajectoryRow } from './trajectory'

const paging = {
  olderCursor: 'older', tailToken: 'tail', historyComplete: false,
  turnBase: 2, omittedOversizedEntries: 1, sourceMissing: false,
}
const at = { turn: 3, ts: '2026-10-04T10:01:00Z' }

test('phone trajectories keep merge metadata and counters but strip private content and snapshots', () => {
  const reply = {
    messageId: 'reply', requestId: 'round', durationMs: 640,
    startTs: '2026-10-04T10:00:59.500Z', endTs: '2026-10-04T10:01:00.140Z',
  }
  const counters = { input: 20, output: 5, cacheRead: 2, cacheWrite: 0 }
  const usage = { ...counters, extra: 'private usage' }
  const tool = { parentId: 'a:reply', toolName: 'Bash', resultTs: '2026-10-04T10:01:01Z', isError: true }
  const snapshots: TrajectoryRow[] = [
    { ...at, id: 's:1', kind: 'system', loc: [], preview: 'private system' },
    {
      ...at, id: 's:2', kind: 'context', loc: [], preview: 'private context',
      snapshot: { scope: 'main', change: 'context', ctx: 'private hash' },
    },
  ]
  const rows: TrajectoryRow[] = [
    ...snapshots,
    { ...at, id: 'u:1', kind: 'user', loc: [[0, 10]], preview: 'private prompt' },
    { ...at, id: 'c:1', kind: 'context', loc: [], preview: 'private attachment' },
    {
      ...at, id: 'a:reply', kind: 'assistant', loc: [[10, 50], [50, 80]], ...reply, usage,
      preview: 'private reply', model: 'private model', ttftMs: 500, tokensPerSecond: 8,
    },
    {
      ...at, id: 't:1', kind: 'tool', loc: [[80, 120]], ...tool, preview: 'private command',
      inputPreview: 'private arguments', inputSummary: 'private path', resultPreview: 'private result',
    },
  ]
  const page = {
    ...paging, rows, snapshots, path: 'private transcript',
    requestMetrics: [{ requestId: 'earlier', durationMs: 99, extra: 'private metric' }],
  }
  const projected = projectPhoneTrajectory(page)

  expect(JSON.stringify(projected)).not.toContain('private')
  expect(projected).toEqual({
    ...paging, snapshots: [], requestMetrics: [{ requestId: 'earlier', durationMs: 99 }],
    rows: [
      { ...at, id: 'u:1', kind: 'user', loc: [[0, 0]], preview: '' },
      { ...at, id: 'c:1', kind: 'context', loc: [], preview: '' },
      { ...at, id: 'a:reply', kind: 'assistant', loc: [[10, 10]], preview: '', ...reply, usage: counters },
      { ...at, id: 't:1', kind: 'tool', loc: [[80, 80]], preview: '', ...tool },
    ],
  })
})

test('phone request metrics retain only request IDs and finite durations, including zero', () => {
  const requestMetrics = [
    { requestId: 'round', durationMs: 640, ttftMs: 21, tokensPerSecond: 8, preview: 'private trace' },
    { requestId: 'missing', ttftMs: 12 },
    { requestId: 'nan', durationMs: NaN },
    { requestId: 'infinite', durationMs: Infinity },
    { requestId: 'zero', durationMs: 0 },
  ]
  expect(projectPhoneTrajectory({ ...paging, rows: [], requestMetrics }).requestMetrics).toEqual([
    { requestId: 'round', durationMs: 640 },
    { requestId: 'zero', durationMs: 0 },
  ])
})

test('phone tool identity accepts only the opaque call digest and drops launch provenance', () => {
  const toolCallId = 'T:' + 'a'.repeat(64)
  const row = {
    ...at, kind: 'tool' as const, id: 't:1', toolUseId: 'private-tool', loc: [], preview: 'private command',
    agentId: 'private-child', agentIdFromMetadata: true, toolCallId,
  }
  const safe = projectPhoneTrajectory({ ...paging, rows: [
    row, { ...row, id: 't:2', toolCallId: 'T:private-owner' },
  ] })
  expect(safe.rows[0]?.toolCallId).toBe(toolCallId)
  expect(safe.rows[1]?.toolCallId).toBeUndefined()
  expect(JSON.stringify(safe)).not.toMatch(/private|agentIdFromMetadata|toolUseId/)
  expect(projectPhoneTrajectory(safe)).toEqual(safe)
})

test('legacy phone pages default missing offsets and distinguish completed tools from pending ones', () => {
  const tool = { ...at, kind: 'tool', toolName: 'Write', preview: 'private command' }
  const legacy = {
    olderCursor: null, tailToken: 'tail', historyComplete: true,
    rows: [
      { ...tool, id: 't:1', resultPreview: 'private result' },
      { ...tool, id: 't:2', loc: [], resultPreview: 'private result', resultTs: '' },
      { ...tool, id: 't:3', loc: [], resultOmittedBytes: 4096 },
      { ...tool, id: 't:4', loc: [] },
    ],
  }
  const projected = projectPhoneTrajectory(legacy as TrajectoryPage)
  expect(projected).toMatchObject({ turnBase: null, omittedOversizedEntries: 0, snapshots: [] })
  expect(projected.requestMetrics).toBeUndefined()
  expect(projected.rows.map(row => row.resultPreview)).toEqual(['…', '…', undefined, undefined])
  expect(projected.rows[0].loc).toEqual([])
  expect(projected.rows[2].resultOmittedBytes).toBe(4096)
  expect(JSON.stringify(projected)).not.toContain('private')
})
