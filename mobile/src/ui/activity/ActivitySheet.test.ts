import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

test('本机打开活动底单时重读工作台，归档消息和成员记录可从原入口查看', () => {
  phoneScreen(`
    const react = require('react')
    mock.module('react', () => ({ ...react, useSyncExternalStore: (_, get) => get() }))
    mock.module('expo-router', () => ({ useIsFocused: () => true }))
    mock.module('./src/state/AppContext', () => ({ useConnection: () => ({ client }) }))
    mock.module('./src/ui/kit', () => ({ useColors: () => ({}), EmptyState: 'EmptyState', Group: 'Group', Icon: 'Icon',
      InlineError: 'InlineError', Mono: 'Mono', Spinner: 'Spinner', TextButton: 'TextButton' }))
    stub('./src/ui/activity/ConfirmSheet', 'ConfirmSheet')
    stub('./src/ui/activity/TaskOutputSheet', 'TaskOutputSheet')
    const { useSessionActivity } = require('./src/core/sessionActivity')
    const { ApiError } = require('./src/core/client')
    const { ActivitySheet } = require('./src/ui/activity/ActivitySheet')
    const { MemberCard, TeamMessages } = require('./src/ui/activity/TeamMembers')
    const team = { name: 'board', leadSessionId: 'leader', incarnationId: 'old', members: [
      { name: 'qa', agentId: 'qa@board', status: 'running', activity: 'active' },
    ] }
    const message = { id: 'first', from: 'qa', to: 'team-lead', kind: 'direct', text: '检查完毕', timestamp: '2026-01-01' }
    const snapshot = { team, tasks: [], messages: [message] }
    const actions = []
    let reads = 0
    let client = { host: { id: '@phone' }, async get(path) {
      if (path !== '/api/teams/session/leader/workbench') return { tasks: [] }
      reads++
      if (reads === 1) throw new ApiError('no team', 404)
      return { teamName: 'board', sessionId: 'leader', incarnationId: 'old', source: 'archive', snapshots: [snapshot, snapshot] }
    } }
    const session = screen(useSessionActivity)
    const read = revision => session.render({ host: client.host, client, sessionId: 'leader', backgroundTaskIds: [],
      turnActive: false, teamPlan: { planId: 'p', state: 'running', incarnationId: 'old', revision } })
    read(1)
    await tick()
    assert.equal(read(1).archivedTeam, null)
    read(2)
    await tick()
    assert.equal(reads, 2)
    const activity = read(2)
    const props = { visible: false, activity, sessionId: 'leader', host: { id: '@phone' },
      onClose: () => actions.push('close'), onOpenMember: (t, m) => actions.push([t.incarnationId, m.id]) }
    const sheet = screen(ActivitySheet)
    sheet.render(props)
    props.visible = true
    const body = sheet.render(props).props.children[0]
    assert.equal(reads, 3)
    const content = screen(body.type)
    const tree = content.render(body.props)
    const member = find(tree, MemberCard)
    assert.equal(member.props.row.state, '已退出')
    const feed = find(tree, TeamMessages)
    assert.equal(feed.props.messages.length, 1)
    const timeline = screen(TeamMessages)
    const text = JSON.stringify(timeline.render(feed.props))
    assert.match(text, /检查完毕/)
    assert.match(text, /队长/)
    const longer = { messages: Array.from({ length: 11 }, (_, id) => ({ ...message, id: String(id), text: '记录-' + id })) }
    const recent = timeline.render(longer)
    assert.doesNotMatch(JSON.stringify(recent), /记录-0/)
    find(recent, 'TextButton', '查看更早的消息').props.onPress()
    assert.match(JSON.stringify(timeline.render(longer)), /记录-0/)
    member.props.onOpen()
    assert.deepEqual(actions, ['close', ['old', 'qa@board']])
    body.props.onOpenOutput({ taskId: 'shell', status: 'running' })
    const withOutput = sheet.render(props)
    assert.equal(find(withOutput, 'TaskOutputSheet').props.task.taskId, 'shell')
    assert.equal(withOutput.props.dismissable, false)
    assert.notEqual(sheet.render({ ...props, sessionId: undefined }).props.dismissable, false)
    find(sheet.render(props), 'TaskOutputSheet').props.onClose()
    assert.notEqual(sheet.render(props).props.dismissable, false)
    assert.equal(actions.length, 2)
    body.props.onOpenOutput({ taskId: 'shell', status: 'running' })
    client = { ...client }
    sheet.render(props)
    const reset = sheet.render(props)
    assert.equal(find(reset, 'TaskOutputSheet').props.task, null)
    assert.notEqual(reset.props.dismissable, false)
    reset.props.children[0].props.onStop({ id: 'shell', command: 'build' })
    const confirmOne = sheet.render(props)
    assert.equal(confirmOne.props.dismissable, false)
    find(confirmOne, 'ConfirmSheet').props.onClose()
    assert.notEqual(sheet.render(props).props.dismissable, false)
    const stopActions = []
    const running = { ...props, stopKey: 'first', onStopTurn: () => stopActions.push('turn'),
      activity: { ...activity, commands: [{ id: 'shell', status: 'running' }], stopAll: () => stopActions.push('tasks') } }
    sheet.render(running).props.right.props.onPress()
    const replaced = { ...running, stopKey: 'second' }
    const withConfirmation = sheet.render(replaced)
    const stale = find(withConfirmation, 'ConfirmSheet')
    assert.equal(withConfirmation.props.dismissable, false)
    assert.equal(stale.props.disabled, true)
    stale.props.onConfirm()
    assert.deepEqual(stopActions, [])
    stale.props.onClose()
    assert.notEqual(sheet.render(replaced).props.dismissable, false)
    sheet.render(replaced).props.right.props.onPress()
    find(sheet.render(replaced), 'ConfirmSheet').props.onConfirm()
    assert.deepEqual(stopActions, ['tasks', 'turn'])
    assert.notEqual(sheet.render(replaced).props.dismissable, false)
    assert.equal(actions.length, 2)
    timeline.dispose()
    content.dispose()
    sheet.dispose()
    session.dispose()
  `)
})
