import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

test('the welcome screen names the product once and offers both connection methods in five languages', () => {
  phoneScreen(`
    stub('./src/ui/Logo', 'Logo')
    stub('react-native-svg', 'default', 'Path', 'Rect')
    mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
    const { Welcome } = require('./src/ui/home/Welcome')
    const page = screen(Welcome)
    function visibleText(node) {
      if (typeof node === 'string') return node
      if (Array.isArray(node)) return node.map(visibleText).join(' ')
      return node?.props ? visibleText(node.props.children) : ''
    }
    for (const [locale, tab, scan, manual] of [
      ['zh-CN', '手机连接', '扫码连接', '手动输入地址'],
      ['zh-TW', '手機連線', '掃碼連線', '手動輸入位址'],
      ['en-US', 'Phone connection', 'Scan QR code', 'Enter address manually'],
      ['ja-JP', 'スマートフォン接続', 'QR コードをスキャン', 'アドレスを手入力'],
      ['ko-KR', '휴대폰 연결', 'QR 코드 스캔', '주소 직접 입력'],
    ]) {
      Intl.DateTimeFormat.prototype.resolvedOptions = () => ({ locale })
      const onScan = () => {}, onManual = () => {}
      const tree = page.render({ onScan, onManual })
      assert.equal(find(tree, 'Logo').props.label, '')
      assert.equal(find(tree, 'Text').props.children, 'EchoFlow AgentMates')
      const text = visibleText(tree)
      assert.equal(text.match(/EchoFlow AgentMates/g)?.length, 1)
      assert.ok(text.includes(tab))
      assert.equal(find(tree, 'Button', scan).props.onPress, onScan)
      assert.equal(find(tree, 'Button', manual).props.onPress, onManual)
      assert.equal(find(tree, 'Button', '运行本机测试'), undefined)
    }
    page.dispose()
  `)
})

test('the phone startup fallback localizes both device actions, guidance and spoken steps', () => {
  phoneScreen(`
    stub('./src/ui/Logo', 'Logo')
    stub('react-native-svg', 'default', 'Path', 'Rect')
    mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
    const page = screen(require('./src/ui/home/Welcome').Welcome)
    const onPhone = () => {}, onDevices = () => {}
    for (const [locale, local, devices, hint, step] of [
      ['zh-CN', '在本机使用', '切换设备', '保存在此手机', '第 1 步'],
      ['zh-Hant-HK', '在本機使用', '切換裝置', '儲存在這部手機', '第 1 步'],
      ['en-US', 'Use this phone', 'Switch devices', 'saved on this phone', 'Step 1'],
      ['ja-JP', 'このスマートフォンで使う', 'デバイスを切り替える', 'この端末に保存', 'ステップ 1'],
      ['ko-KR', '이 휴대폰에서 사용', '기기 전환', '이 휴대폰에 저장', '1단계'],
    ]) {
      Intl.DateTimeFormat.prototype.resolvedOptions = () => ({ locale })
      const tree = page.render({ onPhone, onDevices })
      assert.equal(find(tree, 'Button', local)?.props.onPress, onPhone, locale)
      assert.equal(find(tree, 'Button', devices)?.props.onPress, onDevices, locale)
      const content = JSON.stringify(tree)
      assert.ok(content.includes(hint), locale)
      assert.ok(content.includes('"accessibilityLabel":"' + step), locale)
      if (locale !== 'zh-CN') assert.doesNotMatch(content, /在手机上直接|运行环境已内置/)
    }
    page.dispose()
  `)
})

test('without the bundled workspace both devices keep the native home, settings and chat routes', () => {
  phoneScreen(`
    stub('./src/ui/Logo', 'Logo')
    stub('./src/ui/newtask/NewTask', 'NewTask')
    stub('./src/ui/home/HomeSearch', 'HomeSearch')
    stub('./src/ui/home/ArchivedSessions', 'ArchivedSessions')
    stub('./src/ui/home/ComputerCard', 'ComputerCard')
    stub('./src/ui/home/WorkspaceHome', 'WorkspaceHome')
    stub('expo-linear-gradient', 'LinearGradient')
    stub('./src/ui/home/parts', 'Elapsed', 'TimeLabel', 'useNow')
    stub('./src/ui/chat/ChatDetails', 'GitSheet')
    stub('react-native-svg', 'default', 'Path', 'Rect')
    Intl.DateTimeFormat.prototype.resolvedOptions = () => ({ locale: 'zh-CN' })
    const registry = { hosts: [] }
    const app = { ready: true, registry }
    const connection = {}
    mock.module('./src/state/AppContext', () => ({ useApp: () => app, useConnection: () => connection }))
    const dashboard = { fresh: true }
    mock.module('./src/state/DashboardContext', () => ({ useDashboard: () => dashboard }))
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
    mock.module('react-native', () => ({ Platform, BackHandler: AppState, View: 'View', ScrollView: 'ScrollView', Pressable: 'Pressable', RefreshControl: 'RefreshControl' }))
    mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
    const entry = screen(require('./src/app/index').default)
    const home = screen(entry.render().type)
    const { Welcome } = require('./src/ui/home/Welcome')
    const page = screen(Welcome)
    const render = () => page.render(find(home.render(), Welcome).props)
    const button = tree => find(tree, 'Button', '在本机使用')
    assert.equal(button(render()), undefined)
    let starts = 0
    app.startPhone = async () => {
      starts++
      return true
    }
    require('expo-router').router.dismissTo = target => navigation.push(target)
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
    await find(remote, 'Button', '返回本机').props.onPress()
    assert.equal(starts, 2)
    assert.deepEqual(navigation, ['/hosts', '/hosts', '/'])
    delete app.startPhone
    assert.equal(find(home.render(), 'Button', '返回本机'), undefined)
    entry.dispose()
    composer.dispose()
    page.dispose()
    home.dispose()
  `)
})

test('the bundled workspace is the home of either device once selected, with a native startup fallback', () => {
  phoneScreen(`
    const app = { workspaceAvailable: true, ready: true, registry: { selectedId: null } }
    mock.module('./src/state/AppContext', () => ({ useApp: () => app }))
    stub('./src/ui/home/WorkspaceHome', 'WorkspaceHome')
    stub('./src/ui/home/Dashboard', 'Dashboard')
    const entry = screen(require('./src/app/index').default)
    assert.equal(entry.render().type, 'Dashboard')
    app.registry.selectedId = '@phone'
    const local = entry.render()
    assert.equal(local.type, 'WorkspaceHome')
    app.phoneError = '启动失败'
    assert.equal(entry.render().type, 'Dashboard')
    app.phoneError = ''
    app.registry.selectedId = 'desk'
    const paired = entry.render()
    assert.equal(paired.type, local.type)
    assert.notEqual(paired.key, local.key)
    app.workspaceAvailable = false
    assert.equal(entry.render().type, 'Dashboard')
    entry.dispose()
  `)
})
