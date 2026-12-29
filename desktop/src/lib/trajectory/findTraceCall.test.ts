import { describe, expect, it, vi } from 'vitest'
import type { TraceCallRecord } from '../../types/trace'
import type { TraceCallsNear } from '../../types/trajectory'
import { findTraceCallForRow, scoreTraceCall } from './findTraceCall'
import { makeRow } from './trajectoryFixtures'

function at(seconds: number) {
  return new Date(Date.UTC(2026, 9, 4, 10, 0, 0) + seconds * 1000).toISOString()
}

function call(id: string, start: number, end: number, model = 'm'): TraceCallRecord {
  return {
    id,
    sessionId: 's',
    source: 'anthropic',
    model,
    status: 'ok',
    startedAt: at(start),
    completedAt: at(end),
    durationMs: (end - start) * 1000,
    request: { method: 'POST', url: '', headers: {}, body: { contentType: 'json', bytes: 0, sha256: '', preview: '', truncated: false } },
  } as TraceCallRecord
}

describe('scoreTraceCall', () => {
  const row = makeRow({ id: 'a:1', kind: 'assistant', startTs: at(100), ts: at(104), endTs: at(110), model: 'm' })

  it('rejects calls that started after the response began (beyond clock-skew slack)', () => {
    expect(scoreTraceCall(call('late', 107, 110), row)).toBeNull()
  })

  it('prefers the call that completed closest to the last response block', () => {
    const close = scoreTraceCall(call('close', 100, 110), row)!
    const far = scoreTraceCall(call('far', 100, 104), row)!
    expect(close).toBeLessThan(far)
  })

  it('keeps parallel main, workflow and agent exchanges scoped to the selected transcript', async () => {
    const main = { ...call('main', 100, 110), querySource: 'sdk' }
    const worker = { ...call('worker', 100, 108), querySource: 'agent:builtin', agentId: 'agent-child' }
    const workflow = { ...call('workflow', 100, 110), querySource: 'workflow_agent' }
    const options = { agentId: 'child' }
    expect(scoreTraceCall(worker, row)).toBeNull()
    expect(scoreTraceCall(workflow, row)).toBeNull()
    expect(scoreTraceCall(main, row, options)).toBeNull()
    expect(scoreTraceCall(worker, row, { agentId: 'other' })).toBeNull()
    expect(scoreTraceCall(call('old', 100, 101), row, options)).toBeNull()
    expect(scoreTraceCall(workflow, row, options)!).toBeLessThan(scoreTraceCall(call('legacy', 100, 110), row, options)!)
    const result = await findTraceCallForRow(row, async () => ({
      captured: true, calls: [main, workflow, { ...worker, status: 'error' }], locs: { worker: '20-80' },
    }), options)
    expect(result).toMatchObject({ status: 'matched', call: { id: 'worker' }, at: '20-80' })
  })

  it('uses an explicit request id before time proximity for overlapping tool rounds', async () => {
    const near = { ...call('unrelated', 100, 110), metadata: { requestId: 'req-b' } }
    const exact = { ...call('round', 100, 109), metadata: { requestId: 'req-a' } }
    const result = await findTraceCallForRow({ ...row, requestId: 'req-a' },
      async () => ({ captured: true, calls: [near, exact] }))
    expect(result).toMatchObject({ status: 'matched', call: { id: 'round' } })
  })

  it('leaves equally plausible parallel worker requests unmatched without an owner', async () => {
    const calls = ['first', 'second'].map(id => ({ ...call(id, 100, 110), querySource: 'workflow_agent' }))
    const lookup = () => Promise.resolve({ captured: true, calls })
    expect(await findTraceCallForRow(row, lookup, { agentId: 'nested' })).toEqual({ status: 'unmatched' })
  })

  it('penalizes a different model, so a parallel side query does not win', () => {
    const same = scoreTraceCall(call('same', 100, 111, 'm'), row)!
    const other = scoreTraceCall(call('other', 100, 110, 'haiku'), row)!
    expect(same).toBeLessThan(other)
  })
})

