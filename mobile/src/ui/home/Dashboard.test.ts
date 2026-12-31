import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'
import { expoNavigation } from '../test/routeParams'

const setup = `
  const root = '/data/user/0/fixture/files/project'
  const session = (id, workDir = root) => ({ id, workDir, title: '任务' + id, modifiedAt: '2026-01-01' })
  const host = { id: '@phone', name: '此手机', auth: 'lan' }
  const app = { ready: true, phoneProject: root }
  let client = { host, get: async () => ({ providers: [] }) }
  let refreshes = 0, gitRefreshes = 0
  const dashboard = {
    fresh: true, loading: false, refresh: () => refreshes++,
    snapshot: { hostId: host.id, sessions: [session('1')], activity: [] },
  }
  mock.module('./src/state/AppContext', () => ({
    useApp: () => app, useConnection: () => ({ host: client.host, client }),
  }))
  mock.module('./src/state/DashboardContext', () => ({ useDashboard: () => dashboard }))
  mock.module('./src/state/h5', () => ({ isH5: false, reconnectH5() {} }))
  mock.module('react-native', () => ({
    Platform: { OS: 'android' }, View: 'View', ScrollView: 'ScrollView', Pressable: 'Pressable', RefreshControl: 'RefreshControl',
    TextInput: 'TextInput', useWindowDimensions: () => ({ height: 800 }),
    Animated: { Value: class { interpolate() {} }, timing: () => ({ start() {} }), View: 'AnimatedView' },
    BackHandler: { addEventListener: () => ({ remove() {} }) }, Easing: { out() {} },
  }))
  mock.module('expo-router', () => ({
    Stack: { Screen: 'Stack.Screen' }, useLocalSearchParams: () => route, useFocusEffect: fn => effect(fn, [fn]),
    router: { push: input => navigation.push(input) },
  }))
  mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
  mock.module('./src/ui/kit', () => ({
    useColors: () => ({}), ScreenView: 'ScreenView', EmptyState: 'EmptyState', InlineError: 'InlineError', Loading: 'Loading',
    Icon: 'Icon', IconButton: 'IconButton', Mono: 'Mono', StatusGlyph: 'StatusGlyph', Dot: 'Dot', Spinner: 'Spinner',
    Button: 'Button', Group: 'Group', FloatingButton: 'FloatingButton', SearchField: 'SearchField', TextButton: 'TextButton', NavBar: 'NavBar',
  }))
  stub('expo-linear-gradient', 'LinearGradient')
  stub('./src/ui/Logo', 'Logo')
  stub('./src/ui/KeyboardViewport', 'KeyboardViewport')
  stub('./src/ui/home/Welcome', 'Welcome')
  stub('./src/ui/newtask/NewTask', 'NewTask')
  stub('./src/ui/chat/ChatDetails', 'GitSheet')
  mock.module('./src/ui/home/useBackgroundCounts', () => ({ useBackgroundCounts: () => ({}) }))
  mock.module('./src/ui/home/useHomeGit', () => ({ useHomeGit: () => ({ groups: new Map(), refresh: () => gitRefreshes++ }) }))
  const home = screen(require('./src/ui/home/Dashboard').Dashboard)
  const { ProjectHeader, ProjectSessionRow, RecentRow } = require('./src/ui/home/LightRows')
  const render = node => {
    const component = screen(node.type)
    const tree = component.render(node.props)
    component.dispose()
    return tree
  }
  const press = node => node.props.onPress()
  const label = node => find(node, 'Pressable').props.accessibilityLabel
  const { ComputerCard } = require('./src/ui/home/ComputerCard')
  const card = () => label(render(find(home.render(), ComputerCard)))
  const control = () => find(home.render(), 'ScrollView').props.refreshControl.props
  const pull = async () => {
    control().onRefresh()
    home.render()
    await tick()
  }
`

test('the task panel gear uses the connected settings tab and keeps native settings available during recovery', () => {
  phoneScreen(setup + `
    const tabs = []
    require('expo-router').router.dismissTo = target => navigation.push(target)
    const release = require('./src/ui/navigation').bindWorkspaceSettings(host.id, tab => tabs.push(tab))
    const settings = () => press(find(home.render(), 'FloatingButton', '设置'))
    settings()
    assert.deepEqual(tabs, ['general'])
    assert.deepEqual(navigation, ['/'])
    release()
    settings()
    assert.deepEqual(navigation, ['/', '/settings'])
    assert.deepEqual(tabs, ['general'])
    home.dispose()
  `)
})

test('the reconnect panel never renders dashboard, device storage or runtime error bodies', () => {
  phoneScreen(setup + `
    const sensitive = 'Bearer private-key mail@fixture.invalid /internal/path transcript'
    dashboard.fresh = false
    dashboard.failure = 'failed'
    dashboard.error = sensitive
    for (const failure of [{}, { error: sensitive }, { error: '', phoneError: sensitive }]) {
      Object.assign(app, failure)
      const tree = home.render()
      assert.ok(find(tree, 'InlineError').props.text)
      assert.doesNotMatch(JSON.stringify(tree), /private-key|mail@|internal|transcript/)
    }
    assert.equal(refreshes, 0)
    home.dispose()
  `)
})

test('pulling down refreshes the phone card in place and ignores late results from a previous pull', () => {
  phoneScreen(setup + `
    const pending = []
    let configured = true
    client.get = async (path, { signal }) => {
      if (path === '/api/providers') return { activeId: 'a', providers: [{ id: 'a', hasApiKey: configured }] }
      assert.equal(path, '/api/models/current')
      return new Promise((resolve, reject) => pending.push({ signal, resolve, reject }))
    }
    home.render()
    await tick()
    pending[0].resolve({ model: { name: '旧模型' } })
    await tick()
    assert.match(card(), /运行中 · 旧模型/)
    dashboard.snapshot = { ...dashboard.snapshot, checkedAt: Date.now() }
    home.render()
    await tick()
    assert.equal(pending.length, 1, 'routine dashboard polls do not reload models')
    await pull()
    assert.equal(pending.length, 2)
    assert.equal(control().refreshing, true)
    await pull()
    assert.ok(pending[1].signal.aborted)
    pending[2].resolve({ model: { name: '新模型' } })
    await tick()
    pending[1].resolve({ model: { name: '过期回复' } })
    await tick()
    assert.match(card(), /运行中 · 新模型/)
    assert.equal(control().refreshing, false)
    await pull()
    pending[3].reject(new Error('offline'))
    await tick()
    assert.doesNotMatch(card(), /新模型/)
    configured = false
    await pull()
    assert.match(card(), /模型未配置/)
    assert.equal(refreshes, 4)
    assert.equal(gitRefreshes, 4)
    dashboard.fresh = false
    dashboard.failure = 'offline'
    assert.match(card(), /本机已断开/)
    dashboard.fresh = true
    dashboard.failure = null
    configured = true
    home.render()
    await tick()
    pending[4].resolve({ model: { name: '恢复后的模型' } })
    await tick()
    assert.match(card(), /恢复后的模型/)
    home.dispose()
  `)
})

