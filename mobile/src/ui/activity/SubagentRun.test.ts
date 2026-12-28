import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

const setup = (hostId: string) => `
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
`

const controls = `
    const { SubagentRun } = require('./src/ui/activity/SubagentRun')
    const { registerSessionSender } = require('./src/core/sessionSender')
    const sent = []
    const register = () => registerSessionSender(id, 'parent', item => { sent.push(item); return true }, undefined, leader)
    const unregister = register()
    const page = screen(SubagentRun)
    const props = { hostId: id, sessionId: 'parent', taskId: 'task', toolUseId: 'tool' }
    const view = () => page.render(props)
    const button = () => find(view(), 'NavBar').props.right.props
    const sheet = () => find(view(), ConfirmSheet).props
    const ask = () => {
      button().onPress()
      const dialog = sheet()
      assert.ok(dialog.visible)
      return find(ConfirmSheet(dialog), 'Button', '确认停止').props.onPress
    }
`

test.each(['desk', '@phone'])('a confirmed stop across separate %s clients belongs to one live attempt and socket, never Workflow history', hostId => {
  phoneScreen(setup(hostId) + `
    let sessionId = 'parent'
    mock.module('./src/core/useFocusedResource', () => ({ useFocusedResource: () => ({
      value: { client, sessionId, taskId: 'task', toolUseId: task.toolUseId, task, output: { status: task.status, messages: [] } }, async refresh() {},
    }) }))
  ` + controls + `
    const oldClient = ask()
    client = connect()
    assert.equal(sheet().visible, false)
    oldClient()
    const oldSession = ask()
    const oldClose = sheet().onClose
    props.sessionId = sessionId = 'another'
    assert.equal(sheet().visible, false)
    oldSession()
    props.sessionId = sessionId = 'parent'
    const oldTool = ask()
    task = { ...task, toolUseId: 'other-tool' }
    props.toolUseId = task.toolUseId
    assert.equal(sheet().visible, false)
    oldTool()
    task = { ...task, toolUseId: 'tool' }
    props.toolUseId = task.toolUseId
    const first = ask()
    oldClose()
    assert.equal(sheet().visible, true, 'the old close belongs to the previous session')
    assert.deepEqual(sent, [])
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
    beforeBlur()
    assert.equal(sent.length, 1, 'refocusing cannot revive the old stop')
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

test('子任务轮询保留当前确认和停止中状态，切换执行后旧响应和超时失效', () => {
  phoneScreen(setup('desk') + `
    let poll
    const interval = globalThis.setInterval
    globalThis.setInterval = (callback, ms, ...args) => {
      if (ms === 2000) poll = callback
      return interval(callback, ms, ...args)
    }
    let readTasks = () => Response.json({ tasks: [task] })
    client = new ApiClient(host, 'fixture', { timeoutMs: 5000, bodyTimeoutMs: 5000, fetch: async url => {
      const { pathname } = new URL(url)
      if (pathname.endsWith('/summary')) return Response.json({ workDir: '/repo' })
      if (pathname.endsWith('/background-tasks')) return readTasks()
      assert.equal(pathname, '/api/sessions/parent/subagents/by-tool/tool')
      return Response.json({ status: 'running', messages: [] })
    } })
  ` + controls + `
    const schedule = globalThis.setTimeout
    try {
      view()
      await tick()
      const old = ask()
      poll()
      await tick()
      assert.equal(sheet().visible, true, 'a fresh object for the same run must preserve the confirmation')

      const late = Promise.withResolvers()
      const previous = { ...task, status: 'stopped' }
      readTasks = () => late.promise
      poll()
      await tick()
      task = { ...task, startedAt: '2026-02-01' }
      readTasks = () => Response.json({ tasks: [task] })
      poll()
      await tick()
      assert.equal(sheet().visible, false)
      const cancelled = ask()
      sheet().onClose()
      const current = ask()
      old()
      cancelled()
      assert.deepEqual(sent, [])
      late.resolve(Response.json({ tasks: [previous] }))
      await tick()
      assert.equal(sheet().visible, true)

      const timeouts = []
      globalThis.setTimeout = (callback, ms, ...args) => {
        const timer = schedule(callback, ms, ...args)
        if (ms === 15000) timeouts.push(() => { clearTimeout(timer); callback() })
        return timer
      }
      current()
      await tick()
      assert.equal(button().disabled, true)
      poll()
      await tick()
      assert.equal(button().disabled, true)
      current()
      assert.deepEqual(sent, [{ type: 'stop_background_task', taskId: 'task' }])

      task = { ...task, startedAt: '2026-03-01' }
      poll()
      await tick()
      view()
      assert.equal(button().disabled, false)
      ask()()
      timeouts[0]()
      assert.equal(button().disabled, true)
      assert.equal(find(view(), 'InlineError').props.text, '')
      timeouts[1]()
      assert.equal(button().disabled, false)
      assert.match(find(view(), 'InlineError').props.text, /尚未收到回应/)
      assert.equal(sent.length, 2)
    } finally {
      globalThis.setTimeout = schedule
      globalThis.setInterval = interval
      page.dispose()
      unregister()
    }
  `)
})