describe('findTraceCallForRow', () => {
  const row = makeRow({ id: 'a:x', kind: 'assistant', startTs: at(7350), ts: at(7355), endTs: at(7358), model: 'm' })

  it('asks the server for calls around the request window and picks the best', async () => {
    const load = vi.fn(async (): Promise<TraceCallsNear> => ({
      captured: true,
      revisionToken: 'rev',
      calls: [call('before', 7340, 7349), call('match', 7350, 7358), call('parallel', 7351, 7400)],
    }))
    const result = await findTraceCallForRow(row, load)
    expect(result).toMatchObject({ status: 'matched', call: { id: 'match' }, revisionKey: 'rev' })
    expect(load).toHaveBeenCalledTimes(1)
    const [from, to] = load.mock.calls[0] as unknown as [string, string]
    // The window starts before the request (skew slack) and ends just after the first block.
    expect(Date.parse(from)).toBe(Date.parse(at(7348)))
    expect(Date.parse(to)).toBe(Date.parse(at(7357)))
  })

  it('tells "never captured" apart from "captured but no match"', async () => {
    expect(await findTraceCallForRow(row, async () => ({ captured: false, calls: [] }))).toEqual({ status: 'uncaptured' })
    expect(await findTraceCallForRow(row, async () => ({ captured: true, calls: [call('late', 9000, 9001)] }))).toEqual({ status: 'unmatched' })
  })

  const round = { ...call('round', 7350, 7357), metadata: { requestId: 'req-a' } }
  const other = { ...call('other', 7350, 7358), metadata: { requestId: 'req-b' } }
  const legacy = call('legacy', 7350, 7358)
  const identified = { ...row, requestId: 'req-a' }

  it('requires a unique request match in a limited window, including when the owner is known', async () => {
    const agent = { agentId: 'worker' }
    const candidates = Array.from({ length: 50 }, (_, index) => ({
      ...legacy, id: 'other' + index, metadata: agent,
    }))
    const load = async () => ({ captured: true, limited: true, calls: candidates })
    expect(await findTraceCallForRow(identified, load, agent)).toEqual({ status: 'unmatched' })
    const found = await findTraceCallForRow(identified, async () => ({
      captured: true, limited: true, calls: [other, round], locs: { round: '12-90' },
    }))
    expect(found).toMatchObject({ status: 'matched', call: { id: 'round' }, at: '12-90' })
    expect(await findTraceCallForRow(row, async () => ({
      captured: true, limited: true, calls: [other],
    }))).toEqual({ status: 'unmatched' })
  })

  it('does not use order or a one-second lead to settle ambiguous parallel calls', async () => {
    for (const calls of [[round, other], [other, round], [other, legacy]]) {
      expect(await findTraceCallForRow(row, async () => ({ captured: true, calls }))).toEqual({ status: 'unmatched' })
    }
    const duplicate = { ...other, metadata: round.metadata }
    expect(await findTraceCallForRow(identified, async () => ({
      captured: true, calls: [duplicate, round],
    }))).toEqual({ status: 'unmatched' })
  })

  it('rejects contradictory identities and side queries even when their time matches', async () => {
    const response = { status: 200, headers: { 'Request-ID': 'req-b' }, body: round.request.body }
    for (const candidate of [
      other,
      { ...round, response },
      { ...round, querySource: 'compact' },
      { ...round, querySource: 'agent:builtin:Explore' },
    ]) {
      expect(await findTraceCallForRow(identified, async () => ({ captured: true, calls: [candidate] })))
        .toEqual({ status: 'unmatched' })
    }
  })

  it('does not substitute an anonymous neighbor for a missing or out-of-scope request', async () => {
    for (const conflict of [other, { ...round, agentId: 'agent-b' }]) {
      const load = async () => ({ captured: true, calls: [conflict, legacy] })
      expect(await findTraceCallForRow(identified, load)).toEqual({ status: 'unmatched' })
    }
    expect(await findTraceCallForRow(identified, async () => ({ captured: true, calls: [legacy] })))
      .toMatchObject({ status: 'matched', call: { id: 'legacy' }, exact: false })
  })

  it('rejects a main-thread source even when its agent field matches the selected worker', async () => {
    const main = { ...round, querySource: 'sdk', agentId: 'agent-a' }
    expect(await findTraceCallForRow(identified, async () => ({ captured: true, calls: [main] }), { agentId: 'a' }))
      .toEqual({ status: 'unmatched' })
  })

  it('keeps a single legacy or proxy call when the transcript has a locally generated id', async () => {
    const proxy = { ...legacy, source: 'proxy' as const, metadata: { requestId: 'upstream-id' } }
    for (const candidate of [legacy, proxy]) {
      const found = await findTraceCallForRow({ ...row, requestId: 'local:fixture' },
        async () => ({ captured: true, calls: [candidate] }))
      expect(found).toMatchObject({ status: 'matched', call: { id: 'legacy' } })
    }
  })

  it('does not treat a direct request id as an independent proxy id', async () => {
    const local = { ...row, requestId: 'local:fixture' }
    expect(await findTraceCallForRow(local, async () => ({ captured: true, calls: [round] })))
      .toEqual({ status: 'unmatched' })
  })

  it('does not infer early completion from a missing end time and duration', async () => {
    for (const status of [undefined, 'pending', 'ok'] as const) {
      const incomplete = { ...legacy, status, completedAt: undefined, durationMs: undefined }
      const load = async () => ({ captured: true, calls: [incomplete] })
      expect(await findTraceCallForRow(row, load)).toMatchObject({ status: 'matched', call: { id: 'legacy' } })
    }
  })
})
