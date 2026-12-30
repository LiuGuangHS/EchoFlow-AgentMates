import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { expect, test } from 'bun:test'
import { ApprovalDrafts } from './decision/approvalDraft'

test('only unchanged pending requests can recover editable input after another card takes focus', () => {
  const drafts = new ApprovalDrafts()
  const request = {
    type: 'permission_request' as const, requestId: 'same', requestInstanceId: 'first',
    toolName: 'Read', agentId: 'sam@one', toolUseId: 'tool', parentToolUseId: 'parent', input: { path: 'file' },
  }
  const other = { ...request, requestId: 'other' }
  const draft = drafts.forRequest(request)
  draft.current.note = 'revise'
  drafts.reconcile([other, { ...request, input: { ...request.input }, autoAnswerDeadline: null }])
  expect(drafts.forRequest(other).current.note).toBe('')
  expect(drafts.forRequest(request)).toBe(draft)
  for (const change of [
    { requestInstanceId: 'next' }, { toolUseId: 'next' }, { parentToolUseId: 'next' },
    { toolName: 'Write' }, { agentId: 'sam@two' }, { input: { path: 'next' } },
  ]) {
    drafts.forRequest(request).current.note = 'private'
    const replacement = { ...request, ...change }
    drafts.reconcile([replacement])
    expect(drafts.forRequest(replacement).current.note).toBe('')
    drafts.reconcile([request])
  }
  drafts.forRequest(request).current.note = 'resolved'
  drafts.reconcile([])
  expect(drafts.forRequest(request).current.note).toBe('')
})

test('Approval unlocks only its definite rejection, not unrelated errors or uncertain outcomes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mobile-approval-render-'))
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    let state, rendered
    mock.module(${JSON.stringify(import.meta.resolve('react'))}, () => ({
      useState: (initial) => {
        state ??= initial
        return [state, (next) => { state = next }]
      },
    }))
    const jsx = (type, props) => ({ type, props })
    mock.module(${JSON.stringify(import.meta.resolve('react/jsx-dev-runtime'))}, () => ({ jsxDEV: jsx }))
    mock.module(${JSON.stringify(import.meta.resolve('react/jsx-runtime'))}, () => ({ jsx, jsxs: jsx }))
    mock.module(${JSON.stringify(import.meta.resolve('./kit'))}, () => ({ Card: 'Card', Mono: 'Mono', useColors: () => ({}) }))
    mock.module(${JSON.stringify(import.meta.resolve('./Text'))}, () => ({ Text: 'Text' }))
    mock.module(${JSON.stringify(import.meta.resolve('./decision/PlanDecision'))}, () => ({ PlanDecision: 'PlanDecision' }))
    mock.module(${JSON.stringify(import.meta.resolve('./decision/PlanDocument'))}, () => ({ PlanDocument: 'PlanDocument' }))
    mock.module(${JSON.stringify(import.meta.resolve('./decision/QuestionDecision'))}, () => ({ QuestionDecision: 'QuestionDecision' }))
    mock.module(${JSON.stringify(import.meta.resolve('./decision/ToolDecision'))}, () => ({ ToolDecision: 'ToolDecision' }))
    const { Approval } = require(${JSON.stringify(import.meta.resolve('./Approval'))})
    let sends = 0
    const props = { request: { requestId: 'r', toolName: 'Read', input: {} }, ready: true, send: () => { sends++; return true } }
    const render = () => { rendered = Approval(props).props; return rendered }
    render().respond({ allowed: true })
    assert.equal(render().sent, true)
    props.serverError = { message: 'unrelated', code: 'RUNTIME_CONFIG_INVALID', requestId: 'other', permissionType: 'tool', approvalOutcome: 'rejected' }
    render()
    assert.equal(render().sent, true, 'unrelated rejection must not unlock')
    props.serverError = { ...props.serverError, requestId: 'r', approvalOutcome: 'uncertain' }
    render()
    assert.equal(render().sent, true, 'uncertain effect must not unlock')
    props.ready = false
    render()
    props.ready = true
    render()
    assert.equal(render().sent, true, 'reconnect alone must not replay an uncertain effect')
    props.serverError = { ...props.serverError, approvalOutcome: 'rejected' }
    render()
    assert.equal(render().sent, false, 'definite correlated rejection unlocks')
    render().respond({ allowed: true })
    assert.equal(render().sent, true)
    props.request = { ...props.request, requestId: 'next' }
    render()
    assert.equal(render().sent, false, 'a new owner request starts actionable')
    props.request = { ...props.request, toolName: 'AskUserQuestion', agentId: 'sam@alpha' }
    for (const fields of [{ submitting: true }, { agentId: '' }, { agentId: null }, { requestId: ' ' }]) {
      const request = props.request
      props.request = { ...request, ...fields }
      const locked = render()
      assert.equal(locked.ready, false)
      assert.equal(locked.signalActivity(), false)
      assert.equal(locked.submit({ answer: 'stale' }), false)
      assert.equal(locked.discuss('stale'), false)
      props.request = request
    }
    props.ready = false
    assert.equal(render().signalActivity(), false)
    assert.equal(render().submit({ answer: 'offline' }), false)
    assert.equal(sends, 2)
    props.ready = true
    assert.equal(render().submit({ answer: 'yes' }), true)
    props.request = { ...props.request, agentId: 'sam@beta' }
    assert.equal(render().sent, true, 'changing the visible source cannot release a pending handoff')
    assert.equal(render().signalActivity(), false)
    assert.equal(render().submit({ answer: 'no' }), false)
    assert.equal(sends, 3)
    const outbound = []
    props.send = message => { outbound.push(message); return true }
    props.request = { ...props.request, requestInstanceId: 'new-question' }
    assert.equal(render().signalActivity(), true)
    assert.equal(render().submit({ answer: 'fresh' }), true)
    props.request = { ...props.request, autoAnswerDeadline: null }
    assert.equal(render().sent, true)
    props.request = { ...props.request, toolName: 'Read', requestInstanceId: 'new-tool' }
    assert.equal(render().respond({ allowed: true }), true)
    assert.deepEqual(outbound.map(message => [message.type, message.requestInstanceId]), [
      ['ask_user_question_activity', 'new-question'],
      ['permission_response', 'new-question'],
      ['permission_response', 'new-tool'],
    ])
    props.serverError = { ...props.serverError, requestId: 'next', approvalOutcome: 'rejected' }
    assert.equal(render().sent, true, 'an unnumbered rejection cannot unlock an SDK instance')
    props.request = { ...props.request, requestInstanceId: 'shared' }
    props.submitted = false
    assert.equal(render().respond({ allowed: false }), true)
    props.submitted = true
    assert.equal(render().sent, true)
    assert.equal(render().respond({ allowed: true }), false)
    props.submitted = false
    assert.equal(render().sent, false, 'another page released the shared submission')
    assert.equal(outbound.length, 4)
  `
  const file = join(dir, 'render.ts')
  writeFileSync(file, script)
  try {
    execFileSync(process.execPath, ['--no-env-file', '--no-install', file], { cwd: dir, stdio: 'pipe' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