test('the paired computer keeps its repository name, model and public pairing status', () => {
  phoneScreen(setup + `
    client.host = { id: 'desktop', name: '书房电脑', auth: 'remote' }
    dashboard.snapshot.hostId = 'desktop'
    dashboard.snapshot.sessions = [{ ...session('1', '/trees/dev'), projectRoot: root }]
    let authenticated = true
    const requests = []
    client.get = async path => {
      requests.push(path)
      if (path === '/api/public-access/session') return { authenticated, expiresAt: Date.now() + 3600000 }
      return { model: { name: '桌面模型' } }
    }
    home.render()
    await tick()
    assert.match(card(), /配对还剩 1 天/)
    authenticated = false
    await pull()
    assert.match(card(), /新任务用 桌面模型/)
    assert.deepEqual(requests, ['/api/models/current', '/api/public-access/session', '/api/models/current', '/api/public-access/session'])
    assert.equal(label(render(find(home.render(), RecentRow))), '任务1，project')
    const header = render(find(home.render(), ProjectHeader))
    assert.equal(find(header, 'Pressable').props.disabled, true)
    press(find(header, 'IconButton', '在 project 新任务'))
    assert.deepEqual(navigation.pop(), { pathname: '/new', params: { host: 'desktop', dir: root } })
    home.dispose()
  `)
})

test.each(['@phone', 'desktop'])('opening a new task preserves literal escapes in the selected project on %s', device => {
  phoneScreen(setup + expoNavigation + `
    client.host = { ...host, id: ${JSON.stringify(device)} }
    dashboard.snapshot.hostId = client.host.id
    const NewSession = require('./src/app/new').default
    for (const name of ['中文%2F项目', 'a%20b%23%25+ #', '100%', '普通项目']) {
      const dir = root + '/' + name
      dashboard.snapshot = { ...dashboard.snapshot, sessions: [session('1', dir)] }
      const header = render(find(home.render(), ProjectHeader))
      press(find(header, 'IconButton', '在 ' + name + ' 新任务'))
      const target = navigation.pop()
      assert.equal(target.pathname, '/new')
      Object.assign(route, routeParams(target))
      const task = NewSession()
      assert.equal(task.props.hostId, client.host.id)
      assert.equal(task.props.initialDir, dir)
    }
    home.dispose()
  `)
})

const searchSetup = setup + `
  const { HomeSearch } = require('./src/ui/home/HomeSearch')
  const { SearchRow } = require('./src/ui/home/SessionRows')
  const search = screen(HomeSearch)
  const openSearch = () => press(find(home.render(), 'FloatingButton', '搜索任务或项目'))
  const results = () => search.render(find(home.render(), HomeSearch).props)
  const query = value => {
    find(results(), 'SearchField').props.onChangeText(value)
    return results()
  }
  const chips = tree => find(tree, 'ScrollView').props.children.flat().filter(Boolean)
  const chip = (tree, name) => chips(tree).find(item => item.props.label === name)
`

test('paired waiting and running tasks open on their own host from recent and search and become read-only offline', () => {
  phoneScreen(searchSetup + `
    const { OfflineRow } = require('./src/ui/home/LightRows')
    client.host = { id: 'desk', name: '书房电脑', auth: 'lan' }
    const chat = { pathname: '/chat/[id]', params: { host: 'desk', id: '1' } }
    for (const [activity, status, offline] of [
      [{ activityState: 'waiting', toolName: 'Bash', requestId: 'q' }, /想运行命令/, /在等你批准 · 连上后才能处理/],
      [{ activityState: 'running', preview: '读取文件' }, /进行中/, /断开时在运行 · 状态未知/],
    ]) {
      dashboard.fresh = true
      dashboard.failure = null
      dashboard.snapshot = { hostId: 'desk', sessions: [session('1')], activity: [{ id: '1', ...activity }] }
      const recent = render(find(home.render(), RecentRow))
      assert.match(label(recent), status)
      press(find(recent, 'Pressable'))
      openSearch()
      const match = render(find(query('任务1'), SearchRow))
      assert.match(match.props.accessibilityLabel, status)
      press(match)
      assert.deepEqual(navigation.splice(0), [chat, chat])
      find(home.render(), HomeSearch).props.onCancel()
      dashboard.fresh = false
      dashboard.failure = 'offline'
      const snapshot = render(find(home.render(), OfflineRow))
      assert.match(JSON.stringify(snapshot), offline)
      assert.equal(find(snapshot, 'Pressable'), undefined)
    }
    search.dispose()
    home.dispose()
  `)
})

const connected = searchSetup + `
  const { FloatingComposer } = require('./src/ui/home/LightRows')
  const { TaskRow } = require('./src/ui/home/parts')
  const { bindWorkspaceSettings } = require('./src/ui/navigation')
  const targets = [], drafts = new Map()
  require('expo-router').router.dismissTo = target => navigation.push(target)
  const bind = id => bindWorkspaceSettings(id, () => {}, { drafts, open: target => targets.push(target) })
  const create = () => press(find(home.render(), FloatingComposer))
`

test.each(['@phone', 'desk'])('project and native search keep literal path escapes through Expo on %s', id => {
  phoneScreen(connected + `
    const { getStateFromPath } = require('expo-router/build/fork/getStateFromPath')
    const { resolveHref } = require('expo-router/build/link/href')
    mock.module('expo-router/build/Route', () => ({ LocalRouteParamsContext: {} }))
    mock.module('expo-router/build/link/preview/PreviewRouteContext', () => ({ usePreviewInfo: () => ({}) }))
    const hooks = require('react')
    const use = () => route
    mock.module('react', () => ({ ...hooks, use, default: { ...React, use } }))
    const { useLocalSearchParams } = require('expo-router/build/hooks/useLocalSearchParams')
    const router = require('expo-router')
    mock.module('expo-router', () => ({ ...router, useLocalSearchParams }))
    const NewSession = require('./src/app/new').default
    const id = ${JSON.stringify(id)}
    client.host = { ...host, id }
    const name = '项目%2F%20%23%25 +#'
    const dir = root + '/' + name
    dashboard.snapshot = { hostId: id, sessions: [session('1', dir)], activity: [] }
    const check = () => {
      const target = navigation.pop()
      assert.equal(target.pathname, '/new')
      const state = getStateFromPath(resolveHref(target), { screens: { new: 'new' } })
      Object.assign(route, state.routes[0].params)
      const task = NewSession()
      assert.equal(task.props.hostId, id)
      assert.equal(task.props.initialDir, dir)
    }
    const fromProject = () => find(home.render(), ProjectHeader).props.onNewTask()
    fromProject()
    check()
    const release = bind(id)
    fromProject()
    assert.deepEqual(targets, [{ type: 'new', workDir: dir }])
    openSearch()
    press(render(chip(results(), name)))
    press(find(results(), 'TextButton', '原生新任务'))
    check()
    release()
    search.dispose()
    home.dispose()
  `)
})

