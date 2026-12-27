import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

const setup = `
  const { ApiClient } = require('./src/core/client')
  const host = { id: route.host ?? '@phone', name: '此手机', auth: 'lan', url: 'http://127.0.0.1:4321' }
  Object.assign(route, { host: host.id, id: 'session' })
  const root = '/api/sessions/session/'
  const workDir = '/private/project/笔记'
  const path = '草稿/第 1 份#.md'
  const checkpoint = {
    workDir,
    target: { targetUserMessageId: 'turn-1', userMessageIndex: 0, userMessageCount: 1 },
    code: { available: true, filesChanged: [path], insertions: 1, deletions: 0 },
  }
  const replies = {
    summary: { workDir },
    'turn-checkpoints': { checkpoints: [] },
    'turn-checkpoints/diff': { state: 'ok', diff: '@@ -0,0 +1 @@\\n+内容' },
    'workspace/status': { state: 'ok', workDir, isGitRepo: false, changedFiles: [] },
    'workspace/tree': { state: 'ok', entries: [{ name: '草稿', path: '草稿', isDirectory: true }] },
    'workspace/file': { state: 'ok', previewType: 'text', content: '内容' },
    messages: { messages: [] },
  }
  const requests = []
  const client = new ApiClient(host, 'fake-token', {
    localInstanceId: host.id === '@phone' ? 'instance' : undefined,
    async fetch(input, init) {
      const url = new URL(input)
      requests.push(url)
      const reply = replies[url.pathname.slice(root.length)]
      return reply ? Response.json(reply) : Response.json({ error: 'Not Found' }, { status: 404 })
    },
  })
  const app = { phoneProject: '/private/project', phoneInstance: 'instance' }
  mock.module('./src/state/AppContext', () => ({
    useConnection: id => {
      assert.equal(id, host.id)
      return { client, host, credential: 'fake-token' }
    },
    useApp: () => app,
  }))
  const hooks = require('react')
  mock.module('react', () => ({ ...hooks, useReducer: (reduce, initial) => {
    const [value, update] = state(initial)
    return [value, action => update(previous => reduce(previous, action))]
  }}))
  mock.module('./src/ui/kit', () => ({
    useColors: () => ({}), Button: 'Button', Icon: 'Icon', InlineError: 'InlineError', Callout: 'Callout',
    Group: 'Group', SearchField: 'SearchField', Footnote: 'Footnote', Mono: 'Mono', Segmented: 'Segmented', Spinner: 'Spinner',
    EmptyState: 'EmptyState', NavBar: 'NavBar', ScreenView: 'ScreenView', IconButton: 'IconButton', FloatingButton: 'FloatingButton',
    DiffView: 'DiffView', Loading: 'Loading', Separator: 'Separator', type: {}, BottomBar: 'BottomBar', DiffStat: 'DiffStat',
  }))
  stub('./src/ui/results/parts', 'ReaderScreen', 'TreeRow', 'SubtitleLine', 'FileChangeRow')
  stub('./src/ui/results/sheets', 'RewindSheet', 'TurnSheet')
  stub('./src/ui/results/CodeView', 'CodeView')
  stub('./src/state/api', 'fetchCredentials')
  stub('expo/fetch', 'fetch')
  stub('expo-file-system', 'Directory', 'File', 'Paths')
  stub('expo-sharing', 'shareAsync')
  stub('expo-crypto', 'randomUUID')
  stub('expo-clipboard', 'setStringAsync')
  mock.module('react-native', () => ({
    Platform: { OS: 'android' }, Image: 'Image', TextInput: 'TextInput', View: 'View',
    Pressable: 'Pressable', ScrollView: 'ScrollView', useWindowDimensions: () => ({ height: 820 }),
    Animated: { Value: class { interpolate() {} }, timing: () => ({ start() {} }), View: 'AnimatedView' },
    BackHandler: { addEventListener: () => ({ remove() {} }) }, Easing: { out() {} },
  }))
  mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 20, bottom: 0 }) }))
  mock.module('expo-router', () => ({
    Stack: { Screen: 'Stack.Screen' }, useLocalSearchParams: () => route, useFocusEffect: fn => effect(fn, [fn]),
    router: { push: input => navigation.push(input), setParams: params => Object.assign(route, params) },
  }))
  stub('expo-linear-gradient', 'LinearGradient')
  stub('./src/ui/KeyboardViewport', 'KeyboardViewport')
  const { ChangedFileRow, FilesSearchBar, FilesTabs, LinkRow, SearchResultRow, TreeFileRow } = require('./src/ui/files/FileRows')
  async function open(name) {
    const Page = require('./src/app/' + name).default
    const page = screen(() => {
      const element = Page()
      return element.type(element.props)
    })
    page.render()
    await tick()
    return page
  }
`

