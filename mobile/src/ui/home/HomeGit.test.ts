import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

test('home shows visible checkouts once, opens revision-bound PR checks and drops old host results', () => {
  phoneScreen(`
    const opened = [], copied = []
    mock.module('expo-clipboard', () => ({ async setStringAsync(text) { copied.push(text); return true } }))
    mock.module('react-native', () => ({
      BackHandler: AppState,
      View: 'View', Pressable: 'Pressable', ScrollView: 'ScrollView', RefreshControl: 'RefreshControl',
      Platform: { OS: 'android' }, Linking: { async openURL(url) { opened.push(url) } },
    }))
    mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
    mock.module('./src/ui/kit', () => ({
      Button: 'Button', Group: 'Group', ListRow: 'ListRow', ScreenView: 'ScreenView', EmptyState: 'EmptyState', InlineError: 'InlineError', Loading: 'Loading', useColors: () => ({}),
      Sheet: 'Sheet', FloatingButton: 'FloatingButton', TextButton: 'TextButton', Card: 'Card', Mono: 'Mono', Icon: 'Icon', Spinner: 'Spinner', Callout: 'Callout',
    }))
    stub('./src/ui/Logo', 'Logo')
    stub('./src/ui/newtask/NewTask', 'NewTask')
    stub('./src/ui/home/HomeSearch', 'HomeSearch')
    stub('./src/ui/home/ArchivedSessions', 'ArchivedSessions')
    stub('./src/ui/home/ComputerCard', 'ComputerCard')
    stub('./src/ui/home/Welcome', 'Welcome')
    stub('./src/ui/home/LightRows', 'RecentRow', 'SectionTitle', 'ProjectHeader', 'ProjectSessionRow',
      'FilterPills', 'FloatingComposer', 'MoreSessions', 'OfflineRow')
    mock.module('./src/ui/home/useBackgroundCounts', () => ({ useBackgroundCounts: () => ({}) }))
    mock.module('./src/ui/home/useHostCardInfo', () => ({ useHostCardInfo: () => ({}) }))
    mock.module('./src/state/h5', () => ({ isH5: false, reconnectH5() {} }))
    const requests = []
    const host = id => ({ host: { id }, get: (path, { signal }) =>
      new Promise(resolve => requests.push({ id, path, signal, resolve })) })
    let client = host('A')
    const session = (id, workDir, projectRoot = workDir) =>
      ({ id, workDir, projectRoot, workDirExists: true, modifiedAt: '2026-01-01', title: id })
    const sessions = [
      session('main', 'C:/Projects/Main'), session('alias', 'c:/projects/main/'),
      session('tree', '/trees/one', '/repo'), session('sub', '/repo/lib', '/repo'),
      { ...session('gone', '/removed'), workDirExists: false }, session('hidden', '/collapsed'),
    ]
    let snapshot = { hostId: 'A', activity: [], sessions }
    let fresh = true
    const addressRecovery = new Map([['A', { issuedAt: 1, status: 'checking' }]])
    mock.module('./src/state/AppContext', () => ({ useApp: () => ({ ready: true, addressRecovery }), useConnection: () => ({ host: client.host, client }) }))
    mock.module('./src/state/DashboardContext', () => ({ useDashboard: () => ({ snapshot, fresh, refresh() {} }) }))
    const { Dashboard: Home } = require('./src/ui/home/Dashboard')
    const { GitSheet } = require('./src/ui/chat/ChatDetails')
    const page = screen(Home)
    const head = { state: 'ok', branch: 'topic', headSha: 'b'.repeat(40), revision: 'c'.repeat(64), repository: 'org/repo' }
    const show = () => JSON.stringify(page.render())
    assert.equal(find(page.render(), 'ComputerCard').props.recovery, 'checking')
    assert.equal(requests.length, 2)
    const reply = async () => {
      for (let i = 0; i < requests.length; i++) {
        const request = requests[i]
        if (request.path.endsWith('git-info')) {
          request.resolve({ worktree: request.path.includes('/tree/') ? { enabled: true, path: '/trees/one' } : null })
        } else {
          request.resolve({ ...head, branch: request.path.split('/')[3] + '-branch' })
        }
        await tick()
      }
    }
    await reply()
    const first = show()
    assert.equal(find(page.render(), 'Logo').props.label, '')
    const title = find(page.render(), 'Text')
    assert.equal(title.props.children, 'EchoFlow AgentMates')
    assert.equal(title.props.numberOfLines, 1)
    assert.equal(title.props.adjustsFontSizeToFit, true)
    assert.match(first, /main-branch/)
    assert.match(first, /工作树/)
    assert.match(first, /tree-branch/)
    assert.match(first, /sub-branch/)
    assert.equal(requests.filter(r => r.path.endsWith('/workspace/git')).length, 3)
    assert.ok(requests.every(r => !/alias|hidden|gone|[?]pr=/.test(r.path)))
    const total = requests.length
    snapshot = { ...snapshot, sessions: sessions.map(item => ({ ...item })) }
    page.render()
    assert.equal(requests.length, total)
    const oldClick = find(page.render(), 'Pressable').props.onPress
    oldClick()
    page.render()
    requests.at(-1).resolve(head)
    await tick()
    assert.ok(requests.at(-1).path.endsWith('?pr=' + head.revision))
    const firstChecks = requests.at(-1)
    const openCount = requests.length
    snapshot = { ...snapshot, sessions: [sessions[1], sessions[0], sessions[3], sessions[2], ...sessions.slice(4)] }
    assert.ok(find(page.render(), GitSheet), 'reordering the same visible sessions keeps the sheet open')
    assert.equal(requests.length, openCount)
    assert.equal(firstChecks.signal.aborted, false)
    const sheet = screen(GitSheet)
    const details = () => sheet.render(find(page.render(), GitSheet).props)
    const url = 'https://ci.example.org/home'
    firstChecks.resolve({ ...head, pr: { state: 'ok', number: 7, review: 'pending', merge: 'blocked',
      checks: { passed: 1, failed: 1, pending: 0, unknown: 0 },
      checkDetails: [{ name: 'phone build', status: 'failed', url }] } })
    await tick()
    const log = find(details(), 'Pressable')
    assert.equal(log?.props.accessibilityRole, 'link')
    const open = log.props.onPress()
    requests.at(-1).resolve(head)
    await open
    assert.deepEqual(opened, [url])
    const copy = find(details(), 'Button', '复制修复说明').props.onPress
    const pending = copy()
    requests.at(-1).resolve(head)
    await pending
    assert.equal(copied.length, 1)
    assert.ok(copied[0].includes('phone build'))
    fresh = false
    const offline = JSON.stringify(details())
    assert.match(offline, /phone build/)
    assert.doesNotMatch(offline, /复制修复说明|打开日志|已复制/)
    await copy()
    assert.equal(copied.length, 1)
    fresh = true
    assert.doesNotMatch(JSON.stringify(details()), /phone build/)
    requests.at(-1).resolve(head)
    await tick()
    const late = requests.at(-1)
    assert.ok(late.path.includes('?pr='))
    client = host('B')
    assert.equal(find(page.render(), 'ComputerCard').props.recovery, undefined)
    assert.doesNotMatch(show(), /main-branch|tree-branch/)
    assert.equal(find(page.render(), GitSheet), undefined)
    assert.equal(late.signal.aborted, true)
    const count = requests.length
    snapshot = { ...snapshot, hostId: 'B' }
    page.render()
    assert.equal(requests.length, count + 2)
    late.resolve({ ...head, pr: { state: 'none' } })
    oldClick()
    await tick()
    assert.equal(find(page.render(), GitSheet), undefined)
    assert.doesNotMatch(show(), /main-branch|tree-branch/)
    fresh = false
    page.render()
    assert.ok(requests.slice(count).every(r => r.signal.aborted))
    const beforePhone = requests.length
    fresh = true
    client = host('@phone')
    snapshot = { ...snapshot, hostId: '@phone' }
    assert.equal(find(page.render(), GitSheet), undefined)
    oldClick()
    await tick()
    assert.equal(find(page.render(), GitSheet), undefined)
    assert.equal(requests.length, beforePhone)
    sheet.dispose()
    page.dispose()
  `)
})