test.each(['@phone', 'lan', 'remote'])('all-project search creates an unscoped workspace draft or resumes the native draft on %s', id => {
  phoneScreen(connected + `
    const id = ${JSON.stringify(id)}
    client.host = { ...host, id, auth: id === 'remote' ? 'remote' : 'lan' }
    dashboard.snapshot = { hostId: id, sessions: [], activity: [] }
    const release = bind(id)
    openSearch()
    const start = () => find(results(), 'IconButton', '工作区新任务')
    assert.ok(find(results(), 'EmptyState'))
    assert.ok(start(), 'empty search must allow a workspace draft')
    press(start())
    assert.deepEqual(targets.splice(0), [{ type: 'new' }])
    assert.deepEqual(navigation.splice(0), ['/'])
    const native = { pathname: '/new', params: { host: id } }
    press(find(results(), 'TextButton', '原生新任务'))
    assert.deepEqual(navigation.splice(0), [native])

    const dir = root + '/笔记'
    dashboard.snapshot = { ...dashboard.snapshot, sessions: [session('1', dir)] }
    query('没有匹配')
    press(render(chip(results(), '笔记')))
    assert.equal(start(), undefined)
    press(find(results(), 'IconButton', '在 笔记 新任务'))
    press(render(chip(results(), '全部项目')))
    assert.ok(find(results(), 'EmptyState'))
    press(start())
    assert.deepEqual(targets.splice(0), [{ type: 'new', workDir: dir }, { type: 'new' }])
    assert.deepEqual(navigation.splice(0), ['/', '/'])

    const beforeEdit = start()
    drafts.set(id + ':new', '原生草稿')
    assert.equal(start(), undefined)
    press(beforeEdit)
    press(find(results(), 'TextButton', '继续原生草稿'))
    assert.deepEqual(navigation.splice(0), [native, native])
    assert.deepEqual(targets, [])
    drafts.clear()
    assert.ok(start())
    dashboard.fresh = false
    dashboard.failure = 'offline'
    assert.equal(start(), undefined)
    dashboard.fresh = true
    dashboard.failure = null
    release()
    assert.equal(start(), undefined)
    search.dispose()
    home.dispose()
  `)
})

test.each(['@phone', 'lan', 'remote'])('project search offers the same workspace creation as the project header on %s', id => {
  phoneScreen(connected + expoNavigation + `
    const id = ${JSON.stringify(id)}
    client.host = { ...host, id, auth: id === 'remote' ? 'remote' : 'lan' }
    const dir = (id === '@phone' ? root : 'D:/Work') + '/项目%2F'
    dashboard.snapshot = { hostId: id, sessions: [session('1', dir)], activity: [] }
    const release = bind(id)
    openSearch()
    const start = () => find(results(), 'IconButton', '在 项目%2F 新任务')
    assert.equal(start(), undefined)
    press(render(chip(results(), '项目%2F')))
    query('没有匹配')
    press(start())
    assert.deepEqual(targets.splice(0), [{ type: 'new', workDir: dir }])
    assert.deepEqual(navigation.splice(0), ['/'])
    const beforeEdit = start()
    const { newTaskDraftKey } = require('./src/core/newTask')
    drafts.set(newTaskDraftKey(id, dir), '待发送')
    assert.equal(start(), undefined)
    assert.ok(find(results(), 'TextButton', '继续原生草稿'))
    press(beforeEdit)
    const target = navigation.pop()
    assert.deepEqual(target, { pathname: '/new', params: { host: id, dir: dir.replace('%', '%25') } })
    Object.assign(route, routeParams(target))
    const task = require('./src/app/new').default()
    assert.equal(task.props.hostId, id)
    assert.equal(task.props.initialDir, dir)
    assert.deepEqual(targets, [])
    drafts.clear()
    dashboard.snapshot = { ...dashboard.snapshot, sessions: [] }
    assert.equal(start(), undefined)
    assert.equal(find(results(), 'IconButton', '工作区新任务'), undefined)
    release()
    search.dispose()
    home.dispose()
  `)
})

test('only the selected paired project resumes its native text or materials from the panel and search', () => {
  phoneScreen(connected + `
    const { parkComposer, clearParkedComposer } = require('./src/ui/chat/queue')
    client.host = { id: 'desk', name: '书房电脑', auth: 'remote' }
    dashboard.snapshot = { hostId: 'desk', sessions: [session('1', 'D:/Work/App')], activity: [] }
    const release = bind('desk')
    const header = () => find(home.render(), ProjectHeader).props.onNewTask()
    const native = { pathname: '/new', params: { host: 'desk', dir: 'D:/Work/App' } }
    drafts.set('desk:new', '未选目录的旧稿')
    header()
    assert.deepEqual(targets.pop(), { type: 'new', workDir: 'D:/Work/App' })
    create()
    assert.deepEqual(navigation.pop(), { pathname: '/new', params: { host: 'desk' } })
    drafts.delete('desk:new')
    const key = 'desk:new:d:/work/app'
    drafts.set(key, '当前项目')
    header()
    assert.deepEqual(navigation.pop(), native)
    create()
    assert.deepEqual(targets.pop(), { type: 'new' })
    openSearch()
    press(render(chip(results(), 'App')))
    press(find(results(), 'TextButton', '继续原生草稿'))
    assert.deepEqual(navigation.pop(), native)
    drafts.delete(key)
    parkComposer(key, { attachments: [{ name: '照片' }], team: false })
    press(find(results(), 'TextButton', '继续原生草稿'))
    assert.deepEqual(navigation.pop(), native)
    clearParkedComposer(key)
    assert.ok(find(results(), 'TextButton', '原生新任务'))
    release()
    search.dispose()
    home.dispose()
  `)
})