test('the native files sheet identifies the phone project and keeps files reachable without checkpoints', () => {
  phoneScreen(setup + `
    route.tab = 'all'
    const page = await open('files')
    const view = page.render()
    assert.match(JSON.stringify(find(view, 'Text').props.children), /笔记/)
    assert.equal(find(view, TreeFileRow).props.item.entry.name, '草稿')
    find(view, FilesTabs).props.onChange('changed')
    page.render()
    await tick()
    const changed = page.render()
    assert.doesNotMatch(find(changed, 'EmptyState').props.detail, /电脑/)
    find(changed, LinkRow, '查看项目文件').props.onPress()
    assert.deepEqual(navigation.pop(), { pathname: '/workspace', params: { host: '@phone', id: 'session' } })
    const Files = require('./src/app/files').default
    const first = Files().key
    app.phoneInstance = 'restarted'
    assert.notEqual(Files().key, first)
    page.dispose()
  `)
})

test('chat files opens the phone workspace directly and search previews the same session file', () => {
  phoneScreen(setup + `
    route.tab = 'all'
    replies['turn-checkpoints'].checkpoints = [checkpoint]
    replies['workspace/search'] = { state: 'ok', entries: [{ path, name: '第 1 份#.md', isDirectory: false }] }
    const page = await open('files')
    const view = page.render()
    assert.equal(find(view, FilesTabs).props.value, 'all')
    find(view, LinkRow, '查看项目文件').props.onPress()
    assert.deepEqual(navigation.pop(), { pathname: '/workspace', params: { id: 'session', host: '@phone' } })
    assert.ok(!requests.some(url => url.pathname.includes('turn-checkpoints')))
    find(view, FilesSearchBar).props.onChangeText('  第 1 份# ')
    page.render()
    await Bun.sleep(300)
    assert.equal(requests.at(-1).searchParams.get('query'), '第 1 份#')
    find(page.render(), SearchResultRow).props.onPress()
    const next = navigation.pop()
    assert.deepEqual(next, { pathname: '/file', params: { id: 'session', host: '@phone', path } })
    page.dispose()
    Object.assign(route, next.params)
    const file = await open('file')
    assert.equal(find(file.render(), 'CodeView').props.content, '内容')
    file.dispose()
  `)
})

test('chat changes offers project files, history and the latest turn diff on the phone', () => {
  phoneScreen(setup + `
    route.tab = 'changed'
    app.phoneProject = workDir
    const recorded = workDir + '/' + path
    checkpoint.code.filesChanged = [recorded]
    replies['turn-checkpoints'].checkpoints = [checkpoint]
    const page = await open('files')
    const view = page.render()
    assert.match(find(view, 'Text').props.children, /默认项目/)
    find(view, LinkRow, '查看项目文件').props.onPress()
    find(view, LinkRow, '查看各轮改动').props.onPress()
    const changed = find(view, ChangedFileRow)
    assert.equal(changed.props.row.dir, '草稿/')
    changed.props.onPress()
    assert.deepEqual(navigation, [
      { pathname: '/workspace', params: { id: 'session', host: '@phone' } },
      { pathname: '/changes', params: { id: 'session', host: '@phone' } },
      { pathname: '/diff', params: { id: 'session', host: '@phone', path: recorded, source: 'turn', target: 'turn-1' } },
    ])
    page.dispose()
    Object.assign(route, navigation.pop().params)
    const diff = await open('diff')
    assert.doesNotMatch(JSON.stringify(diff.render().props.subtitle), /private/)
    assert.equal(requests.at(-1).searchParams.get('path'), recorded)
    diff.dispose()
    const history = await open('changes')
    assert.equal(find(history.render(), 'FileChangeRow').props.path, path)
    history.dispose()
  `)
})

