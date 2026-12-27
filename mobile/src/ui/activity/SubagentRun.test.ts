import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

test.each(['desk', '@phone'])('a confirmed stop across separate %s clients belongs to one live attempt and socket, never Workflow history', hostId => {
  phoneScreen(`
    let focused = true
    mock.module('expo-router', () => ({ router: {}, useFocusEffect: fn => effect(() => focused ? fn() : undefined, [fn, focused]) }))
    mock.module('react-native', () => ({ FlatList: 'FlatList', Pressable: 'Pressable', View: 'View', AppState }))
    mock.module('react-native-svg', () => ({ default: 'Svg', Path: 'Path', Rect: 'Rect' }))
    mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
    mock.module('./src/ui/kit', () => ({
      useColors: () => ({}), Spinner: 'Spinner', Footnote: 'Footnote', InlineError: 'InlineError', Loading: 'Loading',
      NavBar: 'NavBar', ScreenView: 'ScreenView', Mono: 'Mono', Button: 'Button', Sheet: 'Sheet',
    }))
    stub('./src/ui/Message', 'Message')
    stub('./src/ui/chat/StepGroup', 'StepGroup', 'TurnFold')
    stub('./src/ui/chat/StatusCaption', 'StatusCaption')
    const { ConfirmSheet } = require('./src/ui/activity/ConfirmSheet')
    mock.module('./src/ui/activity/useNow', () => ({ useNow: () => 0 }))
    const { ApiClient } = require('./src/core/client')
    const id = ${JSON.stringify(hostId)}, local = id === '@phone'
    const host = { id, name: 'Fixture', auth: local ? 'lan' : 'remote', url: local ? 'http://127.0.0.1:3457' : 'https://desk.invalid' }
    const connect = (entry = host, credential = 'fixture', localInstanceId = local ? 'one' : undefined) =>
      new ApiClient(entry, credential, { localInstanceId, fetch: async () => Response.json({ workDir: '/repo' }) })
    const leader = connect()
    let client = connect()
    assert.notEqual(client.host, leader.host)
    mock.module('./src/state/AppContext', () => ({ useConnection: () => ({ client }) }))
    let task = { taskId: 'task', toolUseId: 'tool', status: 'running', startedAt: '2026-01-02' }
    mock.module('./src/core/useFocusedResource', () => ({ useFocusedResource: () => ({
      value: { client, sessionId: 'parent', taskId: 'task', toolUseId: 'tool', task, output: { status: task.status, messages: [] } }, async refresh() {},
    }) }))
    const { SubagentRun } = require('./src/ui/activity/SubagentRun')
    const { registerSessionSender } = require('./src/core/sessionSender')
    const sent = []
    const register = () => registerSessionSender(id, 'parent', item => { sent.push(item); return true }, undefined, leader)
    const unregister = register()
    const page = screen(SubagentRun)
    const props = { hostId: id, sessionId: 'parent', taskId: 'task', toolUseId: 'tool' }
    const ask = () => {
      find(page.render(props), 'NavBar').props.right.props.onPress()
      const sheet = find(page.render(props), ConfirmSheet).props
      assert.ok(sheet.visible)
      return find(ConfirmSheet(sheet), 'Button', '确认停止').props.onPress
    }
    const first = ask()
    first()
    first()
    assert.deepEqual(sent, [{ type: 'stop_background_task', taskId: 'task' }])
    task = { ...task, status: 'stopped' }
    page.render(props)
    task = { ...task, startedAt: '2026-02-01', status: 'running' }
    const second = ask()
    task = { ...task, taskId: 'next' }
    assert.equal(find(page.render(props), ConfirmSheet).props.visible, false)
    second()
    first()
    assert.equal(sent.length, 1)
    assert.equal(find(page.render({ ...props, agentId: 'archive' }), 'NavBar').props.right, undefined)
    task = { ...task, taskId: 'task' }
    const beforeBlur = ask()
    focused = false
    page.render(props)
    beforeBlur()
    assert.equal(sent.length, 1)
    focused = true
    const beforeReplacement = ask()
    for (const changed of [
      connect({ ...host }), connect(host, 'replaced'),
      ...(local ? [connect(host, 'fixture', 'two')] : [connect({ ...host, url: 'https://other.invalid' })]),
    ]) {
      client = changed
      page.render(props)
      beforeReplacement()
      ask()()
      assert.equal(sent.length, 1, 'same task and host id cannot authorize another connection')
    }
    client = connect()
    const interrupted = ask()
    const disconnect = register()
    interrupted()
    assert.equal(sent.length, 1, 'a pending stop cannot jump to a replacement session socket')
    ask()()
    assert.equal(sent.length, 2)
    assert.equal(find(page.render({ ...props, sessionId: 'other' }), 'NavBar').props.right, undefined)
    disconnect()
    page.dispose()
    unregister()
  `)
})
