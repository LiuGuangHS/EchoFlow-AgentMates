import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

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