test('a refreshed checkout without a branch drops the old PR label, even if the sheet closes mid-refresh', () => {
  phoneScreen(`
    mock.module('expo-clipboard', () => ({}))
    mock.module('./src/state/DashboardContext', () => ({ useDashboard: () => ({ fresh: true }) }))
    const { useHomeGit } = require('./src/ui/home/useHomeGit')
    const requests = []
    const client = { get: (path, {signal}) => new Promise(resolve => requests.push({path, signal, resolve})) }
    const rows = [{ session: { id: 's', workDir: '/repo' } }]
    const page = screen(() => useHomeGit(client, rows))
    const head = { state: 'ok', branch: 'topic', headSha: 'a'.repeat(40), revision: 'b'.repeat(64), repository: 'org/repo' }
    const branch = () => page.render().groups.get('/repo')?.[0]
    page.render()
    requests[0].resolve(head)
    await tick()
    page.render().open(branch())
    page.render()
    requests[1].resolve(head)
    await tick()
    const pr = { state: 'ok', number: 13, review: 'approved', merge: 'ready',
      checks: { passed: 2, failed: 0, pending: 0, unknown: 0 } }
    requests[2].resolve({ ...head, pr })
    await tick()
    page.render().sheet.onClose()
    assert.match(branch().label, /PR #13/)
    page.render().open(branch())
    page.render()
    requests.at(-1).resolve(head)
    await tick()
    const next = { ...head, branch: 'release', revision: 'e'.repeat(64) }
    requests.at(-1).resolve({ ...next, pr })
    await tick()
    page.render().sheet.onClose()
    assert.equal(branch().label, 'release')
    page.render().open(branch())
    page.render()
    requests.at(-1).resolve(next)
    await tick()
    requests.at(-1).resolve({ ...next, pr: { ...pr, number: 14 } })
    await tick()
    page.render().sheet.onClose()
    assert.match(branch().label, /release.*PR #14/)
    page.render().open(branch())
    page.render()
    requests.at(-1).resolve({ ...head, headSha: 'c'.repeat(40), branch: null, revision: 'd'.repeat(64) })
    await tick()
    page.render().sheet.onClose()
    assert.equal(branch().label, 'cccccccc')
    page.render().open(branch())
    page.render()
    requests.at(-1).resolve({ state: 'not_git_repo' })
    await tick()
    page.render().sheet.onClose()
    assert.equal(branch(), undefined)
    page.dispose()
  `)
})
