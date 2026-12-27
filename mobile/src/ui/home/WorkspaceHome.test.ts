import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

test('the bundled workspace follows client changes, holds the foreground and releases the back handler', () => {
  phoneScreen(`
    const app = { phoneInstance: 'first', phoneProject: '/private/project', startPhone: async () => true }
    const host = { id: '@phone', name: '此手机', url: 'http://127.0.0.1:41877' }
    const connection = { host, client: { host }, credential: 'test-only' }
    const callbacks = new Map()
    const BackHandler = {
      addEventListener(name, fn) {
        callbacks.set(name, fn)
        return { remove: () => callbacks.delete(name) }
      }
    }
    mock.module('react-native', () => ({ BackHandler, View: 'View' }))
    mock.module('expo', () => ({ requireNativeView(name) { assert.equal(name, 'EchoFlowLocalRuntime'); return 'WorkspaceView' } }))
    mock.module('./src/state/AppContext', () => ({ useApp: () => app, useConnection: () => connection }))
    let held = 0
    const dashboard = { holdActivityScope() { held++; return () => held-- } }
    mock.module('./src/state/DashboardContext', () => ({ useDashboard: () => dashboard }))
    mock.module('./src/state/api', () => ({ nativeSocketFactory() {} }))
    mock.module('./src/core/hostLink', () => ({ hostLinks: { get: () => undefined } }))
    stub('./src/ui/home/Dashboard', 'Dashboard')
    stub('./src/ui/kit', 'Button', 'InlineError', 'Loading', 'ScreenView')
    const { WorkspaceHome } = require('./src/ui/home/WorkspaceHome')
    const home = screen(WorkspaceHome)
    const before = home.render()
    assert.equal(home.render().key, before.key)
    connection.credential = 'rotated'
    connection.client = { host }
    const after = home.render()
    assert.notEqual(after.key, before.key)
    assert.ok(!String(after.key).includes(connection.credential))
    const mount = screen(after.type)
    const posts = []
    const view = find(mount.render(after.props), 'WorkspaceView')
    view.props.ref.current = { async postMessage(data) { posts.push(JSON.parse(data)) } }
    const send = message => view.props.onMessage({ nativeEvent: { data: JSON.stringify(message) } })
    send({ type: 'hello' })
    send({ type: 'ready' })
    assert.equal(held, 1)
    assert.equal(callbacks.get('hardwareBackPress')(), false)
    send({ type: 'backEnabled', enabled: true })
    assert.equal(callbacks.get('hardwareBackPress')(), true)
    assert.deepEqual(posts, [{ type: 'welcome', name: '此手机', projectRoot: '/private/project' }, { type: 'back' }])
    send({ type: 'navigate', page: 'hosts' })
    send({ type: 'navigate', page: 'dashboard' })
    send({ type: 'files', sessionId: 'session' })
    assert.deepEqual(navigation, ['/hosts', '/dashboard', { pathname: '/files', params: { id: 'session', host: '@phone', tab: 'all' } }])
    view.props.onFailure()
    const failed = mount.render(after.props)
    assert.equal(callbacks.size, 0)
    assert.equal(held, 0)
    find(failed, 'Button', '切换设备').props.onPress()
    assert.equal(navigation.pop(), '/hosts')
    find(failed, 'Button', '打开手机任务面板').props.onPress()
    assert.equal(navigation.pop(), '/dashboard')
    await find(failed, 'Button', '重新打开工作区').props.onPress()
    assert.ok(find(mount.render(after.props), 'WorkspaceView'))
    mount.dispose()
    send({ type: 'navigate', page: 'settings' })
    assert.equal(navigation.length, 3)
    assert.equal(callbacks.size, 0)
    assert.equal(held, 0)
    connection.error = 'credential unavailable'
    assert.ok(find(home.render(), 'Dashboard'))
    home.dispose()
  `)
})
