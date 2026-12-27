import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

test('本机团队开关读取当前连接的设置，换连接和读取失败时不会沿用旧设置', () => {
  phoneScreen(`
    stub('./src/ui/ComputerUseControl', 'ComputerUseRow', 'ComputerUseConsent')
    mock.module('./src/ui/kit', () => ({ useColors: () => ({}), Switch: 'Switch', Group: 'Group', Button: 'Button', Sheet: 'Sheet' }))
    const page = screen(require('./src/ui/compose/RunToggles').RunToggles)
    const changes = []
    const reads = []
    const connect = () => ({ host: { id: '@phone' }, get(path, { signal }) {
      assert.equal(path, '/api/settings/user')
      return new Promise((resolve, reject) => reads.push({ signal, resolve, reject }))
    } })
    const props = { client: connect(), computer: { refresh() {} }, visible: true, team: false,
      onTeam: v => changes.push(v), onAccept: () => changes.push('accepted') }
    const view = () => page.render(props)
    const toggle = () => find(view(), 'Switch', 'Agent 团队').props
    assert.equal(toggle().disabled, true)
    reads[0].resolve({ agentTeamsEnabled: true })
    await tick()
    assert.equal(toggle().disabled, false)
    toggle().onValueChange(true)
    assert.equal(find(view(), 'Sheet', '使用 Agent 团队').props.visible, true)
    const confirm = find(view(), 'Button', '使用团队').props.onPress
    props.client = connect()
    assert.equal(toggle().disabled, true)
    assert.equal(find(view(), 'Sheet', '使用 Agent 团队').props.visible, false)
    confirm()
    assert.deepEqual(changes, [])
    props.client = connect()
    view()
    assert.ok(reads[1].signal.aborted)
    reads[1].resolve({ agentTeamsEnabled: true })
    reads[2].reject(new Error('offline'))
    await tick()
    assert.equal(toggle().disabled, true)
    assert.match(JSON.stringify(view()), /读不到本机/)
    assert.deepEqual(changes, [])
    props.client = connect()
    props.team = true
    view()
    reads[3].resolve({ agentTeamsEnabled: false })
    await tick()
    const off = JSON.stringify(view())
    assert.match(off, /本机.*关闭/)
    assert.doesNotMatch(off, /电脑/)
    assert.deepEqual(changes, [false])
    props.client = connect()
    props.team = false
    view()
    reads[4].resolve({ agentTeamsEnabled: true })
    await tick()
    toggle().onValueChange(true)
    const accept = find(view(), 'Button', '使用团队').props.onPress
    accept()
    accept()
    assert.deepEqual(changes, [false, 'accepted', true])
    props.client = connect()
    view()
    reads[5].resolve({})
    await tick()
    assert.equal(toggle().disabled, true)
    page.dispose()
  `)
})