test('a named phone draft only diverts its own project and the unfiltered resume action', () => {
  phoneScreen(connected + `
    const { taskDraftStore } = require('./src/ui/newtask/taskDraft')
    const store = taskDraftStore(drafts, host.id)
    const first = root + '/甲'
    const second = root + '/乙'
    const release = bind(host.id)
    const { parkComposer, clearParkedComposer } = require('./src/ui/chat/queue')
    parkComposer('@phone:new', { project: '甲', attachments: [], team: true })
    dashboard.snapshot = { ...dashboard.snapshot, sessions: [session('2', second), session('1', first)] }
    find(home.render(), ProjectHeader).props.onNewTask()
    assert.deepEqual(targets.pop(), { type: 'new', workDir: second })
    clearParkedComposer('@phone:new')
    store.save({ ...store.load(first, root), draft: 'A' })
    find(home.render(), ProjectHeader).props.onNewTask()
    assert.deepEqual(targets.pop(), { type: 'new', workDir: second })
    create()
    assert.deepEqual(navigation.pop(), { pathname: '/new', params: { host: host.id } })
    openSearch()
    press(render(chip(results(), '乙')))
    const start = find(results(), 'TextButton', '原生新任务')
    assert.ok(start)
    press(start)
    assert.deepEqual(navigation.pop(), { pathname: '/new', params: { host: host.id, dir: second } })
    store.save({ ...store.load(second, root), draft: 'B' })
    press(render(chip(results(), '甲')))
    press(find(results(), 'TextButton', '继续原生草稿'))
    assert.deepEqual(navigation.pop(), { pathname: '/new', params: { host: host.id, dir: first } })
    // 旧的默认项目稿与当前具名项目稿可以同时存在，选默认项目不能取到乙。
    drafts.set('@phone:new', '旧稿')
    dashboard.snapshot = { ...dashboard.snapshot, sessions: [session('3', root)] }
    press(render(chip(results(), '默认项目')))
    press(find(results(), 'TextButton', '继续原生草稿'))
    const selected = navigation.pop()
    assert.equal(store.load(selected.params.dir ?? '', root).draft, '旧稿')
    release()
    search.dispose()
    home.dispose()
  `)
})

test('a text-only draft in the phone root remains the active first task until cleared', () => {
  phoneScreen(connected + `
    const { taskDraftStore } = require('./src/ui/newtask/taskDraft')
    const store = taskDraftStore(drafts, host.id)
    const release = bind(host.id)
    const saved = store.save({ ...store.load(root, root), draft: '首页草稿' })
    create()
    assert.deepEqual(navigation.pop(), { pathname: '/new', params: { host: host.id } })
    assert.equal(store.load('', root).draft, '首页草稿')
    store.save({ ...saved, draft: '' })
    create()
    assert.deepEqual(targets, [{ type: 'new' }])
    assert.deepEqual(navigation, ['/'])
    release()
    home.dispose()
  `)
})

test('recent, project and search rows and both new-task buttons return to the bound workspace', () => {
  phoneScreen(connected + `
    const release = bind(host.id)
    dashboard.snapshot.sessions = Array.from({ length: 7 }, (_, i) => session(String(i)))
    press(find(home.render(), RecentRow))
    press(find(home.render(), ProjectSessionRow))
    find(home.render(), ProjectHeader).props.onNewTask()
    create()
    openSearch()
    press(find(render(find(query('任务2'), SearchRow)), TaskRow))
    assert.deepEqual(targets, [
      { type: 'session', sessionId: '0', title: '任务0' },
      { type: 'session', sessionId: '5', title: '任务5' },
      { type: 'new', workDir: root },
      { type: 'new' },
      { type: 'session', sessionId: '2', title: '任务2' },
    ])
    assert.deepEqual(navigation, ['/', '/', '/', '/', '/'])
    release()
    search.dispose()
    home.dispose()
  `)
})

test.each(['lan', 'remote'])('a paired search result opens native chat without dismissing search or acting on a waiting request (%s)', auth => {
  phoneScreen(connected + `
    client.host = { id: 'desk', name: '书房电脑', auth: '${auth}' }
    dashboard.snapshot = {
      hostId: 'desk', sessions: [session('1'), session('2', '/笔记')],
      activity: [{ id: '2', activityState: 'waiting', toolName: 'ComputerUse', requestId: 'approval' }],
    }
    const release = bind('desk')
    openSearch()
    press(render(chip(results(), '笔记')))
    assert.match(find(results(), 'Text').props.children, /浏览器实况.*旧版审批/)
    const hint = find(results(), 'Text').props.children
    assert.match(hint, /工作区.*「＋」.*拍照.*相册.*文件/)
    assert.match(hint, /旧版审批.*「原生打开」/)
    const row = render(find(query('任务'), SearchRow))
    const native = find(row, 'TextButton', '原生打开')
    assert.ok(native, 'the secondary action must be visible alongside the search result')
    assert.match(native.props.accessibilityLabel, /任务2/)
    press(native)
    assert.deepEqual(navigation, [{ pathname: '/chat/[id]', params: { host: 'desk', id: '2' } }])
    assert.deepEqual(targets, [])
    assert.equal(find(results(), 'SearchField').props.value, '任务')
    assert.equal(chip(results(), '笔记').props.selected, true)
    press(find(results(), 'TextButton', '原生新任务'))
    assert.deepEqual(navigation.pop(), { pathname: '/new', params: { host: 'desk', dir: '/笔记' } })
    press(find(row, TaskRow))
    assert.deepEqual(targets, [{ type: 'session', sessionId: '2', title: '任务2' }])
    assert.equal(navigation.at(-1), '/')
    release()
    search.dispose()
    home.dispose()
  `)
})

test('native creation from search works on an empty phone and uses the selected project even without matches', () => {
  phoneScreen(connected + `
    const release = bind(host.id)
    dashboard.snapshot.sessions = []
    openSearch()
    const native = () => find(results(), 'TextButton', '原生新任务')
    assert.ok(native(), 'the first task needs a visible camera and photo path')
    const hint = find(results(), 'Text').props.children
    assert.match(hint, /拍照.*相册/)
    assert.doesNotMatch(hint, /旧版审批/)
    assert.match(hint, /工作区.*「＋」.*拍照.*相册.*文件/)
    assert.doesNotMatch(hint, /浏览器实况/)
    press(native())
    dashboard.snapshot = { ...dashboard.snapshot, sessions: [session('1', root + '/笔记')] }
    press(render(chip(results(), '笔记')))
    query('没有匹配')
    assert.ok(find(results(), 'EmptyState'))
    assert.match(native().props.accessibilityLabel, /笔记/)
    press(native())
    assert.deepEqual(navigation, [
      { pathname: '/new', params: { host: '@phone' } },
      { pathname: '/new', params: { host: '@phone', dir: root + '/笔记' } },
    ])
    dashboard.snapshot = { ...dashboard.snapshot, sessions: [] }
    assert.equal(native().props.disabled, true, 'losing a project must not create in the default directory')
    assert.deepEqual(targets, [])
    release()
    search.dispose()
    home.dispose()
  `)
})

