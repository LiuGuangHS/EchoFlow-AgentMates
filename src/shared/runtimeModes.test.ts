import { describe, expect, test } from 'bun:test'
import { runtimeApproval } from './runtimeModes.js'

describe('runtime approval choices', () => {
  const ids = { runId: 'run', turnId: 'turn', requestId: 'request' }
  const once = { id: 'once', effect: 'allow-once', label: 'Allow once' }
  const always = { id: 'always', effect: 'allow-always', label: '  Allow in this folder  ' }
  const deny = { id: 'deny', effect: 'deny', label: 'Deny' }
  const approval = { kind: 'tool', options: [once, always, deny] }

  test('binds the choices to the runtime request and only offers persistence for a tool', () => {
    expect(runtimeApproval({ ...ids, toolUseId: 'tool', approval })).toEqual({
      runId: 'run', requestId: 'runtime:turn:request', toolUseId: 'tool',
      kind: 'tool', allow: true, deny: true, alwaysLabel: 'Allow in this folder',
    })
    expect(runtimeApproval({ ...ids, toolUseId: ' ', approval: { ...approval, kind: 'user-input' } })).toEqual({
      runId: 'run', requestId: 'runtime:turn:request', kind: 'user-input', allow: true, deny: true,
    })
  })

  test('drops incomplete identities and unsupported requests', () => {
    for (const key of ['runId', 'turnId', 'requestId']) {
      expect(runtimeApproval({ ...ids, [key]: ' ', approval })).toBeUndefined()
    }
    expect(runtimeApproval(ids)).toBeUndefined()
    expect(runtimeApproval({ ...ids, approval: { ...approval, kind: 'other' } })).toBeUndefined()
  })

  test('checks each effect and option ID independently, including IDs shared with unknown effects', () => {
    const options = [once, { ...once, id: 'duplicate' }, deny, always, { ...always, effect: 'other' }]
    expect(runtimeApproval({ ...ids, approval: { kind: 'tool', options } })).toEqual({
      runId: 'run', requestId: 'runtime:turn:request', kind: 'tool', allow: false, deny: true,
    })
    const incomplete = [once, { ...deny, id: '' }, { ...always, label: ' ' }]
    expect(runtimeApproval({ ...ids, approval: { kind: 'tool', options: incomplete } })).toEqual({
      runId: 'run', requestId: 'runtime:turn:request', kind: 'tool', allow: true, deny: false,
    })
  })
})
