import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

test('本机成员页读取指定实例的输出，记录失效时清空并能刷新，实例切换后不读同名成员', () => {
  phoneScreen(`
    const react = require('react')
    mock.module('react', () => ({ ...react, useSyncExternalStore: (_, get) => get() }))
    mock.module('expo-router', () => ({ router: {}, useLocalSearchParams: () => route,
      useIsFocused: () => true, useFocusEffect: fn => effect(fn, [fn]) }))
    mock.module('react-native', () => ({ FlatList: 'FlatList', View: 'View', AppState }))
    mock.module('./src/ui/kit', () => ({
      useColors: () => ({}), Spinner: 'Spinner', Footnote: 'Footnote', InlineError: 'InlineError', Loading: 'Loading',
      NavBar: 'NavBar', TextButton: 'TextButton', ScreenView: 'ScreenView', Group: 'Group', EmptyState: 'EmptyState',
    }))
    stub('./src/ui/Message', 'Message')
    stub('./src/ui/Approval', 'Approval')
    stub('./src/ui/chat/StepGroup', 'StepGroup', 'TurnFold')
    stub('./src/ui/chat/StatusCaption', 'StatusCaption')
    stub('./src/ui/activity/SubagentRun', 'ReadOnlyBar', 'TaskPrompt')
    stub('./src/ui/computer/PhoneUnavailable', 'PhoneUnavailable')
    mock.module('./src/ui/activity/TeamMembers', () => ({ memberTone() {}, TaskLines: 'TaskLines' }))
    const { ApiClient } = require('./src/core/client')
    const paths = []
    let missing = false, incarnationId = 'original', live = false, duplicate = false
    let execution = 'child', receipt = 'child', hold
    const client = new ApiClient({ id: '@phone', name: '此手机', auth: 'lan', url: 'http://127.0.0.1:3457' }, 'fixture', {
      localInstanceId: 'fixture',
      fetch: async (url, init) => {
        const { pathname, search } = new URL(url)
        assert.equal(init.method, 'GET')
        paths.push(pathname + search)
        const team = { name: 'board', leadSessionId: 'lead', incarnationId, members: [
          { name: 'qa', agentId: 'qa@board', sessionId: execution, activity: 'active', status: 'running' },
          ...(duplicate ? [{ name: 'qa', agentId: 'other@board', sessionId: 'child', activity: 'active', status: 'running' }] : []),
        ] }
        const status = missing && pathname.endsWith('/transcript') ? 404 : 200
        const body = pathname.endsWith('/summary') ? { workDir: '/fixture' }
          : pathname.endsWith('/workbench') ? { sessionId: 'lead', teamName: 'board', incarnationId, source: live ? 'live' : 'archive',
            snapshots: [{ team, tasks: [], messages: [] }] }
          : missing ? { error: 'NOT_FOUND' } : { memberSessionId: receipt, messages: [
            { id: 'output', type: 'assistant', content: '验证通过', timestamp: '2026-01-01' },
          ] }
        if (hold && pathname.endsWith('/transcript')) {
          const pending = hold
          hold = undefined
          await pending.promise
        }
        return { url, ok: status === 200, status, redirected: false, text: async () => JSON.stringify(body) }
      }
    })
    const app = { registry: { selectedId: '@phone', hosts: [client.host] }, phoneInstance: 'a' }
    mock.module('./src/state/AppContext', () => ({ useApp: () => app, useConnection: () => ({ client }) }))
    Object.assign(route, { id: 'lead', agent: 'qa@board', incarnationId })
    const entry = screen(require('./src/app/member').default)
    const first = entry.render()
    const page = screen(first.type)
    const render = () => page.render(first.props)
    render()
    await tick()
    const firstView = render()
    assert.equal(find(firstView, 'FlatList').props.data[0].item.text, '验证通过')
    assert.deepEqual(paths.filter(path => path.startsWith('/api/teams/')), [
      '/api/teams/session/lead/workbench?incarnationId=original',
      '/api/teams/board/members/qa%40board/transcript?leadSessionId=lead&incarnationId=original&memberSessionId=child',
    ])
    const refresh = async () => {
      find(render(), 'NavBar').props.right.props.onPress()
      await tick()
      return render()
    }
    missing = true
    const stale = await refresh()
    assert.equal(find(stale, 'FlatList')?.props.data.length ?? 0, 0)
    assert.match(find(stale, 'InlineError').props.text, /记录/)
    missing = false
    assert.equal(find(await refresh(), 'FlatList').props.data[0].item.text, '验证通过')
    incarnationId = 'replacement'
    assert.ok(find(await refresh(), 'EmptyState'))
    assert.equal(paths.filter(path => path.includes('/transcript')).length, 3)
    incarnationId = 'original'
    const { registerSessionSender } = require('./src/core/sessionSender')
    const lead = registerSessionSender('@phone', 'lead', () => assert.fail('read-only member'), undefined, client)
    lead.publish({ incarnationId, members: [{ sessionId: 'child', state: 'waiting_approval', requestIds: ['ask'] }],
      requests: [{ toolName: 'AskUserQuestion', requestId: 'ask', displayName: 'qa' }], ready: true })
    assert.ok(find(await refresh(), 'ReadOnlyBar'), 'archive')
    live = true
    assert.ok(find(await refresh(), 'Approval'), 'unique legacy session')
    receipt = 'another'
    const wrong = await refresh()
    assert.equal(find(wrong, 'FlatList'), undefined)
    assert.equal(find(wrong, 'Approval'), undefined)
    assert.match(find(wrong, 'InlineError').props.text, /记录/)
    receipt = 'child'
    assert.ok(find(await refresh(), 'Approval'))
    const delayed = hold = Promise.withResolvers()
    await refresh()
    assert.equal(hold, undefined, 'the original transcript is in flight')
    const reads = paths.filter(path => path.includes('/transcript')).length
    execution = 'replacement'
    assert.ok(find(await refresh(), 'EmptyState'), 'same team and agent, different execution')
    delayed.resolve()
    await tick()
    assert.ok(find(render(), 'EmptyState'))
    assert.equal(find(render(), 'FlatList'), undefined)
    assert.equal(find(render(), 'Approval'), undefined)
    assert.equal(paths.filter(path => path.includes('/transcript')).length, reads)
    execution = 'child'
    duplicate = true
    const ambiguous = await refresh()
    assert.ok(find(ambiguous, 'ReadOnlyBar'), 'two live agent IDs share one session')
    assert.equal(find(ambiguous, 'NavBar').props.title, 'qa@board', 'duplicate names need a distinct member title')
    lead()
    // 成员在活动面板点击与详情页第一次读取之间已被替换。
    duplicate = false
    route.memberSessionId = 'previous'
    const selected = entry.render()
    assert.notEqual(selected.key, first.key)
    assert.equal(selected.props.memberSessionId, 'previous')
    const moved = screen(selected.type)
    const beforeOpen = paths.filter(path => path.includes('/transcript')).length
    moved.render(selected.props)
    await tick()
    assert.ok(find(moved.render(selected.props), 'EmptyState'))
    assert.equal(paths.filter(path => path.includes('/transcript')).length, beforeOpen)
    moved.dispose()
    delete route.memberSessionId
    app.phoneInstance = 'b'
    assert.notEqual(entry.render().key, first.key)
    app.phoneBusy = true
    assert.equal(entry.render().type, 'PhoneUnavailable')
    page.dispose()
    entry.dispose()
  `)
})