test('a search filter cannot move a parked native draft into a different project', () => {
  phoneScreen(connected + `
    const { parkComposer, parkedComposer, clearParkedComposer } = require('./src/ui/chat/queue')
    const release = bind(host.id)
    openSearch()
    press(render(chip(results(), '默认项目')))
    const before = find(results(), 'TextButton', '原生新任务')
    parkComposer('@phone:new', { project: '原稿', team: false, attachments: [{ name: '照片' }] })
    press(before)
    assert.deepEqual(navigation.pop(), { pathname: '/new', params: { host: '@phone' } })
    const resume = find(results(), 'TextButton', '继续原生草稿')
    assert.ok(resume, 'the native draft should be resumed with its own project')
    press(resume)
    assert.deepEqual(navigation, [{ pathname: '/new', params: { host: '@phone' } }])
    assert.equal(parkedComposer('@phone:new').project, '原稿')
    assert.equal(parkedComposer('@phone:new').attachments[0].name, '照片')
    press(find(results(), 'IconButton', '在 默认项目 新任务'))
    assert.deepEqual(targets, [{ type: 'new', workDir: root }])
    clearParkedComposer('@phone:new')
    // The native editor may have consumed the legacy draft while search was covered.
    press(resume)
    assert.deepEqual(navigation.pop(), { pathname: '/new', params: { host: '@phone', dir: root } })
    release()
    search.dispose()
    home.dispose()
  `)
})

test('search only offers a second chat action when the ordinary tap can enter this workspace', () => {
  phoneScreen(connected + `
    const { putPendingTask, peekPendingTask, clearPendingTask } = require('./src/core/pendingTask')
    openSearch()
    const row = () => render(find(results(), SearchRow))
    const native = () => find(row(), 'TextButton', '原生打开')
    const newTask = () => find(results(), 'TextButton', '原生新任务')
    assert.equal(newTask(), undefined)
    assert.equal(native(), undefined)
    const settingsOnly = bindWorkspaceSettings(host.id, assert.fail)
    assert.equal(newTask(), undefined)
    assert.equal(find(results(), 'TextButton', '继续原生草稿'), undefined)
    settingsOnly()
    const other = bind('other')
    assert.equal(newTask(), undefined)
    assert.equal(native(), undefined)
    other()
    const release = bind(host.id)
    putPendingTask(host.id, '1', { content: '原生首发', attachments: [] })
    assert.equal(native(), undefined)
    press(find(row(), TaskRow))
    assert.equal(peekPendingTask(host.id, '1').content, '原生首发')
    clearPendingTask(host.id, '1')
    drafts.set('@phone:1', '未发送')
    assert.equal(native(), undefined)
    drafts.delete('@phone:1')
    press(native())
    const chat = { pathname: '/chat/[id]', params: { host: host.id, id: '1' } }
    assert.deepEqual(navigation, [chat, chat])
    assert.deepEqual(targets, [])
    dashboard.fresh = false
    dashboard.failure = 'offline'
    assert.equal(newTask(), undefined)
    assert.equal(native(), undefined)
    release()
    search.dispose()
    home.dispose()
  `)
})

test('native pending tasks and unsent text or materials stay on their original device and route', () => {
  phoneScreen(connected + `
    const { putPendingTask, peekPendingTask, clearPendingTask } = require('./src/core/pendingTask')
    const { parkComposer, parkedComposer, clearParkedComposer } = require('./src/ui/chat/queue')
    const release = bind(host.id)
    const recent = () => press(find(home.render(), RecentRow))
    const native = { pathname: '/chat/[id]', params: { id: '1', host: host.id } }
    putPendingTask(host.id, '1', { content: '首次发送', attachments: [] })
    const pending = peekPendingTask(host.id, '1')
    recent()
    assert.deepEqual(navigation.pop(), native)
    assert.equal(peekPendingTask(host.id, '1'), pending)
    clearPendingTask(host.id, '1')
    drafts.set('@phone:1', '继续写')
    recent()
    assert.deepEqual(navigation.pop(), native)
    assert.equal(drafts.get('@phone:1'), '继续写')
    drafts.delete('@phone:1')
    parkComposer('@phone:1', { team: true, attachments: [] })
    recent()
    assert.deepEqual(navigation.pop(), native)
    assert.equal(parkedComposer('@phone:1').team, true)
    clearParkedComposer('@phone:1')
    drafts.set('@phone:new', '原生新任务')
    find(home.render(), ProjectHeader).props.onNewTask()
    assert.deepEqual(navigation.pop(), { pathname: '/new', params: { host: host.id, dir: root } })
    assert.equal(drafts.get('@phone:new'), '原生新任务')
    drafts.delete('@phone:new')
    parkComposer('@phone:new', { team: false, attachments: [{ name: '素材' }] })
    create()
    assert.deepEqual(navigation.pop(), { pathname: '/new', params: { host: host.id } })
    assert.equal(parkedComposer('@phone:new').attachments[0].name, '素材')
    clearParkedComposer('@phone:new')
    assert.deepEqual(targets, [])
    drafts.set('desk:new', '另一台设备')
    putPendingTask('desk', '1', { content: '另一台设备', attachments: [] })
    recent()
    create()
    assert.deepEqual(targets, [{ type: 'session', sessionId: '1', title: '任务1' }, { type: 'new' }])
    assert.deepEqual(navigation, ['/', '/'])
    release()
    home.dispose()
  `)
})

test('a bound paired workspace defers only to the matching project draft or parked materials', () => {
  phoneScreen(connected + `
    const { parkComposer, clearParkedComposer } = require('./src/ui/chat/queue')
    const release = bind('desk')
    client.host = { ...host, id: 'desk' }
    dashboard.snapshot.hostId = 'desk'
    const dir = 'D:/Work/Notes'
    const key = 'desk:new:d:/work/notes'
    const start = path => {
      dashboard.snapshot = { ...dashboard.snapshot, sessions: [session('1', path)] }
      find(home.render(), ProjectHeader).props.onNewTask()
    }
    const native = { pathname: '/new', params: { host: 'desk', dir } }
    drafts.set(key, '继续编辑')
    start(dir)
    assert.deepEqual(navigation.pop(), native)
    assert.equal(drafts.get(key), '继续编辑')
    drafts.delete(key)
    parkComposer(key, { team: false, attachments: [{ name: '资料' }] })
    start(dir)
    assert.deepEqual(navigation.pop(), native)
    start('D:/Other')
    assert.deepEqual(targets, [{ type: 'new', workDir: 'D:/Other' }])
    assert.deepEqual(navigation, ['/'])
    clearParkedComposer(key)
    release()
    home.dispose()
  `)
})