test('a failed checkpoint request still allows opening the phone project and previewing an image', () => {
  phoneScreen(setup + `
    route.tab = 'changed'
    delete replies['turn-checkpoints']
    const sheet = await open('files')
    assert.ok(find(sheet.render(), 'InlineError').props.text)
    find(sheet.render(), LinkRow, '查看项目文件').props.onPress()
    Object.assign(route, navigation.pop().params)
    sheet.dispose()
    replies['workspace/tree'].entries = [{ path: '图.png', name: '图.png', isDirectory: false }]
    const dataUrl = 'data:image/png;base64,iVBORw0KGgo='
    replies['workspace/file'] = { state: 'ok', previewType: 'image', dataUrl }
    const workspace = await open('workspace')
    find(workspace.render(), 'TreeRow').props.onPress()
    Object.assign(route, navigation.pop().params)
    workspace.dispose()
    const file = await open('file')
    assert.equal(find(file.render(), 'Image').props.source.uri, dataUrl)
    assert.equal(requests.at(-1).searchParams.get('path'), '图.png')
    file.dispose()
  `)
})

test('phone workspace opens a plain project and previews a nested file on the same session', () => {
  phoneScreen(setup + `
    const page = await open('workspace')
    const tabs = () => find(page.render(), 'Segmented').props
    assert.equal(tabs().value, 'files')
    assert.doesNotMatch(tabs().options[0].label, /提交/)
    assert.match(JSON.stringify(find(page.render(), 'NavBar').props.subtitle), /笔记/)
    tabs().onChange('changes')
    const empty = find(page.render(), 'EmptyState').props
    assert.equal(empty.title, '普通文件夹')
    empty.action.props.onPress()
    replies['workspace/tree'].entries = [{ name: '第 1 份#.md', path, isDirectory: false }]
    find(page.render(), 'TreeRow').props.onPress()
    page.render()
    await tick()
    assert.equal(requests.at(-1).searchParams.get('path'), '草稿')
    find(page.render(), 'TreeRow').props.onPress()
    assert.deepEqual(navigation[0], { pathname: '/file', params: { host: '@phone', id: 'session', path } })
    page.dispose()
    Object.assign(route, navigation[0].params)
    const file = await open('file')
    assert.equal(requests.at(-1).pathname, root + 'workspace/file')
    assert.equal(requests.at(-1).searchParams.get('path'), path)
    assert.equal(find(file.render(), 'CodeView').props.content, '内容')
    file.dispose()
  `)
})

test('a failed Git inspection cannot block phone browsing or pass as a clean workspace', () => {
  phoneScreen(setup + `
    replies['workspace/status'] = { state: 'error', workDir, error: 'git unavailable', isGitRepo: false, changedFiles: [] }
    const page = await open('workspace')
    const view = page.render()
    assert.equal(find(view, 'TreeRow').props.name, '草稿')
    find(view, 'Segmented').props.onChange('changes')
    const changes = page.render()
    assert.match(JSON.stringify(changes), /git unavailable/)
    find(changes, LinkRow, '查看各轮改动').props.onPress()
    assert.deepEqual(navigation.pop(), { pathname: '/changes', params: { host: '@phone', id: 'session' } })
    page.dispose()
  `)
})

test('phone preview of unsupported formats retains the share action without referring to a computer', () => {
  phoneScreen(setup + `
    route.path = '报告.pdf'
    replies['workspace/file'] = { state: 'ok', previewType: 'pdf', size: 123 }
    const file = await open('file')
    const view = file.render()
    const { title, detail } = find(view, 'EmptyState').props
    assert.doesNotMatch(title + detail, /电脑/)
    assert.equal(view.props.right.props.label, '存储或分享文件')
    assert.equal(view.props.right.props.disabled, false)
    file.dispose()
  `)
})

