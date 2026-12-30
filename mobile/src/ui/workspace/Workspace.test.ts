import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'
import { expoNavigation } from '../test/routeParams'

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
  let focused = true
  const client = new ApiClient(host, 'fake-token', {
    localInstanceId: host.id === '@phone' ? 'instance' : undefined,
    async fetch(input, init) {
      const url = new URL(input)
      requests.push(url)
      const reply = replies[url.pathname.slice(root.length)]
      if (typeof reply === 'function') return reply(init.signal)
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
    TextButton: 'TextButton', Toast: 'Toast',
    DiffView: 'DiffView', Loading: 'Loading', Separator: 'Separator', type: {}, BottomBar: 'BottomBar', DiffStat: 'DiffStat',
  }))
  stub('./src/ui/results/parts', 'ReaderScreen', 'TreeRow', 'SubtitleLine', 'FileChangeRow')
  stub('./src/ui/results/sheets', 'RewindSheet', 'TurnSheet')
  stub('./src/ui/results/CodeView', 'CodeView')
  mock.module('./src/state/api', () => ({ fetchCredentials: 'omit' }))
  stub('expo/fetch', 'fetch')
  stub('expo-file-system', 'Directory', 'File', 'Paths')
  stub('expo-sharing', 'shareAsync')
  stub('expo-crypto', 'randomUUID')
  stub('expo-clipboard', 'setStringAsync')
  mock.module('react-native', () => ({
    AppState, Platform: { OS: 'android' }, Image: 'Image', TextInput: 'TextInput', View: 'View',
    Pressable: 'Pressable', ScrollView: 'ScrollView', useWindowDimensions: () => ({ height: 820 }),
    Animated: { Value: class { interpolate() {} }, timing: () => ({ start() {} }), View: 'AnimatedView' },
    BackHandler: { addEventListener: () => ({ remove() {} }) }, Easing: { out() {} },
  }))
  mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 20, bottom: 0 }) }))
  mock.module('expo-router', () => ({
    Stack: { Screen: 'Stack.Screen' }, useLocalSearchParams: () => route, useRoute: () => ({ params: route }),
    useFocusEffect: fn => effect(() => focused ? fn() : undefined, [fn, focused]),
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

const fileRouting = expoNavigation + `
  function follow(target) {
    Object.assign(route, routeParams(target))
  }
`

const resultReads = setup + `
  const {
    checkpointLists, checkpointDiffs, workspaceStatuses, sessionKey, forgetSessionResults,
  } = require('./src/ui/results/resultsCache')
  const { checkpointDiffKey } = require('./src/ui/results/hooks')
  const scope = sessionKey(host.id, route.id)
  const diffKey = item => checkpointDiffKey(host.id, route.id, item, path)
  const fresh = { ...checkpoint, startedAt: 2 }
  const old = { ...checkpoint, startedAt: 1 }
  const currentDiff = { state: 'ok', path, diff: '@@ -0,0 +1 @@\\n+current' }
  const staleDiff = { state: 'ok', path, diff: '@@ -0,0 +1 @@\\n+stale' }
  Object.assign(route, { tab: 'changed', path, target: checkpoint.target.targetUserMessageId })
  replies['turn-checkpoints'] = { checkpoints: [fresh] }
  replies['turn-checkpoints/diff'] = currentDiff
  replies['workspace/status'] = { state: 'ok', changedFiles: [{ path }, { path: 'current' }] }
  replies['workspace/diff'] = currentDiff

  // The native adapter can complete successfully even after its caller cancels.
  function hold(endpoint, value) {
    const next = replies[endpoint]
    const pending = Promise.withResolvers()
    const read = { finish: () => pending.resolve(Response.json(value)) }
    replies[endpoint] = signal => {
      read.signal = signal
      replies[endpoint] = next
      return pending.promise
    }
    return read
  }
`

test.each(['files', 'turn', 'workspace'])('a late %s read cannot overwrite a fresh result after refocus', source => {
  phoneScreen(resultReads + `
    route.source = '${source}'
    const workspace = route.source === 'workspace'
    const first = workspace
      ? hold('workspace/status', { state: 'ok', changedFiles: [{ path: 'stale' }] })
      : hold('turn-checkpoints', { checkpoints: [old] })
    const page = await open(route.source === 'files' ? 'files' : 'diff')
    focused = false
    page.render()
    assert.equal(first.signal.aborted, true)
    focused = true
    page.render()
    await tick()
    const cache = workspace ? workspaceStatuses : checkpointLists
    const updated = cache.get(scope)
    assert.deepEqual(updated, workspace ? replies['workspace/status'] : [fresh])
    first.finish()
    await tick()
    assert.equal(cache.get(scope), updated)
    page.dispose()
  `)
})

test('a cancelled turn diff cannot replace a newer read of the same file and checkpoint', () => {
  phoneScreen(resultReads + `
    const first = hold('turn-checkpoints/diff', staleDiff)
    const page = await open('diff')
    focused = false
    page.render()
    focused = true
    page.render()
    await tick()
    assert.equal(first.signal.aborted, true)
    assert.deepEqual(checkpointDiffs.get(diffKey(fresh)), currentDiff)
    first.finish()
    await tick()
    assert.deepEqual(checkpointDiffs.get(diffKey(fresh)), currentDiff)
    assert.equal(find(page.render(), 'DiffView').props.lines.at(-1).text, 'current')
    page.dispose()
  `)
})

test('overlapping routes on the same device keep the most recent checkpoint list and file read', () => {
  phoneScreen(resultReads + `
    checkpointLists.set(scope, [checkpoint])
    const list = hold('turn-checkpoints', { checkpoints: [old] })
    const diff = hold('turn-checkpoints/diff', staleDiff)
    const first = await open('diff')
    const next = await open('diff')
    assert.deepEqual(checkpointLists.get(scope), [fresh])
    assert.deepEqual(checkpointDiffs.get(diffKey(fresh)), currentDiff)
    list.finish()
    diff.finish()
    await tick()
    assert.deepEqual(checkpointLists.get(scope), [fresh])
    assert.deepEqual(checkpointDiffs.get(diffKey(fresh)), currentDiff)
    assert.equal(find(next.render(), 'DiffView').props.lines.at(-1).text, 'current')
    first.dispose()
    next.dispose()
  `)
})

test.each(['files', 'turn', 'workspace', 'diff'])('forgetting results fences a live %s read even with an empty cache', source => {
  phoneScreen(resultReads + `
    route.source = '${source}'
    const first = route.source === 'workspace'
      ? hold('workspace/status', { state: 'ok', changedFiles: [{ path: 'stale' }] })
      : route.source === 'diff' ? hold('turn-checkpoints/diff', staleDiff)
      : hold('turn-checkpoints', { checkpoints: [old] })
    const page = await open(route.source === 'files' ? 'files' : 'diff')
    forgetSessionResults(host.id, route.id)
    if (route.source === 'diff') checkpointLists.set(scope, [fresh])
    first.finish()
    await tick()
    assert.equal(checkpointLists.has(scope), route.source === 'diff')
    assert.equal(workspaceStatuses.has(scope), false)
    assert.equal(checkpointDiffs.has(diffKey(fresh)), false)
    page.dispose()
  `)
})

test.each(['reset', 'detail refresh'])('a late workspace status cannot refill results after %s', reason => {
  phoneScreen(resultReads + `
    route.source = 'workspace'
    const read = hold('workspace/status', { state: 'ok', changedFiles: [{ path: 'stale' }] })
    const page = await open('workspace')
    find(page.render(), 'Segmented').props.onChange('changes')
    const detail = '${reason}' === 'detail refresh' ? await open('diff') : undefined
    if (!detail) forgetSessionResults(host.id, route.id)
    assert.equal(read.signal.aborted, false)
    const expected = detail ? replies['workspace/status'] : undefined
    assert.deepEqual(workspaceStatuses.get(scope), expected)
    read.finish()
    await tick()
    assert.deepEqual(workspaceStatuses.get(scope), expected)
    assert.notEqual(find(page.render(), 'FileChangeRow')?.props.path, 'stale')
    if (detail) {
      assert.equal(find(detail.render(), 'DiffView').props.lines.at(-1).text, 'current')
      detail.dispose()
    }
    find(page.render(), 'NavBar').props.right.props.onPress()
    page.render()
    await tick()
    assert.deepEqual(workspaceStatuses.get(scope), replies['workspace/status'])
    assert.equal(find(page.render(), 'FileChangeRow').props.path, path)
    page.dispose()
  `)
})

test.each(['active', 'queued'])('opening a turn diff retires its %s prefetch before the detail response', stage => {
  phoneScreen(resultReads + `
    const queued = '${stage}' === 'queued'
    if (queued) checkpoint.code.filesChanged = ['one', 'two', 'three', path]
    const batch = Promise.withResolvers()
    replies['turn-checkpoints/diff'] = async () => {
      const file = requests.at(-1).searchParams.get('path')
      await batch.promise
      return Response.json({ ...staleDiff, path: file })
    }
    const files = await open('files')
    files.render()
    const fileRequests = () => requests.filter(url => url.pathname === root + 'turn-checkpoints/diff')
    assert.equal(fileRequests().length, queued ? 3 : 1)
    replies['turn-checkpoints/diff'] = currentDiff
    const read = hold('turn-checkpoints/diff', currentDiff)
    const detail = await open('diff')
    batch.resolve()
    await tick()
    assert.equal(fileRequests().length, queued ? 4 : 2)
    assert.equal(checkpointDiffs.has(diffKey(fresh)), false)
    if (queued) assert.equal(checkpointDiffs.size, 3)
    read.finish()
    await tick()
    assert.deepEqual(checkpointDiffs.get(diffKey(fresh)), currentDiff)
    assert.equal(find(detail.render(), 'DiffView').props.lines.at(-1).text, 'current')
    files.dispose()
    detail.dispose()
  `)
})

test.each(['cold', 'cached'])('a %s detail read cannot retire a newer same-file prefetch', initial => {
  phoneScreen(resultReads + `
    if ('${initial}' === 'cached') checkpointLists.set(scope, [old])
    const read = hold('turn-checkpoints/diff', staleDiff)
    const detail = await open('diff')
    const prefetch = hold('turn-checkpoints/diff', currentDiff)
    const files = await open('files')
    files.render()
    assert.equal(prefetch.signal.aborted, false)
    read.finish()
    await tick()
    assert.equal(checkpointDiffs.has(diffKey(fresh)), false)
    prefetch.finish()
    await tick()
    assert.deepEqual(checkpointDiffs.get(diffKey(fresh)), currentDiff)
    detail.dispose()
    files.dispose()
  `)
})

test('a warm detail refresh shows its own new value after publishing it to the shared cache', () => {
  phoneScreen(resultReads + `
    checkpointLists.set(scope, [old])
    checkpointDiffs.set(diffKey(old), staleDiff)
    const read = hold('turn-checkpoints/diff', currentDiff)
    const page = await open('diff')
    assert.equal(find(page.render(), 'DiffView').props.lines.at(-1).text, 'stale')
    read.finish()
    await tick()
    assert.deepEqual(checkpointDiffs.get(diffKey(fresh)), currentDiff)
    assert.equal(find(page.render(), 'DiffView').props.lines.at(-1).text, 'current')
    page.dispose()
  `)
})

test.each(['same', 'changed'])('a turn diff may populate only the requested checkpoint version (%s signature)', version => {
  phoneScreen(resultReads + `
    checkpointLists.set(scope, [old])
    const read = hold('turn-checkpoints/diff', currentDiff)
    const page = await open('diff')
    const same = '${version}' === 'same'
    const current = same ? fresh : { ...fresh, code: { ...fresh.code, insertions: 5 } }
    checkpointLists.set(scope, [current])
    read.finish()
    await tick()
    assert.deepEqual(checkpointDiffs.get(diffKey(current)), same ? currentDiff : undefined)
    page.dispose()
  `)
})

test('a newer cache replacement wins while an older diff for the same version is in flight', () => {
  phoneScreen(resultReads + `
    checkpointLists.set(scope, [old])
    const read = hold('turn-checkpoints/diff', staleDiff)
    const page = await open('diff')
    checkpointDiffs.set(diffKey(fresh), currentDiff)
    read.finish()
    await tick()
    assert.equal(checkpointDiffs.get(diffKey(fresh)), currentDiff)
    assert.equal(find(page.render(), 'DiffView').props.lines.at(-1).text, 'current')
    page.dispose()
  `)
})

test.each(['own', 'other'])('an uncached file read only adopts a version from its own list (%s)', owner => {
  phoneScreen(resultReads + `
    const list = hold('turn-checkpoints', { checkpoints: [fresh] })
    const diff = hold('turn-checkpoints/diff', currentDiff)
    const page = await open('diff')
    const own = '${owner}' === 'own'
    if (!own) checkpointLists.set(scope, [fresh])
    list.finish()
    await tick()
    diff.finish()
    await tick()
    assert.deepEqual(checkpointDiffs.get(diffKey(fresh)), own ? currentDiff : undefined)
    page.dispose()
  `)
})

test('native file preview distinguishes literal percent escapes from spaces and path separators', () => {
  phoneScreen(setup + fileRouting + `
    route.tab = 'all'
    const paths = ['报告%20A.md', '报告 A.md', '目录/%2E%2E/甲%2F乙 #&+.md', '普通100%.md']
    replies['workspace/tree'].entries = [{ path: paths[0], name: paths[0], isDirectory: false }]
    const files = await open('files')
    const row = find(files.render(), TreeFileRow).props
    row.onOpenFile(row.item.entry.path)
    files.dispose()
    for (const path of paths) {
      follow(path === paths[0] ? navigation.pop() : { pathname: '/file', params: { id: route.id, host: route.host, path } })
      const file = await open('file')
      assert.equal(requests.at(-1).pathname, root + 'workspace/file')
      assert.equal(requests.at(-1).searchParams.get('path'), path)
      file.dispose()
    }
  `)
})

test.each(['报告%20A.md', '报告 A.md'])('a workspace diff preserves literal escapes on push and next file from %s', first => {
  phoneScreen(setup + fileRouting + `
    const paths = [${JSON.stringify(first)}, '目录/甲%2F乙.md']
    replies['workspace/status'].changedFiles = paths.map(path => ({ path, status: 'modified' }))
    replies['workspace/diff'] = { state: 'ok', diff: '@@ -1 +1 @@\\n-old\\n+new' }
    const workspace = await open('workspace')
    find(workspace.render(), 'Segmented').props.onChange('changes')
    find(workspace.render(), 'FileChangeRow').props.onPress()
    follow(navigation.pop())
    workspace.dispose()
    const diff = await open('diff')
    assert.equal(requests.at(-1).searchParams.get('path'), paths[0])
    const next = diff.render().props.footer.props.children.at(-1)
    next.props.onPress(next.props.target)
    diff.render()
    await tick()
    assert.equal(requests.at(-1).searchParams.get('path'), paths[1])
    diff.dispose()
  `)
})

const fileRoutes = setup + expoNavigation + `
  function readRoute(name) {
    const target = navigation.shift()
    assert.equal(target.pathname, '/' + name)
    return routeParams(target)
  }
  const literal = '草稿/%2e%2e/第 1 份#%2F%20%25.md'
`

test('the files sheet and workspace tree preserve literal percent sequences through Expo and preview', () => {
  phoneScreen(fileRoutes + `
    route.tab = 'all'
    replies['workspace/tree'].entries = [{ path: literal, name: literal.split('/').pop(), isDirectory: false }]
    replies['workspace/file'].truncated = true
    const files = await open('files')
    const row = find(files.render(), TreeFileRow).props
    row.onOpenFile(row.item.entry.path)
    files.dispose()
    const workspace = await open('workspace')
    find(workspace.render(), 'TreeRow').props.onPress()
    workspace.dispose()
    const expected = { host: '@phone', id: 'session', path: literal }
    const targets = [readRoute('file'), readRoute('file')]
    assert.deepEqual(targets, [expected, expected])
    Object.assign(route, targets[0])
    const file = await open('file')
    assert.equal(requests.at(-1).searchParams.get('path'), literal)
    const view = file.render()
    assert.equal(find(view, 'CodeView').props.content, '内容')
    assert.match(find(view, 'Callout').props.children, /只显示/)
    assert.equal(find(view.props.right, 'TextButton', '另存为').props.disabled, false)
    assert.equal(find(view.props.right, 'IconButton', '存储或分享文件').props.disabled, false)
    file.dispose()
  `)
})

test('paired turn and workspace diff routes preserve the recorded file and comparison source', () => {
  phoneScreen("route.host = 'paired'\n" + fileRoutes + `
    const recorded = workDir + '/' + literal
    checkpoint.code.filesChanged = [recorded]
    replies['turn-checkpoints'].checkpoints = [checkpoint]
    replies['workspace/status'] = { state: 'ok', isGitRepo: true, changedFiles: [{ path: literal, status: 'modified' }] }
    const files = await open('files')
    find(files.render(), ChangedFileRow).props.onPress()
    files.dispose()
    const workspace = await open('workspace')
    find(workspace.render(), 'FileChangeRow').props.onPress()
    workspace.dispose()
    assert.deepEqual([readRoute('diff'), readRoute('diff')], [
      { host: 'paired', id: 'session', source: 'turn', target: 'turn-1', path: recorded },
      { host: 'paired', id: 'session', source: 'workspace', path: literal },
    ])
  `)
})

test('history opens the exact checkpoint path through the Expo diff route', () => {
  phoneScreen(fileRoutes + `
    const recorded = workDir + '/' + literal
    checkpoint.code.filesChanged = [recorded]
    replies['turn-checkpoints'].checkpoints = [checkpoint]
    const history = await open('changes')
    find(history.render(), 'FileChangeRow').props.onPress()
    history.dispose()
    Object.assign(route, readRoute('diff'))
    const diff = await open('diff')
    assert.equal(requests.at(-1).pathname, root + 'turn-checkpoints/diff')
    assert.equal(requests.at(-1).searchParams.get('targetUserMessageId'), 'turn-1')
    assert.equal(requests.at(-1).searchParams.get('path'), recorded)
    diff.dispose()
  `)
})

test('previous and next keep literal percent sequences when Expo reads setParams', () => {
  phoneScreen("route.host = 'paired'\n" + fileRoutes + `
    const first = 'notes%2Fintro.md'
    replies['workspace/status'].changedFiles = [{ path: first, status: 'modified' }, { path: literal, status: 'added' }]
    replies['workspace/diff'] = { state: 'ok', diff: '@@ -0,0 +1 @@\\n+added' }
    Object.assign(route, routeParams({ pathname: '/diff', params: {
      host: host.id, id: route.id, path: first, source: 'workspace',
    } }))
    const diff = await open('diff')
    assert.equal(requests.at(-1).searchParams.get('path'), first)
    for (const [index, expected] of [[-1, literal], [0, first]]) {
      const button = diff.render().props.footer.props.children.at(index)
      button.props.onPress(button.props.target)
      assert.equal(route.path, expected)
      diff.render()
      await tick()
      assert.equal(requests.at(-1).pathname, root + 'workspace/diff')
      assert.equal(requests.at(-1).searchParams.get('path'), expected)
    }
    diff.dispose()
  `)
})

test('chat and member image actions open the literal file in their own sessions', () => {
  phoneScreen(fileRoutes + `
    const { useSessionImages, useRunImages } = require('./src/ui/chat/useSessionImages')
    const leader = screen(() => useSessionImages(client, 'leader', workDir))
    const member = screen(() => useRunImages(client, 'leader', { sessionId: 'session', cwd: workDir }))
    member.render()
    await tick()
    for (const path of ['图 #1%2F.png', '100%.png']) {
      leader.render().openFile(path)
      member.render().openFile(path)
      assert.deepEqual([readRoute('file'), readRoute('file')], [
        { host: '@phone', id: 'leader', path },
        { host: '@phone', id: 'session', path },
      ])
    }
    leader.dispose()
    member.dispose()
  `)
})

test('the file sheet opens a literal escaped filename rather than the matching subdirectory', () => {
  phoneScreen(setup + expoNavigation + `
    route.tab = 'all'
    for (const name of ['a%2Fb.md', '中文 %20%23%25+#.md', 'a%252Fb.md', '100%.md']) {
      replies['workspace/tree'].entries = [{ path: name, name, isDirectory: false }]
      const sheet = await open('files')
      const row = find(sheet.render(), TreeFileRow)
      const item = screen(TreeFileRow)
      find(item.render(row.props), 'Pressable').props.onPress()
      item.dispose()
      sheet.dispose()
      Object.assign(route, routeParams(navigation.pop()))
      const file = await open('file')
      assert.equal(requests.at(-1).pathname, root + 'workspace/file')
      assert.equal(requests.at(-1).searchParams.get('path'), name)
      file.dispose()
    }
  `)
})

test('changing workspace directories preserves literal escapes through preview and H5 download', () => {
  phoneScreen("route.host = 'paired'\n" + setup + expoNavigation + `
    require('react-native').Platform.OS = 'web'
    const dir = '中文%2F目录'
    const name = '笔记 #1+%20%23%25.md'
    const selected = dir + '/' + name
    replies['workspace/tree'].entries = [{ path: dir, name: dir, isDirectory: true }]
    const workspace = await open('workspace')
    find(workspace.render(), 'Segmented').props.onChange('files')
    replies['workspace/tree'].entries = [{ path: selected, name, isDirectory: false }]
    find(workspace.render(), 'TreeRow').props.onPress()
    workspace.render()
    await tick()
    assert.equal(requests.at(-1).searchParams.get('path'), dir)
    find(workspace.render(), 'TreeRow').props.onPress()
    Object.assign(route, routeParams(navigation.pop()))
    workspace.dispose()
    const downloads = [], saved = []
    mock.module('./src/ui/files/browserDownload', () => ({ saveInBrowser: (_, name) => saved.push(name) }))
    const file = await open('file')
    const original = globalThis.fetch
    globalThis.fetch = async url => {
      downloads.push(new URL(url))
      return new Response('fixture')
    }
    try {
      file.render().props.right.props.onPress()
      await tick()
      assert.deepEqual([requests.at(-1), ...downloads].map(url => [url.pathname, url.searchParams.get('path')]), [
        [root + 'workspace/file', selected],
        [root + 'workspace/download', selected],
      ])
      assert.deepEqual(saved, [name])
    } finally {
      globalThis.fetch = original
      file.dispose()
    }
  `)
})

test.each(['files', 'changes', 'workspace'])('the %s diff opens the exact recorded path through Expo navigation', entry => {
  phoneScreen(setup + expoNavigation + `
    const entry = ${JSON.stringify(entry)}
    const selected = (entry === 'workspace' ? '' : workDir + '/') + '中文/a%2Fb.md'
    route.tab = 'changed'
    checkpoint.code.filesChanged = [selected]
    replies['turn-checkpoints'].checkpoints = [checkpoint]
    replies['workspace/status'].changedFiles = [{ path: selected, status: 'modified' }]
    replies['workspace/diff'] = replies['turn-checkpoints/diff']
    const page = await open(entry)
    if (entry === 'workspace') find(page.render(), 'Segmented').props.onChange('changes')
    find(page.render(), entry === 'files' ? ChangedFileRow : 'FileChangeRow').props.onPress()
    page.dispose()
    Object.assign(route, routeParams(navigation.pop()))
    requests.length = 0
    const diff = await open('diff')
    const api = entry === 'workspace' ? 'workspace/diff' : 'turn-checkpoints/diff'
    const request = requests.find(url => url.pathname === root + api)
    assert.equal(request.searchParams.get('path'), selected)
    if (entry !== 'workspace') assert.equal(request.searchParams.get('targetUserMessageId'), 'turn-1')
    diff.dispose()
  `)
})

test('diff setParams steps both ways between literal escapes and real subdirectories', () => {
  phoneScreen(setup + expoNavigation + `
    const paths = ['中文/a/b.md', '中文/a%2Fb.md', '中文/100%25%20%23.md']
    replies['workspace/status'].changedFiles = paths.map(path => ({ path, status: 'modified' }))
    replies['workspace/diff'] = replies['turn-checkpoints/diff']
    Object.assign(route, routeParams({ pathname: '/diff', params: {
      host: host.id, id: route.id, path: paths[0], source: 'workspace',
    } }))
    const diff = await open('diff')
    for (const index of [-1, -1, 0, 0]) {
      const button = diff.render().props.footer.props.children.at(index)
      button.props.onPress(button.props.target)
      diff.render()
      await tick()
    }
    assert.deepEqual(requests.filter(url => url.pathname === root + 'workspace/diff')
      .map(url => url.searchParams.get('path')), [...paths, paths[1], paths[0]])
    diff.dispose()
  `)
})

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

test.each(['第 1 份#.md', '第 1 份#%2F.md'])('chat search previews the same phone session file: %s', name => {
  phoneScreen(setup + fileRouting + `
    route.tab = 'all'
    replies['turn-checkpoints'].checkpoints = [checkpoint]
    const name = ${JSON.stringify(name)}
    const match = '草稿/' + name
    replies['workspace/search'] = { state: 'ok', entries: [{ path: match, name, isDirectory: false }] }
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
    assert.deepEqual(next, { pathname: '/file', params: { id: 'session', host: '@phone', path: match } })
    page.dispose()
    follow(next)
    const file = await open('file')
    assert.equal(requests.at(-1).searchParams.get('path'), match)
    assert.equal(find(file.render(), 'CodeView').props.content, '内容')
    file.dispose()
  `)
})

test('chat changes offers project files, history and the latest turn diff on the phone', () => {
  phoneScreen(setup + fileRouting + `
    route.tab = 'changed'
    app.phoneProject = workDir
    const relative = path + '%20副本'
    const recorded = workDir + '/' + relative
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
    follow(navigation.pop())
    const diff = await open('diff')
    assert.doesNotMatch(JSON.stringify(diff.render().props.subtitle), /private/)
    assert.equal(requests.at(-1).searchParams.get('path'), recorded)
    diff.dispose()
    const history = await open('changes')
    assert.equal(find(history.render(), 'FileChangeRow').props.path, relative)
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
    assert.match(detail, /另存为/)
    assert.equal(find(view.props.right, 'IconButton', '存储或分享文件').props.disabled, false)
    assert.equal(find(view.props.right, 'TextButton', '另存为').props.disabled, false)
    file.dispose()
  `)
})

const saveSetup = setup + fileRouting + `
  follow({ pathname: '/file', params: { host: route.host, id: route.id, path: route.path ?? '文档/报告 #1.pdf' } })
  replies['workspace/file'] = { state: 'binary' }
  const original = new Uint8Array([0, 255, 254, 195, 40, 13, 10])
  const downloads = [], created = [], written = [], deleted = []
  const target = {
    uri: 'content://docs/new',
    size: 0,
    async write(bytes) { written.push(bytes) },
    delete() { deleted.push(this.uri) },
  }
  const folder = {
    list: () => [
      { name: '报告 #1.PDF', uri: 'content://docs/old' },
      { name: '报告 #1 (1).pdf', uri: 'content://docs/another' },
    ],
    createFile(name, mime) {
      created.push([name, mime])
      return Object.assign(target, { name })
    },
  }
  const Directory = { pickDirectoryAsync: async () => folder }
  mock.module('expo-file-system', () => ({ Directory, File: 'File', Paths: {} }))
  let response = () => new Response(original, { headers: { 'content-type': 'application/pdf' } })
  mock.module('expo/fetch', () => ({ fetch: async (url, init) => {
    downloads.push({ url: new URL(url), init })
    return response()
  } }))
  const file = await open('file')
  const saveButton = () => find(file.render().props.right, 'TextButton', '另存为').props
`

test('Android downloads the selected literal percent escapes from the phone workspace', () => {
  phoneScreen("route.path = '文件/报告%20A.pdf'\n" + saveSetup + `
    saveButton().onPress()
    await tick()
    assert.equal(downloads[0].url.searchParams.get('path'), '文件/报告%20A.pdf')
    assert.deepEqual(created, [['报告%20A.pdf', 'application/pdf']])
    assert.deepEqual(written, [original])
    file.dispose()
  `)
})

test.each(['@phone', 'paired'])('Android saves the full file from %s without a share target and waits for the new copy', host => {
  phoneScreen("route.host = '" + host + "'\n" + saveSetup + `
    let finish, pickCount = 0
    Directory.pickDirectoryAsync = async () => { pickCount++; return folder }
    target.write = bytes => new Promise(resolve => { written.push(bytes); finish = resolve })
    const button = saveButton()
    button.onPress()
    button.onPress()
    await tick()
    assert.equal(pickCount, 1)
    assert.equal(downloads.length, 1)
    const { url, init } = downloads[0]
    assert.equal(url.origin, host.url)
    assert.equal(url.pathname, root + 'workspace/download')
    assert.equal(url.searchParams.get('path'), route.path)
    assert.equal(init.headers.Authorization, 'Bearer fake-token')
    assert.equal(init.credentials, 'omit')
    assert.deepEqual(created, [['报告 #1 (2).pdf', 'application/pdf']])
    assert.deepEqual(written, [original])
    assert.ok(!find(file.render(), 'Toast')?.props.text)
    finish()
    await tick()
    const feedback = find(file.render(), 'Toast').props.text
    assert.match(feedback, /已保存/)
    assert.ok(feedback.includes('报告 #1 (2).pdf'))
    assert.deepEqual(deleted, [])
    file.dispose()
  `)
})

test('Android fits numbered Markdown exports after the reserved-name prefix, including the tenth copy', () => {
  phoneScreen(saveSetup + `
    const { phoneMarkdownFilename } = require('../src/shared/phoneWorkspace')
    const { saveFocusedWorkspaceFile } = require('./src/core/workspaceSave')
    const markdown = '# CON.' + 'a'.repeat(240) + '\\n'
    const name = phoneMarkdownFilename(markdown)
    const bytes = new TextEncoder().encode(markdown)
    const entries = []
    folder.list = () => entries
    const request = { signal: new AbortController().signal, isCurrent: () => true }
    for (let index = 0; index <= 10; index++) {
      const suffix = index ? ' (' + index + ')' : ''
      const expected = 'session-CON.' + 'a'.repeat(240 - suffix.length) + suffix + '.md'
      const result = await saveFocusedWorkspaceFile(request, async () => ({ name, bytes, mimeType: 'text/markdown' }))
      assert.deepEqual(created[index], [expected, 'text/markdown'])
      assert.equal(written[index], bytes)
      assert.ok(result.includes(expected))
      entries.push({ name: expected.toUpperCase(), uri: 'content://docs/' + index })
    }
    assert.deepEqual(deleted, [])
    file.dispose()
  `)
})

test('Android checks collisions after shortening a Unicode download and preserves its original request path', () => {
  phoneScreen("route.path = '文件/' + '📝'.repeat(100) + '.pdf'\n" + saveSetup + `
    folder.list = () => [{ name: '📝'.repeat(62) + '.PDF', uri: 'content://docs/old' }]
    saveButton().onPress()
    await tick()
    assert.equal(downloads[0].url.searchParams.get('path'), route.path)
    assert.deepEqual(created, [['📝'.repeat(61) + ' (1).pdf', 'application/pdf']])
    assert.deepEqual(written, [original])
    file.dispose()
  `)
})

test('a new copy uses the original filename and keeps opaque provider IDs out of feedback', () => {
  phoneScreen(saveSetup + `
    folder.list = () => []
    folder.createFile = (name, mime) => {
      created.push([name, mime])
      return Object.assign(target, { name: 'document:123' })
    }
    saveButton().onPress()
    await tick()
    assert.deepEqual(created, [['报告 #1.pdf', 'application/pdf']])
    assert.deepEqual(written, [original])
    assert.equal(find(file.render(), 'Toast').props.text, '已保存到所选文件夹')
    file.dispose()
  `)
})

test('cancel, picker failure and leaving while picking never download or create a file', () => {
  phoneScreen(saveSetup + `
    for (const cancelled of [
      { code: 'ERR_PICKER_CANCELLED' },
      new Error("Call to function 'FileSystem.pickDirectoryAsync' has been rejected.\\n→ Caused by: The file picker was cancelled by the user"),
    ]) {
      Directory.pickDirectoryAsync = async () => { throw cancelled }
      saveButton().onPress()
      await tick()
      assert.ok(!find(file.render(), 'InlineError'))
      assert.ok(!find(file.render(), 'Toast')?.props.text)
    }
    Directory.pickDirectoryAsync = async () => { throw new Error('no activity') }
    saveButton().onPress()
    await tick()
    assert.match(find(file.render(), 'InlineError').props.text, /文件夹/)
    Directory.pickDirectoryAsync = async () => folder
    saveButton().onPress()
    file.dispose()
    await tick()
    assert.equal(downloads.length, 0)
    assert.equal(created.length, 0)
  `)
})

test('a failed or abandoned original download leaves the selected folder untouched', () => {
  phoneScreen(saveSetup + `
    response = () => new Response(null, { status: 403 })
    saveButton().onPress()
    await tick()
    assert.match(find(file.render(), 'InlineError').props.text, /403/)
    let finish
    response = () => new Promise(resolve => { finish = resolve })
    saveButton().onPress()
    await tick()
    file.dispose()
    assert.equal(downloads.at(-1).init.signal.aborted, true)
    finish(new Response(original))
    await tick()
    assert.deepEqual(created, [])
    assert.deepEqual(written, [])
  `)
})

test('saving refuses existing URIs and nonempty documents even if the folder listing is stale', () => {
  phoneScreen(saveSetup + `
    target.uri = 'content://docs/old'
    saveButton().onPress()
    await tick()
    assert.ok(find(file.render(), 'InlineError'))
    target.uri = 'content://docs/another-id'
    target.size = 123
    saveButton().onPress()
    await tick()
    assert.ok(find(file.render(), 'InlineError'))
    assert.deepEqual(written, [])
    assert.deepEqual(deleted, [])
    file.dispose()
  `)
})

test('a failed write cleans up only the new document and reports failed cleanup', () => {
  phoneScreen(saveSetup + `
    target.write = async () => { throw new Error('no space') }
    saveButton().onPress()
    await tick()
    assert.deepEqual(deleted, ['content://docs/new'])
    assert.match(find(file.render(), 'InlineError').props.text, /写入/)
    target.delete = () => { throw new Error('permission denied') }
    saveButton().onPress()
    await tick()
    assert.match(find(file.render(), 'InlineError').props.text, /不完整/)
    assert.ok(!find(file.render(), 'Toast')?.props.text)
    file.dispose()
  `)
})

test('paired Android and iOS previews still share a completed cache file', () => {
  phoneScreen("route.host = 'paired'\n" + setup + `
    route.path = '目录/图.png'
    const { Platform } = require('react-native')
    const shared = []
    const original = new Uint8Array([0, 255, 1])
    let finish
    mock.module('expo/fetch', () => ({ fetch: async () =>
      new Response(original, { headers: { 'content-type': 'image/png' } }) }))
    mock.module('expo-file-system', () => ({
      Paths: { cache: 'cache' }, Directory: class { create() {} },
      File: class {
        constructor(folder, name) { this.uri = 'file:///cache/' + name }
        write(bytes) {
          assert.deepEqual(bytes, original)
          return new Promise(resolve => { finish = resolve })
        }
      },
    }))
    mock.module('expo-crypto', () => ({ randomUUID: () => 'test' }))
    mock.module('expo-sharing', () => ({
      isAvailableAsync: async () => true,
      shareAsync: async (uri, options) => shared.push([uri, options.mimeType]),
    }))
    for (const os of ['android', 'ios']) {
      Platform.OS = os
      const file = await open('file')
      const right = file.render().props.right
      const action = find(right, 'IconButton', '存储或分享文件')
      assert.equal(!!find(right, 'TextButton', '另存为'), os === 'android')
      assert.equal(action.props.label, '存储或分享文件')
      action.props.onPress()
      await tick()
      assert.deepEqual(shared, [])
      finish()
      await tick()
      assert.deepEqual(shared.pop(), ['file:///cache/图.png', 'image/png'])
      file.dispose()
    }
  `)
})

test('H5 preview still downloads through the browser with same-origin credentials', () => {
  phoneScreen("route.host = 'paired'\n" + setup + `
    require('react-native').Platform.OS = 'web'
    route.path = path
    const saved = []
    mock.module('./src/state/api', () => ({ fetchCredentials: 'same-origin' }))
    mock.module('./src/ui/files/browserDownload', () => ({ saveInBrowser: (...args) => saved.push(args) }))
    const originalFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      assert.equal(init.credentials, 'same-origin')
      return new Response('完整文件', { headers: { 'content-type': 'text/markdown' } })
    }
    const file = await open('file')
    try {
      const action = file.render().props.right
      assert.equal(action.props.label, '下载文件')
      action.props.onPress()
      await tick()
      assert.deepEqual(saved, [[new TextEncoder().encode('完整文件'), '第 1 份#.md', 'text/markdown']])
    } finally {
      file.dispose()
      globalThis.fetch = originalFetch
    }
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