test('the empty phone panel uses the workspace for new tasks and keeps native first submissions mounted', () => {
  phoneScreen(connected + `
    dashboard.snapshot.sessions = []
    const release = bind(host.id)
    assert.equal(find(home.render(), 'NewTask'), undefined)
    create()
    assert.deepEqual(targets, [{ type: 'new' }])
    assert.deepEqual(navigation, ['/'])
    release()
    home.dispose()
    const fallback = screen(require('./src/ui/home/Dashboard').Dashboard)
    find(fallback.render(), 'NewTask').props.onPosting(true)
    const ready = bind(host.id)
    dashboard.snapshot = { ...dashboard.snapshot, sessions: [session('1')] }
    assert.ok(find(fallback.render(), 'NewTask'))
    ready()
    fallback.dispose()
  `)
})

test('a phone panel waiting for its first snapshot uses the workspace that became ready before the editor mounted', () => {
  phoneScreen(connected + `
    dashboard.snapshot = null
    assert.equal(find(home.render(), 'NewTask'), undefined)
    const release = bind(host.id)
    dashboard.snapshot = { hostId: host.id, sessions: [], activity: [] }
    assert.equal(find(home.render(), 'NewTask'), undefined)
    create()
    assert.deepEqual(targets, [{ type: 'new' }])
    assert.deepEqual(navigation, ['/'])
    release()
    home.dispose()
  `)
})

test('the empty phone panel keeps its native draft editor after it claims parked materials', () => {
  phoneScreen(connected + `
    const { parkComposer, clearParkedComposer } = require('./src/ui/chat/queue')
    const release = bind(host.id)
    dashboard.snapshot.sessions = []
    parkComposer('@phone:new', { team: false, attachments: [{ name: '素材' }] })
    assert.ok(find(home.render(), 'NewTask'))
    clearParkedComposer('@phone:new')
    dashboard.snapshot = { ...dashboard.snapshot, checkedAt: Date.now() }
    assert.ok(find(home.render(), 'NewTask'))
    assert.deepEqual(targets, [])
    release()
    home.dispose()
  `)
})

test('legacy session ids unsupported by the workspace keep the original native route', () => {
  phoneScreen(connected + `
    const release = bind(host.id)
    const id = 'legacy.session.1'
    dashboard.snapshot.sessions = [session(id)]
    press(find(home.render(), RecentRow))
    assert.deepEqual(navigation, [{ pathname: '/chat/[id]', params: { id, host: host.id } }])
    assert.deepEqual(targets, [])
    release()
    home.dispose()
  `)
})

test('the paired panel dismisses to home only after a successful phone switch', () => {
  phoneScreen(setup + `
    client.host = { id: 'desktop', name: '书房电脑', auth: 'remote' }
    dashboard.snapshot.hostId = client.host.id
    require('expo-router').router.dismissTo = target => navigation.push(target)
    let finish
    app.startPhone = () => new Promise(resolve => { finish = resolve })
    for (const result of [false, true]) {
      const pending = press(find(home.render(), 'Button', '返回本机'))
      assert.deepEqual(navigation, [])
      finish(result)
      await pending
      assert.deepEqual(navigation, result ? ['/'] : [])
    }
    home.dispose()
  `)
})

test('recent tasks, project filters and search results use the phone project name and hide the private path', () => {
  phoneScreen(searchSetup + `
    dashboard.snapshot.sessions = [session('1', root + '/'), { ...session('2', root + '/笔记'), projectRoot: root }]
    assert.match(label(render(find(home.render(), RecentRow))), /任务1，默认项目/)
    assert.match(label(render(find(home.render(), ProjectHeader))), /默认项目/)
    openSearch()
    query('默认项目')
    const result = render(find(results(), SearchRow))
    assert.equal(result.props.accessibilityLabel, '任务1，默认项目')
    assert.equal(result.props.subtitle.props.children[0].props.text, '默认项目')
    press(result)
    assert.deepEqual(navigation.pop(), { pathname: '/chat/[id]', params: { id: '1', host: '@phone' } })
    for (const privateName of ['project', '/data/user']) {
      query(privateName)
      assert.ok(find(results(), 'EmptyState'))
    }
    query('笔记')
    assert.equal(render(find(results(), SearchRow)).props.accessibilityLabel, '任务2，笔记')
    query('')
    press(render(chip(results(), '默认项目')))
    assert.equal(find(results(), 'Text').props.children.join(''), '在 默认项目 中找到 1 个任务')
    search.dispose()
    home.dispose()
  `)
})

test('switching between one project and all projects resets the search result page', () => {
  phoneScreen(searchSetup + `
    const { MoreRow } = require('./src/ui/home/SessionRows')
    dashboard.snapshot.sessions = Array.from({ length: 32 }, (_, i) => session(String(i)))
    dashboard.snapshot.sessions.push(session('other', root + '/笔记'))
    openSearch()
    for (const [name, remaining] of [['默认项目', 2], ['全部项目', 3]]) {
      press(find(results(), MoreRow))
      assert.equal(find(results(), MoreRow), undefined)
      press(render(chip(results(), name)))
      assert.equal(find(results(), MoreRow).props.count, remaining)
    }
    search.dispose()
    home.dispose()
  `)
})

test('the archive shortcut next to all projects is available only with an empty search', () => {
  phoneScreen(searchSetup + `
    const { ArchivedSessions } = require('./src/ui/home/ArchivedSessions')
    openSearch()
    const tree = results()
    assert.deepEqual(chips(tree).slice(0, 2).map(item => item.props.label), ['全部项目', '已归档'])
    const archive = render(chip(tree, '已归档'))
    assert.equal(label(archive), '已归档')
    press(archive)
    find(home.render(), ArchivedSessions).props.onBack()
    assert.equal(chip(query('任务'), '已归档'), undefined)
    assert.ok(chip(query('  '), '已归档'))
    search.dispose()
    home.dispose()
  `)
})

const bodySearchSetup = searchSetup + `
  const { Highlight, RowGroup } = require('./src/ui/home/parts')
  const timers = new Set()
  const requests = []
  globalThis.setTimeout = (fn, delay) => {
    assert.ok(delay > 0)
    timers.add(fn)
    return fn
  }
  globalThis.clearTimeout = fn => timers.delete(fn)
  client.post = (path, body, { signal }) => new Promise((resolve, reject) => {
    requests.push({ path, body, signal, resolve, reject })
  })
  const send = () => {
    assert.equal(timers.size, 1, 'only the latest search should be scheduled')
    const [run] = timers
    timers.clear()
    run()
    return requests.at(-1)
  }
  const hit = (sessionId, snippet) => ({ sessionId, title: '过期标题', matches: [{ snippet }] })
  const rows = () => find(results(), RowGroup)?.props.children.flat().filter(node => node?.type === SearchRow) ?? []
  const ids = () => rows().map(node => node.props.row.session.id)
  const summary = () => find(results(), 'Text').props.children.join('')
`