test.each(['desk', '@phone'])('member questions use the leader socket across separate %s clients and expire on loss of ownership', hostId => {
  phoneScreen(`
    let focused = true
    mock.module('expo-router', () => ({ router: {}, useIsFocused: () => focused,
      useFocusEffect: fn => effect(() => focused ? fn() : undefined, [fn, focused]) }))
    const react = require('react')
    mock.module('react', () => ({ ...react, useSyncExternalStore(subscribe, get) {
      effect(() => subscribe(() => {}), [subscribe])
      return get()
    } }))
    mock.module('react-native', () => ({ FlatList: 'FlatList', View: 'View', AppState }))
    mock.module('./src/ui/kit', () => ({
      useColors: () => ({}), Spinner: 'Spinner', Footnote: 'Footnote', InlineError: 'InlineError', Loading: 'Loading',
      NavBar: 'NavBar', TextButton: 'TextButton', ScreenView: 'ScreenView', Group: 'Group', EmptyState: 'EmptyState',
      Mono: 'Mono', Card: 'Card',
    }))
    stub('./src/ui/Message', 'Message')
    stub('./src/ui/chat/StepGroup', 'StepGroup', 'TurnFold')
    stub('./src/ui/chat/StatusCaption', 'StatusCaption')
    stub('./src/ui/activity/SubagentRun', 'ReadOnlyBar', 'TaskPrompt')
    stub('./src/ui/decision/QuestionDecision', 'QuestionDecision')
    stub('./src/ui/decision/PlanDecision', 'PlanDecision')
    stub('./src/ui/decision/PlanDocument', 'PlanDocument')
    stub('./src/ui/decision/ToolDecision', 'ToolDecision')
    mock.module('./src/ui/activity/TeamMembers', () => ({ memberTone() {}, TaskLines: 'TaskLines' }))
    const { ApiClient } = require('./src/core/client')
    const id = ${JSON.stringify(hostId)}, local = id === '@phone'
    const host = { id, name: 'Fixture', auth: local ? 'lan' : 'remote', url: local ? 'http://127.0.0.1:3457' : 'https://desk.invalid' }
    const connect = (entry = host, credential = 'fixture', localInstanceId = local ? 'one' : undefined) =>
      new ApiClient(entry, credential, { localInstanceId, fetch: async () => Response.json({ workDir: '/repo' }) })
    const leader = connect()
    let client = connect()
    assert.notEqual(client.host, leader.host)
    mock.module('./src/state/AppContext', () => ({ useConnection: () => ({ client }) }))
    const member = { id: 'worker', sessionId: 'child', name: 'editor', tasks: [], state: '工作中' }
    const value = { client, sessionId: 'lead', agentId: 'worker', member, messages: [], incarnationId: 'first', ended: false }
    mock.module('./src/core/useFocusedResource', () => ({ useFocusedResource: () => ({ value }) }))
    const { MemberRun } = require('./src/ui/activity/MemberRun')
    const { Approval } = require('./src/ui/Approval')
    const { registerSessionSender } = require('./src/core/sessionSender')
    const calls = []
    const register = owner => registerSessionSender(id, 'lead', item => { calls.push(item); return true }, undefined, owner)
    const lead = register(leader)
    const request = { type: 'permission_request', toolName: 'AskUserQuestion', requestId: 'ask', input: { questions: [] } }
    const decisions = { incarnationId: 'first', members: [
      { sessionId: 'child', state: 'waiting_approval', requestIds: ['ask'] },
    ], requests: [request], ready: true }
    const page = screen(MemberRun)
    const props = { hostId: id, sessionId: 'lead', agentId: 'worker' }
    const decision = () => find(page.render(props), Approval)
    assert.equal(decision(), undefined)
    const sameName = { ...request, displayName: member.name }
    const matching = { ...sameName, agentId: member.id, autoAnswerDeadline: Date.now() + 60_000 }
    lead.publish({ ...decisions, requests: [matching] })
    const live = decision().props
    assert.equal(live.request, matching)
    for (const agentId of ['other', ' ', 7, null]) {
      lead.publish({ ...decisions, requests: [{ ...sameName, agentId }] })
      assert.equal(decision(), undefined, 'a matching display name cannot override a conflicting source')
      assert.equal(live.send({ type: 'ask_user_question_activity', requestId: 'ask' }), false)
    }
    const owner = decisions.members[0]
    for (const members of [[], [{ ...owner, sessionId: 'other' }], [owner, { ...owner, sessionId: 'other' }]]) {
      lead.publish({ ...decisions, members, requests: [sameName] })
      assert.equal(decision(), undefined, 'legacy questions still require one verified owner')
    }
    lead.publish({ ...decisions, members: [{ ...owner, requestIds: ['ask', 'next'] }],
      requests: [{ ...sameName, agentId: 'other' }, { ...matching, requestId: 'next' }] })
    assert.equal(decision().props.request.requestId, 'next', 'another valid question stays reachable')
    lead.reconnect()
    assert.equal(decision(), undefined)
    assert.deepEqual(calls, [])
    lead.publish(decisions)
    assert.ok(decision(), 'the member page and the leader restore separate clients for one pairing')
    const approval = screen(Approval)
    const prior = approval.render(decision().props)
    value.client = client = connect()
    const firstCard = decision().props
    assert.equal(firstCard.ready, true)
    assert.equal(prior.props.signalActivity(), false)
    assert.equal(prior.props.submit({ choice: 'stale' }), false)
    const card = approval.render(firstCard)
    assert.equal(card.type, 'QuestionDecision')
    value.member = { ...member }
    assert.ok(decision(), 'an unchanged member remains interactive across polls')
    assert.ok(card.props.signalActivity())
    assert.ok(card.props.submit({ choice: 'blue' }))
    assert.deepEqual(calls, [
      { type: 'ask_user_question_activity', requestId: 'ask' },
      { type: 'permission_response', requestId: 'ask', allowed: true, updatedInput: { questions: [], answers: { choice: 'blue' } } },
    ])
    assert.equal(approval.render(firstCard).props.sent, true)
    value.ended = true
    assert.equal(decision(), undefined)
    assert.equal(card.props.submit({ choice: 'red' }), false)
    value.ended = false
    const beforeReply = approval.render(decision().props)
    lead.publish({ ...decisions, error: { requestId: 'previous', permissionType: 'tool', approvalOutcome: 'rejected' } })
    assert.equal(approval.render(decision().props).props.sent, true, 'an old rejection cannot unlock this answer')
    assert.equal(beforeReply.props.submit({ choice: 'late' }), false)
    const previous = decision().props
    assert.equal(find(page.render({ ...props, agentId: 'another' }), Approval), undefined)
    assert.equal(previous.send(calls[1]), false)
    const beforeBlur = decision().props
    focused = false
    assert.equal(decision().props.ready, false)
    assert.equal(beforeBlur.send(calls[1]), false)
    focused = true
    assert.equal(decision().props.ready, true)
    assert.equal(beforeBlur.send(calls[1]), false, 'refocusing must not revive the old answer')
    lead.publish({ ...decisions, requests: [{ ...request, submitting: true }] })
    assert.equal(decision().props.ready, false)
    assert.equal(decision().props.send(calls[1]), false)
    lead.publish(decisions)
    const beforeRevocation = decision().props
    client = null
    assert.equal(decision(), undefined)
    assert.equal(beforeRevocation.send(calls[1]), false)
    for (const changed of [
      connect({ ...host, id: 'other' }), connect(host, 'replaced'), connect({ ...host }),
      ...(local ? [connect(host, 'fixture', 'two')] : []),
    ]) {
      value.client = client = changed
      assert.equal(decision(), undefined)
    }
    const replacement = register(client)
    replacement.publish(decisions)
    const current = decision().props
    page.dispose()
    assert.equal(current.send(calls[1]), false)
    assert.equal(calls.length, 2)
    replacement()
    lead()
    approval.dispose()
  `)
})
