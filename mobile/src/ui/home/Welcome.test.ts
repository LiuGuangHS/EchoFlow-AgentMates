import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

test('local startup and computer pairing open the same native home, settings and chat routes', () => {
  phoneScreen(`
    stub('./src/ui/Logo', 'Logo')
    stub('./src/ui/newtask/NewTask', 'NewTask')
    stub('./src/ui/home/HomeSearch', 'HomeSearch')
    stub('./src/ui/home/ComputerCard', 'ComputerCard')
    stub('expo-linear-gradient', 'LinearGradient')
    stub('./src/ui/home/parts', 'Elapsed', 'TimeLabel', 'useNow')
    stub('./src/ui/chat/ChatDetails', 'GitSheet')
    stub('react-native-svg', 'default', 'Path', 'Rect')
    const registry = { hosts: [] }
    const app = { ready: true, registry }
    const connection = {}
    mock.module('./src/state/AppContext', () => ({ useApp: () => app, useConnection: () => connection }))
    const dashboard = { fresh: true }
    mock.module('./src/state/DashboardContext', () => ({ useDashboard: () => dashboard }))
    mock.module('expo-router', () => ({ router: { push: path => navigation.push(path) } }))
    mock.module('./src/state/h5', () => ({ isH5: false, reconnectH5() {} }))
    mock.module('./src/ui/home/useBackgroundCounts', () => ({ useBackgroundCounts: () => ({}) }))
    mock.module('./src/ui/home/useHostCardInfo', () => ({ useHostCardInfo: () => ({}) }))
    mock.module('./src/ui/home/useHomeGit', () => ({ useHomeGit: () => ({ groups: new Map() }) }))
    mock.module('./src/ui/kit', () => ({
      useColors: () => ({}), ScreenView: 'ScreenView', EmptyState: 'EmptyState', Loading: 'Loading',
      Button: 'Button', Group: 'Group', ListRow: 'ListRow', InlineError: 'InlineError', Icon: 'Icon',
      IconButton: 'IconButton', FloatingButton: 'FloatingButton', Mono: 'Mono', StatusGlyph: 'StatusGlyph',
    }))
    const Platform = { OS: 'android' }
    mock.module('react-native', () => ({ Platform, View: 'View', ScrollView: 'ScrollView', Pressable: 'Pressable', RefreshControl: 'RefreshControl' }))
    mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
    const entry = screen(require('./src/app/index').default)
    const home = screen(entry.render().type)
    const { Welcome } = require('./src/ui/home/Welcome')
    const page = screen(Welcome)
    const render = () => page.render(find(home.render(), Welcome).props)
    const button = tree => find(tree, 'Button', '在本机使用')
    assert.equal(button(render()), undefined)
    let starts = 0
    app.startPhone = () => starts++
    const view = render()
    assert.ok(find(view, 'Button', '扫码连接'))
    assert.ok(find(view, 'Button', '手动输入地址'))
    assert.equal(find(view, 'Button', '运行本机测试'), undefined)
    button(view).props.onPress()
    assert.equal(starts, 1)
    app.phoneBusy = true
    assert.equal(button(render()).props.busy, true)
    app.error = 'unknown future storage'
    assert.equal(button(render()), undefined)
    app.error = ''
    app.phoneBusy = false
    connection.host = { id: '@phone', name: '此手机', auth: 'lan' }
    registry.selectedId = connection.host.id
    const native = entry.render()
    assert.equal(native.type, require('./src/ui/home/Dashboard').Dashboard, 'phone must use the native home')
    dashboard.snapshot = { hostId: '@phone', sessions: [], activity: [] }
    const local = home.render()
    const card = tree => find(tree, 'ComputerCard').props
    assert.equal(card(local).host.id, '@phone')
    card(local).onOpen()
    assert.deepEqual(navigation.pop(), { pathname: '/computer', params: { host: '@phone' } })
    const firstTask = find(local, 'NewTask')
    assert.equal(firstTask.props.hostId, '@phone')
    assert.equal(firstTask.props.initialDir, '')
    assert.doesNotMatch(JSON.stringify(local), /配置模型|本机模型服务|扫码连接/)
    assert.equal(find(local, Welcome), undefined)
    const switcher = tree => find(tree, 'Pressable')
    assert.match(switcher(local).props.accessibilityLabel, /此手机.*切换设备/)
    switcher(local).props.onPress()
    const { FloatingComposer } = require('./src/ui/home/LightRows')
    const settings = tree => find(tree, 'FloatingButton', '设置')
    settings(local).props.onPress()
    assert.equal(navigation.pop(), '/settings')
    const composer = screen(FloatingComposer)
    const task = () => composer.render(find(home.render(), FloatingComposer).props)
    assert.equal(find(local, FloatingComposer), undefined)
    firstTask.props.onPosting(true)
    dashboard.snapshot = { ...dashboard.snapshot, sessions: [
      { id: 'previous', workDir: '/Notes', title: '旧任务', modifiedAt: '2026-01-01' },
    ] }
    assert.ok(find(home.render(), 'NewTask'))
    firstTask.props.onPosting(false)
    assert.equal(card(home.render()).host.id, '@phone')
    const { ProjectHeader } = require('./src/ui/home/LightRows')
    const group = find(home.render(), ProjectHeader)
    group.props.onFiles()
    assert.deepEqual(navigation.pop(), { pathname: '/files', params: { id: 'previous', host: '@phone', tab: 'all' } })
    group.props.onNewTask()
    assert.deepEqual(navigation.pop(), { pathname: '/new', params: { host: '@phone', dir: '/Notes' } })
    assert.match(find(task(), 'Pressable').props.accessibilityLabel, /本机/)
    assert.doesNotMatch(JSON.stringify(task()), /电脑/)
    find(task(), 'Pressable').props.onPress()
    assert.deepEqual(navigation.pop(), { pathname: '/new', params: { host: '@phone' } })
    const { RecentRow } = require('./src/ui/home/LightRows')
    const recent = find(home.render(), RecentRow)
    assert.equal(recent.props.row.session.title, '旧任务')
    recent.props.onPress()
    assert.deepEqual(navigation.pop(), { pathname: '/chat/[id]', params: { host: '@phone', id: 'previous' } })
    connection.host = { id: 'desk', name: '书房电脑', auth: 'remote' }
    registry.selectedId = connection.host.id
    assert.equal(entry.render().type, native.type, 'the paired computer must use the same native home')
    assert.notEqual(entry.render().key, native.key)
    dashboard.snapshot = { ...dashboard.snapshot, hostId: 'desk' }
    const remote = home.render()
    assert.equal(card(remote).host.id, 'desk')
    settings(remote).props.onPress()
    assert.equal(navigation.pop(), '/settings')
    find(remote, RecentRow).props.onPress()
    assert.deepEqual(navigation.pop(), { pathname: '/chat/[id]', params: { host: 'desk', id: 'previous' } })
    assert.match(find(task(), 'Pressable').props.accessibilityLabel, /电脑/)
    assert.match(switcher(remote).props.accessibilityLabel, /书房电脑.*切换设备/)
    switcher(remote).props.onPress()
    assert.deepEqual(navigation, ['/hosts', '/hosts'])
    find(remote, 'Button', '返回本机').props.onPress()
    assert.equal(starts, 2)
    delete app.startPhone
    assert.equal(find(home.render(), 'Button', '返回本机'), undefined)
    entry.dispose()
    composer.dispose()
    page.dispose()
    home.dispose()
  `)
})