const workspaceSearch = bodySearchSetup + `
  const { bindWorkspaceSettings } = require('./src/ui/navigation')
  const targets = [], drafts = new Map()
  require('expo-router').router.dismissTo = target => navigation.push(target)
  const bind = id => bindWorkspaceSettings(id, assert.fail, { drafts, open: target => targets.push(target) })
  const sessionId = '073b8670-9249-4ea5-8241-93295d30d2e6'
  const first = 'c305de69-edf6-4c53-a9cf-35dc807a9e24'
  const second = 'c4f01411-69f4-4181-8986-f9e015321768'
  const result = messageId => ({
    sessionId, matches: [{ role: 'assistant', messageId, snippet: '同一段正文', lineNumber: 99 }],
  })
  const target = { type: 'session', sessionId, title: '原会话' }
  dashboard.snapshot.sessions = [{ ...session(sessionId), title: target.title }]
  const reply = async (...results) => {
    send().resolve({ results, truncated: false })
    await tick()
  }
`

test('native body search sends only the displayed match address and keeps old hosts and drafts on their original paths', () => {
  phoneScreen(workspaceSearch + `
    const release = bind(host.id)
    openSearch()
    query('正文')
    await reply(result(first), result(second))
    const row = rows()[0]
    assert.equal(row.props.snippet, '同一段正文')
    press(row)
    assert.deepEqual(targets.pop(), { ...target, match: { messageId: first, role: 'assistant' } })
    assert.equal(navigation.pop(), '/')
    drafts.set(host.id + ':' + sessionId, '本机草稿')
    press(row)
    assert.deepEqual(navigation.pop(), { pathname: '/chat/[id]', params: { host: host.id, id: sessionId } })
    assert.deepEqual(targets, [])
    drafts.clear()
    for (const messageId of [null, undefined, ' ', '../invalid']) {
      query('')
      query('同一段')
      await reply(result(messageId), result(second))
      press(rows()[0])
      assert.deepEqual(targets.pop(), target)
    }
    query('原会话')
    press(rows()[0])
    assert.deepEqual(targets.pop(), target)
    release()
    search.dispose()
    home.dispose()
  `)
})

test('a retired body hit cannot reopen after a device, query, authorization or archive change', () => {
  phoneScreen(workspaceSearch + `
    const release = bind(host.id)
    openSearch()
    query('同一段')
    await reply(result(first))
    const oldDevice = rows()[0]
    query('正文')
    const stale = send()
    release()
    client = { ...client, host: { id: 'desk', name: '另一台电脑', auth: 'remote' } }
    dashboard.snapshot = { ...dashboard.snapshot, hostId: client.host.id }
    const stop = bind(client.host.id)
    assert.deepEqual(ids(), [])
    assert.equal(stale.signal.aborted, true)
    await reply(result(second))
    stale.resolve({ results: [result(first)], truncated: false })
    await tick()
    press(oldDevice)
    assert.deepEqual(navigation, [])
    const current = rows()[0]
    press(current)
    assert.deepEqual(targets.splice(0), [{ ...target, match: { messageId: second, role: 'assistant' } }])
    assert.deepEqual(navigation.splice(0), ['/'])
    query('同一段')
    press(current)
    await reply(result(first))
    const revoked = rows()[0]
    dashboard.fresh = false
    dashboard.failure = 'unauthorized'
    assert.deepEqual(ids(), [])
    press(revoked)
    dashboard.fresh = true
    dashboard.failure = null
    results()
    await reply(result(second))
    const archived = rows()[0]
    dashboard.snapshot = { ...dashboard.snapshot, sessions: [{ ...session(sessionId), archived: true }] }
    assert.deepEqual(ids(), [])
    press(archived)
    assert.deepEqual(targets, [])
    assert.deepEqual(navigation, [])
    stop()
    search.dispose()
    home.dispose()
  `)
})

test('active archived summaries stay on the dashboard but out of search and its project filters', () => {
  phoneScreen(bodySearchSetup + `
    const { loadDashboardSnapshot } = require('./src/core/dashboardSync')
    const runningSession = { ...session('a', root + '/旧项目'), modifiedAt: '2026-01-02' }
    const other = session('b')
    dashboard.snapshot.sessions = [runningSession, other]
    openSearch()
    query('交接')
    const pending = send()

    // The archived session started running again while the body search was in flight.
    dashboard.snapshot = await loadDashboardSnapshot({
      host,
      async get(path) {
        if (path.startsWith('/api/sessions?')) return { sessions: [other], total: 1 }
        if (path === '/api/sessions/mobile-status') return { sessions: [{ id: 'a', activityState: 'running' }] }
        assert.equal(path, '/api/sessions/a/summary')
        return { ...runningSession, archived: true }
      },
    }, new AbortController().signal)
    pending.resolve({ results: [hit('a', '交接旧稿'), hit('b', '交接新稿')], truncated: false })
    await tick()
    const body = ids()
    query('任务')
    const titles = ids()
    const projects = chips(query('')).map(item => item.props.label)
    press(find(results(), 'TextButton', '取消'))
    assert.equal(label(render(find(home.render(), RecentRow))), '任务a，进行中，旧项目')
    assert.deepEqual({ body, titles, projects }, {
      body: ['b'], titles: ['b'], projects: ['全部项目', '已归档', '默认项目'],
    })
    search.dispose()
    home.dispose()
  `)
})

test('debounced message search merges only current tasks, with project filters, snippets and a truncation notice', () => {
  phoneScreen(bodySearchSetup + `
    dashboard.snapshot.sessions = [
      session('1'), { ...session('2', root + '/笔记'), title: '验收清单' }, session('3', root + '/验收'),
    ]
    openSearch()
    query('验')
    query(' 验收 ')
    assert.deepEqual(ids(), ['2', '3'])
    assert.equal(requests.length, 0)
    const request = send()
    assert.equal(request.path, '/api/search/sessions')
    assert.deepEqual(request.body, { query: '验收', matchesPerSession: 1 })
    request.resolve({
      results: [hit('2', '讨论结束之后决定周五验收'), hit('other', '其他设备的验收'), hit('1', '明天验收'), hit('1', '明天验收')],
      truncated: true,
    })
    await tick()
    assert.deepEqual(ids(), ['1', '2', '3'])
    assert.match(summary(), /找到 3 个任务.*部分/)
    const first = render(rows()[0])
    assert.equal(find(first.props.subtitle, Highlight).props.text, '明天验收')
    assert.match(label(render(first)), /任务1.*默认项目.*明天验收/)
    const second = render(rows()[1])
    assert.match(find(second.props.subtitle, Highlight).props.text, /….*周五验收/)
    assert.match(second.props.accessibilityLabel, /验收清单.*讨论结束之后决定周五验收/)
    press(first)
    assert.deepEqual(navigation.pop(), { pathname: '/chat/[id]', params: { id: '1', host: '@phone' } })
    press(render(chip(results(), '默认项目')))
    assert.deepEqual(ids(), ['1'])
    assert.equal(timers.size, 0)
    dashboard.snapshot = { ...dashboard.snapshot, sessions: dashboard.snapshot.sessions.slice(1) }
    assert.deepEqual(ids(), [])
    assert.match(find(results(), 'EmptyState').props.detail, /部分/)
    search.dispose()
    home.dispose()
  `)
})

