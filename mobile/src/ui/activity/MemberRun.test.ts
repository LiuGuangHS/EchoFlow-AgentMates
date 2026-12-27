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
    let missing = false, incarnationId = 'original'
    const client = new ApiClient({ id: '@phone', name: '此手机', auth: 'lan', url: 'http://127.0.0.1:3457' }, 'fixture', {
      localInstanceId: 'fixture',
      fetch: async (url, init) => {
        const { pathname, search } = new URL(url)
        assert.equal(init.method, 'GET')
        paths.push(pathname + search)
        const team = { name: 'board', leadSessionId: 'lead', incarnationId, members: [
          { name: 'qa', agentId: 'qa@board', activity: 'active', status: 'running' },
        ] }
        const status = missing && pathname.endsWith('/transcript') ? 404 : 200
        const body = pathname.endsWith('/summary') ? { workDir: '/fixture' }
          : pathname.endsWith('/workbench') ? { sessionId: 'lead', teamName: 'board', incarnationId, source: 'archive',
            snapshots: [{ team, tasks: [], messages: [] }] }
          : missing ? { error: 'NOT_FOUND' } : { messages: [
            { id: 'output', type: 'assistant', content: '验证通过', timestamp: '2026-01-01' },
          ] }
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
      '/api/teams/board/members/qa%40board/transcript?leadSessionId=lead&incarnationId=original',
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
    app.phoneInstance = 'b'
    assert.notEqual(entry.render().key, first.key)
    app.phoneBusy = true
    assert.equal(entry.render().type, 'PhoneUnavailable')
    page.dispose()
    entry.dispose()
  `)
})

test('member questions use the leader socket and expire on archive, host replacement, or unmount', () => {
  phoneScreen(`
    mock.module('expo-router', () => ({ router: {}, useIsFocused: () => true, useFocusEffect: fn => effect(fn, [fn]) }))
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
    let client = { host: { id: 'desk' }, async get() { return { id: 'lead', workDir: '/repo' } } }
    mock.module('./src/state/AppContext', () => ({ useConnection: () => ({ client }) }))
    const member = { id: 'worker', sessionId: 'child', name: 'editor', tasks: [], state: '工作中' }
    const value = { client, sessionId: 'lead', agentId: 'worker', member, messages: [], incarnationId: 'first', ended: false }
    mock.module('./src/core/useFocusedResource', () => ({ useFocusedResource: () => ({ value }) }))
    const { MemberRun } = require('./src/ui/activity/MemberRun')
    const { Approval } = require('./src/ui/Approval')
    const { registerSessionSender } = require('./src/core/sessionSender')
    const calls = []
    const lead = registerSessionSender('desk', 'lead', item => { calls.push(item); return true })
    const request = { type: 'permission_request', toolName: 'AskUserQuestion', requestId: 'ask', input: { questions: [] } }
    const decisions = { host: client.host, incarnationId: 'first', members: [
      { sessionId: 'child', state: 'waiting_approval', requestIds: ['ask'] },
    ], requests: [request], ready: true }
    const page = screen(MemberRun)
    const props = { hostId: 'desk', sessionId: 'lead', agentId: 'worker' }
    const decision = () => find(page.render(props), Approval)
    assert.equal(decision(), undefined)
    lead.publish(decisions)
    const approval = screen(Approval)
    const firstCard = decision().props
    const card = approval.render(firstCard)
    assert.equal(card.type, 'QuestionDecision')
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
    const previous = decision().props
    assert.equal(find(page.render({ ...props, agentId: 'another' }), Approval), undefined)
    assert.equal(previous.send(calls[1]), false)
    client = { host: { id: 'desk' }, get: client.get }
    assert.equal(decision(), undefined)
    value.client = client
    assert.equal(decision(), undefined)
    lead.publish({ ...decisions, host: client.host })
    const current = decision().props
    page.dispose()
    assert.equal(current.send(calls[1]), false)
    assert.equal(calls.length, 2)
    lead()
    approval.dispose()
  `)
})