test('phone change history keeps per-turn diffs available and links to project files without checkpoints', () => {
  phoneScreen(setup + `
    const empty = await open('changes')
    assert.doesNotMatch(find(empty.render(), 'EmptyState').props.detail, /电脑/)
    find(empty.render(), 'NavBar').props.right.props.onPress()
    assert.deepEqual(navigation.pop(), { pathname: '/workspace', params: { host: '@phone', id: 'session' } })
    empty.dispose()
    replies['turn-checkpoints'].checkpoints = [
      checkpoint,
      { ...checkpoint, target: { userMessageIndex: 1, targetUserMessageId: 'turn-2' },
        code: { ...checkpoint.code, filesChanged: [] } },
    ]
    const changes = await open('changes')
    const picker = find(changes.render(), 'TurnSheet')
    assert.equal(picker.props.selectedId, 'turn-2')
    picker.props.onSelect('turn-1')
    const view = changes.render()
    assert.equal(find(view, 'TurnSheet').props.selectedId, 'turn-1')
    assert.ok(!find(view, 'Button', '回退到这一轮之前…'))
    assert.ok(!find(view, 'RewindSheet'))
    find(view, 'FileChangeRow').props.onPress()
    const next = navigation.pop()
    assert.deepEqual(next, { pathname: '/diff', params: {
      host: '@phone', id: 'session', path, source: 'turn', target: 'turn-1',
    } })
    changes.dispose()
    Object.assign(route, next.params)
    const diff = await open('diff')
    assert.equal(find(diff.render(), 'DiffView').props.lines.at(-1).text, '内容')
    assert.equal(requests.at(-1).pathname, root + 'turn-checkpoints/diff')
    assert.equal(requests.at(-1).searchParams.get('targetUserMessageId'), 'turn-1')
    assert.equal(requests.at(-1).searchParams.get('path'), path)
    diff.dispose()
  `)
})

test('a phone without project diff support can still open per-turn history from a recorded change', () => {
  phoneScreen(setup + `
    replies['workspace/status'].changedFiles = [{ path, status: 'added', additions: 1, deletions: 0 }]
    const workspace = await open('workspace')
    find(workspace.render(), 'Segmented').props.onChange('changes')
    find(workspace.render(), 'FileChangeRow').props.onPress()
    Object.assign(route, navigation.pop().params)
    workspace.dispose()
    const diff = await open('diff')
    find(diff.render(), 'Button', '查看各轮改动').props.onPress()
    assert.deepEqual(navigation.pop(), { pathname: '/changes', params: { host: '@phone', id: 'session' } })
    diff.dispose()
  `)
})

test('phone workspace compares the whole project for each file even when a turn modified it too', () => {
  phoneScreen(setup + `
    const other = 'README.md'
    replies['workspace/status'].changedFiles = [{ path, status: 'modified' }, { path: other, status: 'added' }]
    replies['workspace/diff'] = { state: 'ok', diff: '@@ -1 +1 @@\\n-旧内容\\n+项目改动' }
    replies['turn-checkpoints'].checkpoints = [checkpoint]
    const workspace = await open('workspace')
    find(workspace.render(), 'Segmented').props.onChange('changes')
    find(workspace.render(), 'FileChangeRow').props.onPress()
    Object.assign(route, navigation.pop().params)
    workspace.dispose()
    const diff = await open('diff')
    const view = diff.render()
    assert.equal(find(view, 'DiffView').props.lines.at(-1).text, '项目改动')
    replies['workspace/diff'] = { state: 'ok', diff: '@@ -0,0 +1 @@\\n+说明' }
    const next = view.props.footer.props.children.at(-1)
    next.props.onPress(next.props.target)
    diff.render()
    await tick()
    assert.equal(find(diff.render(), 'DiffView').props.lines.at(-1).text, '说明')
    assert.deepEqual(requests.filter(url => url.pathname.endsWith('/diff')).map(url =>
      [url.pathname, url.searchParams.get('path')]), [
      [root + 'workspace/diff', path],
      [root + 'workspace/diff', other],
    ])
    diff.dispose()
  `)
})

test('paired workspaces keep Git changes, workspace diffs and rewind', () => {
  phoneScreen("route.host = 'paired'\n" + setup + `
    replies['workspace/status'] = { state: 'ok', isGitRepo: true, changedFiles: [{ path, status: 'modified' }] }
    replies['workspace/diff'] = { state: 'ok', diff: '@@ -1 +1 @@\\n-old\\n+new' }
    replies['turn-checkpoints'].checkpoints = [checkpoint]
    const workspace = await open('workspace')
    assert.equal(find(workspace.render(), 'Segmented').props.value, 'changes')
    find(workspace.render(), 'FileChangeRow').props.onPress()
    const next = navigation.pop()
    assert.deepEqual(next.params, { id: 'session', host: 'paired', path, source: 'workspace' })
    workspace.dispose()
    Object.assign(route, next.params)
    const diff = await open('diff')
    assert.equal(find(diff.render(), 'DiffView').props.lines.at(-1).text, 'new')
    diff.dispose()
    const changes = await open('changes')
    assert.ok(find(changes.render(), 'Button', '回退到这一轮之前…'))
    changes.dispose()
  `)
})