test.each(['offline', 'unauthorized'])('an open search becomes read-only when the selected computer goes %s', failure => {
  phoneScreen(bodySearchSetup + `
    client.host = { id: 'desk', name: '电脑', auth: 'remote' }
    dashboard.snapshot = { hostId: 'desk', sessions: [session('1', '/笔记')], activity: [] }
    const release = require('./src/ui/navigation').bindWorkspaceSettings('desk', assert.fail, {
      drafts: new Map(), open: assert.fail,
    })
    openSearch()
    query('任务')
    const request = send()
    dashboard.fresh = false
    dashboard.failure = ${JSON.stringify(failure)}
    assert.deepEqual(ids(), ['1'])
    assert.ok(request.signal.aborted)
    assert.equal(render(rows()[0]).props.onPress, undefined)
    query('笔记')
    assert.equal(timers.size, 0)
    release()
    dashboard.fresh = true
    dashboard.failure = null
    press(render(rows()[0]))
    assert.deepEqual(navigation, [{ pathname: '/chat/[id]', params: { id: '1', host: 'desk' } }])
    search.dispose()
    home.dispose()
  `)
})

test('changed queries and connections discard late replies, and older computers keep local results', () => {
  phoneScreen(bodySearchSetup + `
    client.host = { id: 'desktop', name: '书房电脑', auth: 'remote' }
    dashboard.snapshot = { hostId: 'desktop', sessions: [session('1', '/笔记'), session('2', '/其他')], activity: [] }
    openSearch()
    query('旧词')
    const stale = send()
    query('笔记')
    assert.ok(stale.signal.aborted)
    const current = send()
    current.resolve({ results: [hit('2', '记得写笔记')], truncated: false })
    await tick()
    assert.deepEqual(ids(), ['1', '2'])
    stale.resolve({ results: [], truncated: true })
    await tick()
    assert.deepEqual(ids(), ['1', '2'])
    assert.doesNotMatch(summary(), /部分/)
    query('')
    query('笔记')
    assert.deepEqual(ids(), ['1'], 'retyping the query must not reuse old snippets')
    const previous = send()
    client = { ...client }
    assert.deepEqual(ids(), ['1'])
    assert.ok(previous.signal.aborted)
    send().reject(new Error('404 Not Found'))
    previous.resolve({ results: [hit('2', '之前的笔记')], truncated: true })
    await tick()
    assert.deepEqual(ids(), ['1'])
    assert.match(summary(), /标题.*项目/)
    query('任务2')
    const cleared = send()
    query('  ')
    assert.ok(cleared.signal.aborted)
    assert.equal(timers.size, 0)
    cleared.reject(new Error('offline'))
    await tick()
    assert.deepEqual(ids(), ['1', '2'])
    assert.doesNotMatch(summary(), /正文/)
    query('任务1')
    const last = send()
    search.dispose()
    assert.ok(last.signal.aborted)
    home.dispose()
  `)
})

test('the only phone folder opens files independently of expanding tasks and creating a task', () => {
  phoneScreen(setup + `
    dashboard.snapshot.sessions = Array.from({ length: 7 }, (_, i) => session(String(i)))
    const header = () => render(find(home.render(), ProjectHeader))
    const toggle = () => find(header(), 'Pressable')
    const files = () => find(header(), 'IconButton', '查看 默认项目 的文件')
    assert.ok(find(home.render(), ProjectSessionRow))
    assert.equal(header().props.children[0].props.icon, 'folder')
    assert.equal(find(header(), 'Icon')?.props.name, 'chevron-down')
    press(files())
    assert.deepEqual(navigation.pop(), { pathname: '/files', params: { id: '0', host: '@phone', tab: 'all' } })
    assert.equal(toggle().props.accessibilityState.expanded, true)
    press(toggle())
    assert.equal(find(home.render(), ProjectSessionRow), undefined)
    assert.equal(find(header(), 'Icon').props.name, 'chevron-right')
    press(files())
    assert.equal(navigation.pop().pathname, '/files')
    press(toggle())
    press(find(home.render(), ProjectSessionRow))
    assert.deepEqual(navigation.pop(), { pathname: '/chat/[id]', params: { id: '5', host: '@phone' } })
    press(find(header(), 'IconButton', '在 默认项目 新任务'))
    assert.deepEqual(navigation.pop(), { pathname: '/new', params: { host: '@phone', dir: root } })
    assert.deepEqual(navigation, [])
    home.dispose()
  `)
})

test('tapping a single-session phone project opens the native tree and its file on that session', () => {
  phoneScreen(setup + `
    mock.module('./src/ui/results/hooks', () => ({ useCheckpointFileSummaries: () => ({}) }))
    const project = session('笔记1', root + '/笔记')
    dashboard.snapshot.sessions = [project]
    const header = render(find(home.render(), ProjectHeader))
    assert.equal(label(header), '笔记，1 个任务，查看文件')
    press(find(header, 'Pressable'))
    const next = navigation.pop()
    assert.deepEqual(next, { pathname: '/files', params: { id: project.id, host: '@phone', tab: 'all' } })
    Object.assign(route, next.params)
    home.dispose()

    const base = '/api/sessions/' + encodeURIComponent(project.id)
    client.get = async path => {
      if (path === base + '/summary') return project
      assert.equal(path, base + '/workspace/tree?path=')
      return { state: 'ok', entries: [{ path: '草稿.md', name: '草稿.md', isDirectory: false }] }
    }
    const Files = require('./src/app/files').default
    const { TreeFileRow } = require('./src/ui/files/FileRows')
    const sheet = screen(() => {
      const node = Files()
      return node.type(node.props)
    })
    sheet.render()
    await tick()
    const tree = sheet.render()
    assert.equal(find(tree, 'Text').props.children, '文件 · 笔记')
    press(find(render(find(tree, TreeFileRow)), 'Pressable'))
    assert.deepEqual(navigation.pop(), { pathname: '/file', params: { id: project.id, host: '@phone', path: '草稿.md' } })
    sheet.dispose()
  `)
})
