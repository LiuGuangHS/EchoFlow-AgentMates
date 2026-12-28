import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

const fixture = `
  const { ApiError } = require('./src/core/client')
  const { peekPendingTask } = require('./src/core/pendingTask')
  const reads = [], creates = [], drafts = new Map(), authChecks = [], requests = []
  const host = { name: 'Fixture', auth: route.host === '@phone' ? 'lan' : 'remote', id: route.host ?? 'h' }
  let configured = host.id === '@phone' && !route.missing
  route.host = host.id
  route.dir ??= host.id === '@phone' ? '' : '/project'
  const connection = () => ({
    host, get(path, options) {
      requests.push(path)
      if (path.startsWith('/api/sessions/recent-projects')) return Promise.resolve({ projects: route.projects ?? [] })
      if (path.startsWith('/api/skills/')) return Promise.resolve({ skills: [], plugins: [], commands: [] })
      if (path.startsWith('/api/providers/auth-status')) {
        authChecks.push(path)
        return Promise.resolve({ hasAuth: configured })
      }
      if (path.includes('repository-context')) return new Promise((resolve, reject) => {
        reads.push({ path, signal: options?.signal, resolve, reject })
      })
      return Promise.resolve({
        model: { id: 'model' }, level: 'high', presets: [], mode: route.mode ?? 'default',
        models: [{ id: 'model', name: '测试模型', supportedReasoningEfforts: ['low', 'high'] }],
        activeId: configured ? 'mine' : null, provider: configured ? { id: 'mine' } : null,
        providers: configured ? [{ id: 'mine', name: '本机服务', hasApiKey: true }] : [],
      })
    },
    createSession(input) {
      return new Promise((resolve, reject) => creates.push({ input, resolve, reject }))
    },
  })
  let client = connection()
  mock.module('./src/state/AppContext', () => ({
    useConnection: () => ({ host, client }), useApp: () => ({ ready: true, registry: {}, drafts, phoneProject: host.id === '@phone' ? '/private/project' : undefined }),
  }))
  mock.module('react-native', () => ({
    BackHandler: AppState,
    Platform: { OS: 'android' }, FlatList: 'FlatList', RefreshControl: 'RefreshControl', useWindowDimensions: () => ({ height: 800 }),
    Pressable: 'Pressable', View: 'View', ScrollView: 'ScrollView', Alert: { alert: (...args) => alerts.push(args) },
    Image: 'Image', TextInput: 'TextInput', Keyboard: { addListener: () => ({ remove() {} }) },
  }))
  mock.module('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView', useSafeAreaInsets: () => ({ bottom: 0 }) }))
  mock.module('./src/ui/kit', () => ({
    useColors: () => ({}), FieldRow: 'FieldRow', Group: 'Group', InlineError: 'InlineError', goBack() {},
    Footnote: 'Footnote', TextButton: 'TextButton', Button: 'Button', Callout: 'Callout', Mono: 'Mono', Icon: 'Icon',
    Segmented: 'Segmented', Spinner: 'Spinner', Sheet: 'Sheet', SearchField: 'SearchField', Loading: 'Loading',
    Separator: 'Separator', SectionHeader: 'SectionHeader', ScreenView: 'ScreenView', FloatingButton: 'FloatingButton',
    Dot: 'Dot', StatusGlyph: 'StatusGlyph', EmptyState: 'EmptyState', IconButton: 'IconButton',
  }))
  const file = { id: 'id', type: 'file', name: '行程.txt', data: 'YQ==', mimeType: 'text/plain', bytes: 1 }
  mock.module('./src/ui/chatMaterials', () => ({ pickChatMaterial: async kind => kind === 'file' ? [file] : [] }))
  mock.module('./src/core/useVoiceDictation', () => ({ useVoiceDictation: () => ({ live: false, edited() {} }) }))
  stub('expo-linear-gradient', 'LinearGradient')
  stub('./src/ui/chat/ImagePreview', 'ImagePreview')
  stub('./src/ui/compose/BringSheet', 'BringSheet')
  stub('./src/ui/compose/DraftTools', 'DraftTools')
  stub('./src/ui/compose/VoiceInput', 'VoiceFeedback', 'VoiceRecordingBar', 'VoiceMicrophone')
  stub('./src/ui/compose/glyphs', 'Glyph')
  stub('./src/ui/compose/EffortSlider', 'EffortSlider')
  stub('./src/ui/newtask/WherePage', 'WherePage')
  stub('./src/ui/newtask/TargetCard', 'TargetCard')
  stub('./src/ui/KeyboardViewport', 'KeyboardViewport')
  const { ChatComposer } = require('./src/ui/ChatComposer')
  const { RunSheet } = require('./src/ui/compose/RunSheet')
  const { ChoiceRow } = require('./src/ui/newtask/ChoiceRow')
`

const setup = fixture + `
  const { default: NewSession } = require('./src/app/new')
  const posting = []
  const page = screen(() => {
    const tree = NewSession()
    return tree.type({ ...tree.props, onPosting: route.embedded ? value => posting.push(value) : undefined })
  })
  const view = type => find(page.render(), type).props
  const box = () => view(ChatComposer)
  const where = () => view('WherePage')
  const choice = title => find(page.render(), ChoiceRow, title)?.props
  const repo = { state: 'ok', branches: [{ name: 'release' }], currentBranch: 'main' }
  box().onDraft('start')
  await tick()
`

test('new task confirms a checkout once per tap sequence and hands the exact draft to the created session', () => {
  phoneScreen(setup + `
    where().onBranch('release')
    where().onWorktree(true)
    box().onReferences([{ kind: 'session', id: 'source', hostId: 'h', displayName: 'other', modelText: 'secret' }])
    const send = box().onSend
    send()
    send()
    assert.equal(reads.length, 1)
    assert.equal(reads[0].path, '/api/sessions/repository-context?workDir=%2Fproject')
    reads[0].resolve(repo)
    await tick()
    assert.equal(creates.length, 1)
    assert.deepEqual(creates[0].input, { workDir: '/project', permissionMode: 'default', repository: { branch: 'release', worktree: true } })
    creates[0].resolve({ sessionId: 'fresh' })
    await tick()
    send()
    assert.equal(reads.length, 1)
    assert.deepEqual(navigation, [{ pathname: '/chat/[id]', params: { id: 'fresh', host: 'h' } }])
    assert.equal(peekPendingTask('h', 'fresh').content, 'start')
    assert.equal(peekPendingTask('h', 'fresh').references[0].id, 'source')
    assert.equal(drafts.has('h:new'), false)
    page.dispose()
  `)
})

test('a missing old-host repository API allows an ordinary directory only, never discards worktree intent', () => {
  phoneScreen(setup + `
    where().onWorktree(true)
    box().onSend()
    reads[0].reject(new ApiError('old', 404))
    await tick()
    assert.equal(creates.length, 0)
    assert.match(view('InlineError').text, /工作树/)
    where().onWorktree(false)
    box().onSend()
    reads[1].reject(new ApiError('old', 405))
    await tick()
    assert.equal(creates.length, 1)
    assert.equal(creates[0].input.repository, undefined)
    creates[0].reject(new ApiError('timeout', 0, 'TIMEOUT'))
    await tick()
    assert.match(view('InlineError').text, /确认|核对/)
    assert.equal(box().draft, 'start')
    assert.equal(creates.length, 1)
    page.dispose()
  `)
})

test('new task invalidates preflight and late create receipts when the paired transport changes', () => {
  phoneScreen(setup + `
    const previous = box()
    previous.onSend()
    client = connection()
    page.render()
    assert.ok(reads[0].signal.aborted)
    reads[0].resolve(repo)
    await tick()
    previous.onSend()
    assert.equal(creates.length, 0)
    assert.equal(reads.length, 1)
    box().onSend()
    reads[1].resolve(repo)
    await tick()
    assert.equal(creates.length, 1)
    client = connection()
    page.render()
    creates[0].resolve({ sessionId: 'late' })
    await tick()
    assert.equal(navigation.length, 0)
    assert.equal(peekPendingTask('h', 'late'), undefined)
    assert.equal(box().draft, 'start')
    assert.match(view('InlineError').text, /确认|核对/)
    page.dispose()
  `)
})

test('the empty phone composer offers direct attachment picking and uses the same draft as the plus menu', () => {
  phoneScreen("route.host = '@phone'; route.embedded = true\n" + setup + `
    const composer = screen(ChatComposer)
    const render = () => composer.render(box())
    box().onDraft('')
    const empty = render()
    assert.equal(find(empty, 'VoiceMicrophone'), undefined)
    const { MaterialActions } = require('./src/ui/compose/MaterialActions')
    const shortcuts = MaterialActions(find(empty, MaterialActions).props).props.children
    assert.deepEqual(shortcuts.map(item => item.props.accessibilityLabel), ['从相册添加', '拍照添加', '从文件添加'])
    shortcuts[2].props.onPress()
    await tick()
    assert.deepEqual(box().attachments, [file])
    assert.equal(find(render(), MaterialActions), undefined)
    assert.ok(find(render(), 'BringSheet'))
    composer.dispose()
    page.dispose()
  `)
})

test.each(['created', 'rejected', 'reconnected'])('home search cannot interrupt the first local task before its receipt (%s)', outcome => {
  phoneScreen("route.host = '@phone'\n" + fixture + `
    const dashboard = { fresh: true, snapshot: { hostId: host.id, sessions: [], activity: [] } }
    mock.module('./src/state/DashboardContext', () => ({ useDashboard: () => dashboard }))
    mock.module('./src/state/h5', () => ({ isH5: false }))
    mock.module('./src/ui/home/useBackgroundCounts', () => ({ useBackgroundCounts: () => ({}) }))
    mock.module('./src/ui/home/useHomeGit', () => ({ useHomeGit: () => ({ groups: new Map() }) }))
    mock.module('./src/ui/home/useHostCardInfo', () => ({ useHostCardInfo: () => ({}) }))
    stub('./src/ui/Logo', 'Logo')
    stub('./src/ui/home/Welcome', 'Welcome')
    stub('./src/ui/home/ArchivedSessions', 'ArchivedSessions')
    stub('./src/ui/chat/ChatDetails', 'GitSheet')
    const { HomeSearch } = require('./src/ui/home/HomeSearch')
    const { NewTask } = require('./src/ui/newtask/NewTask')
    const home = screen(require('./src/ui/home/Dashboard').Dashboard)
    const task = screen(NewTask)
    const composer = screen(ChatComposer)
    const search = () => find(home.render(), 'FloatingButton', '搜索任务或项目').props
    const box = () => find(task.render(find(home.render(), NewTask).props), ChatComposer).props
    const buttons = node => !node?.props ? [] : [
      ...(node.type === 'Pressable' ? [node.props] : []), ...[node.props.children].flat(Infinity).flatMap(buttons),
    ]
    find(composer.render(box()), 'TextInput').props.onChangeText('one task')
    await tick()
    const open = search().onPress
    const send = buttons(composer.render(box())).find(item => item.accessibilityLabel === '开始任务')
    assert.ok(!send.disabled)
    send.onPress()
    open()
    assert.ok(find(home.render(), NewTask), 'a queued tap must not unmount the sending composer')
    await tick()
    assert.equal(creates.length, 1)
    assert.ok(search().disabled)
    assert.ok(box().busy)
    open()
    send.onPress()
    await tick()
    assert.equal(creates.length, 1)
    assert.equal(find(home.render(), HomeSearch), undefined)
    const outcome = ${JSON.stringify(outcome)}
    if (outcome === 'reconnected') {
      client = connection()
      box()
      await tick()
      box().onDraft('new task')
      box().onSend()
      await tick()
      assert.equal(creates.length, 2)
      creates[0].resolve({ sessionId: 'stale' })
      await tick()
      assert.equal(peekPendingTask(host.id, 'stale'), undefined)
      assert.ok(search().disabled, 'an old receipt must not unlock search during the new submission')
    }
    if (outcome !== 'rejected') {
      creates.at(-1).resolve({ sessionId: 'first' })
      await tick()
      assert.equal(peekPendingTask(host.id, 'first').content, outcome === 'reconnected' ? 'new task' : 'one task')
      assert.deepEqual(navigation, [{ pathname: '/chat/[id]', params: { id: 'first', host: host.id } }])
    } else {
      creates[0].reject(new ApiError('rejected', 400))
      await tick()
      assert.equal(box().draft, 'one task')
      assert.equal(box().busy, false)
      assert.deepEqual(navigation, [])
    }
    assert.equal(find(home.render(), HomeSearch), undefined)
    assert.ok(!search().disabled)
    search().onPress()
    const { ArchivedSessions } = require('./src/ui/home/ArchivedSessions')
    find(home.render(), HomeSearch).props.onArchived()
    find(home.render(), ArchivedSessions).props.onBack()
    find(home.render(), HomeSearch).props.onArchived()
    assert.ok(find(home.render(), ArchivedSessions))
    assert.equal(listeners.get('hardwareBackPress')(), true)
    assert.ok(find(home.render(), HomeSearch))
    assert.equal(listeners.get('hardwareBackPress')(), true)
    assert.ok(find(home.render(), NewTask))
    assert.equal(listeners.has('hardwareBackPress'), false)
    search().onPress()
    find(home.render(), HomeSearch).props.onCancel()
    assert.ok(find(home.render(), NewTask))
    composer.dispose()
    task.dispose()
    home.dispose()
  `)
})

test('returning to the desktop settings tab parks a native task without submitting it', () => {
  phoneScreen("route.host = '@phone'; route.missing = true; route.embedded = true\n" + setup + `
    const tabs = []
    require('expo-router').router.dismissTo = target => navigation.push(target)
    const release = require('./src/ui/navigation').bindWorkspaceSettings(host.id, tab => tabs.push(tab))
    view('FieldRow').onChangeText('笔记')
    box().onReferences([{ kind: 'session', id: 'source', hostId: host.id }])
    box().onSend()
    await tick()
    assert.deepEqual(tabs, ['providers'])
    assert.deepEqual(navigation, ['/'])
    assert.deepEqual(creates, [])
    page.dispose()
    release()
    configured = true
    const returned = screen(() => {
      const node = NewSession()
      return node.type(node.props)
    })
    const tree = returned.render()
    assert.equal(find(tree, 'FieldRow').props.value, '笔记')
    assert.equal(find(tree, ChatComposer).props.draft, 'start')
    assert.equal(find(tree, ChatComposer).props.references[0].id, 'source')
    await tick()
    assert.deepEqual(creates, [])
    returned.dispose()
  `)
})

test('a first local task accepts input before setup and keeps it through a visit to model settings', () => {
  phoneScreen("route.host = '@phone'; route.missing = true; route.embedded = true\n" + setup + `
    const project = () => view('FieldRow')
    project().onChangeText('笔记')
    assert.equal(box().disabled, false)
    assert.equal(alerts.length, 0)
    assert.equal(navigation.length, 0)
    assert.equal(view('InlineError').text, '')
    const composer = screen(ChatComposer)
    const actions = find(composer.render(box()), 'BringSheet').props.actions
    find(actions, 'TextButton', '优化草稿').props.onPress()
    assert.deepEqual(navigation.pop(), { pathname: '/models', params: { host: '@phone' } })
    assert.equal(box().draft, 'start')
    composer.dispose()
    box().onOpenRun()
    const sheet = screen(RunSheet)
    assert.equal(find(sheet.render(view(RunSheet)), 'Pressable').props.accessibilityLabel, '模型：本机默认模型')
    view(RunSheet).onClose()
    sheet.dispose()
    assert.equal(authChecks.length, 0)
    box().onSend()
    await tick()
    assert.deepEqual(authChecks, ['/api/providers/auth-status'])
    assert.deepEqual(posting.splice(0), [true, false])
    assert.equal(creates.length, 0)
    assert.equal(alerts.length, 0)
    assert.deepEqual(navigation.pop(), { pathname: '/models', params: { host: '@phone' } })
    configured = true
    client = connection()
    box()
    await tick()
    assert.equal(project().value, '笔记')
    assert.equal(box().draft, 'start')
    assert.equal(creates.length, 0)
    box().onSend()
    await tick()
    assert.equal(creates.length, 1)
    assert.equal(creates[0].input.workDir, '/private/project/笔记')
    assert.deepEqual(posting, [true])
    creates[0].resolve({ sessionId: 'first' })
    await tick()
    assert.deepEqual(posting, [true, false])
    assert.equal(peekPendingTask('@phone', 'first').content, 'start')
    assert.deepEqual(navigation, [{ pathname: '/chat/[id]', params: { id: 'first', host: '@phone' } }])
    page.dispose()
  `)
})

test('returning to the phone restores the draft project until the task is created', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    view('FieldRow').onChangeText('周末计划')
    box().onDraft('整理纪要')
    page.render()
    page.dispose()

    route.dir = ''
    const home = () => {
      const tree = NewSession()
      return tree.type(tree.props)
    }
    const resumed = screen(home)
    const project = () => find(resumed.render(), 'FieldRow').props
    const compose = () => find(resumed.render(), ChatComposer).props
    assert.equal(compose().draft, '整理纪要')
    assert.equal(project().value, '周末计划')
    await tick()
    compose().onSend()
    await tick()
    assert.equal(creates.length, 1)
    assert.equal(creates[0].input.workDir, '/private/project/周末计划')
    creates[0].resolve({ sessionId: 'saved' })
    await tick()
    resumed.dispose()
    const next = screen(home)
    assert.equal(find(next.render(), 'FieldRow').props.value, '')
    assert.equal(find(next.render(), ChatComposer).props.draft, '')
    next.dispose()
  `)
})

test('a local user draft opens normal chat with the configured model and a persistent named project', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    view('FieldRow').onChangeText(' 旅行计划 ')
    box().onDraft('帮我规划三天的行程')
    assert.equal(box().disabled, false)
    assert.equal(box().workDir, '/private/project/旅行计划')
    assert.equal(view(RunSheet).workDir, box().workDir)
    box().onSend()
    await tick()
    assert.deepEqual(authChecks, ['/api/providers/auth-status?providerId=mine'])
    assert.equal(reads.length, 0)
    assert.equal(creates.length, 1)
    assert.equal(creates[0].input.workDir, '/private/project/旅行计划')
    creates[0].resolve({ sessionId: 'mine' })
    await tick()
    assert.deepEqual(navigation, [{ pathname: '/chat/[id]', params: { id: 'mine', host: '@phone' } }])
    const task = peekPendingTask('@phone', 'mine')
    assert.equal(task.content, '帮我规划三天的行程')
    assert.equal(task.runtime.providerId, 'mine')
    assert.equal(task.runtime.modelId, 'model')
    page.dispose()
  `)
})

test('phone project choices keep the home selection and load materials in the selected directory', () => {
  phoneScreen(`
    route.host = '@phone'
    route.dir = '/private/project/首页项目'
    route.projects = [
      { realPath: '/private/project/出行 计划', projectName: '行程' },
      { realPath: '/private/project', projectName: 'project' },
      { realPath: '/other/外部', projectName: '外部' },
      { realPath: '/private/project/出行 计划/子目录', projectName: '子目录' },
    ]
  ` + setup + `
    assert.equal(box().workDir, route.dir)
    assert.equal(view('FieldRow').value, '首页项目')
    assert.equal(choice('首页项目').selected, true)
    assert.equal(choice('外部'), undefined)
    assert.equal(choice('子目录'), undefined)
    assert.equal(choice('project'), undefined)
    choice('行程').onPress()
    const dir = '/private/project/出行 计划'
    assert.equal(choice('行程').selected, true)
    assert.equal(view('FieldRow').value, '出行 计划')
    assert.equal(box().workDir, dir)
    assert.equal(box().computer.supported, false)
    assert.ok(!requests.some(path => path.startsWith('/api/computer-use/')))
    const composer = screen(ChatComposer)
    find(composer.render(box()), 'Pressable').props.onPress()
    const bring = find(composer.render(box()), 'BringSheet').props
    assert.equal(bring.visible, true)
    assert.equal(bring.workDir, dir)
    const queries = requests.filter(path => path.startsWith('/api/skills/'))
    assert.equal(queries.length, 2)
    for (const path of queries) assert.equal(new URLSearchParams(path.split('?')[1]).get('cwd'), dir)
    bring.onPick('file')
    await tick()
    box().onSend()
    await tick()
    assert.equal(choice('默认项目').disabled, true)
    assert.equal(creates[0].input.workDir, dir)
    creates[0].resolve({ sessionId: 'selected' })
    await tick()
    assert.deepEqual(peekPendingTask('@phone', 'selected').attachments, [file])
    composer.dispose()
    page.dispose()
  `)
})

test('RunSheet uses the phone defaults, confirms the project and hands off the selected permission and effort', () => {
  phoneScreen(`
    route.host = '@phone'
    route.mode = 'acceptEdits'
    route.projects = [{ realPath: '/private/project/出行 计划', projectName: '出行 计划' }]
  ` + setup + `
    choice('出行 计划').onPress()
    const dir = '/private/project/出行 计划'
    box().onOpenRun()
    const sheet = screen(RunSheet)
    const render = () => sheet.render(view(RunSheet))
    assert.equal(view(RunSheet).visible, true)
    assert.equal(view(RunSheet).mode, 'acceptEdits')
    assert.equal(view(RunSheet).workDir, dir)
    assert.equal(box().run.label, '测试模型 · 高')
    render()
    await tick()
    render()
    await tick()
    assert.equal(find(render(), 'Pressable').props.accessibilityLabel, '模型：本机服务 · 测试模型')
    const group = find(render(), 'Group').props
    assert.equal(group.accessibilityRole, 'radiogroup')
    assert.equal(group.accessibilityLabel, '权限')
    const permissions = group.children
    const full = permissions.flatMap(row => row.props.children).find(item => item?.props.id === 'bypassPermissions')
    full.props.onPress()
    const [, message, buttons] = alerts.pop()
    assert.ok(message.includes(dir))
    assert.equal(view(RunSheet).mode, 'acceptEdits')
    buttons[1].onPress()
    find(render(), 'EffortSlider').props.onChange('low')
    render().props.onClose()
    assert.equal(box().run.risk, 'danger')
    box().onSend()
    await tick()
    assert.deepEqual(creates[0].input, { workDir: dir, permissionMode: 'bypassPermissions' })
    creates[0].resolve({ sessionId: 'selected' })
    await tick()
    const pending = peekPendingTask('@phone', 'selected')
    assert.deepEqual(pending.runtime, { providerId: 'mine', modelId: 'model', effortLevel: 'low' })
    sheet.dispose()
    page.dispose()
  `)
})

test('the default phone project is selectable after an invalid or custom name, without losing the draft', () => {
  phoneScreen(`
    route.host = '@phone'
    route.projects = [{ realPath: '/private/project/笔记', projectName: '笔记' }]
  ` + setup + `
    assert.equal(box().workDir, '/private/project')
    view('FieldRow').onChangeText('私人/笔记')
    assert.match(view('InlineError').text, /项目名/)
    assert.equal(box().disabled, true)
    assert.equal(box().run.disabled, true)
    assert.equal(box().workDir, undefined)
    assert.equal(view(RunSheet).workDir, undefined)
    box().onSend()
    await tick()
    assert.equal(creates.length, 0)
    view('FieldRow').onChangeText('新项目')
    assert.equal(view('InlineError').text, '')
    choice('默认项目').onPress()
    assert.equal(view('FieldRow').value, '')
    assert.equal(view(RunSheet).workDir, '/private/project')
    assert.equal(box().draft, 'start')
    box().onSend()
    await tick()
    assert.deepEqual(creates[0].input, { workDir: '/private/project', permissionMode: 'default' })
    creates[0].resolve({ sessionId: 'default' })
    await tick()
    page.dispose()
  `)
})

test('failed or stale credential checks keep the task and never prompt for a new key', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    const get = client.get
    client.get = (path, options) => path.startsWith('/api/providers/auth-status')
      ? Promise.reject(new Error('读取失败')) : get(path, options)
    box().onSend()
    await tick()
    assert.match(view('InlineError').text, /读取失败/)
    let reply
    client.get = () => new Promise(resolve => { reply = resolve })
    box().onSend()
    client = connection()
    box()
    reply({ hasAuth: true })
    await tick()
    assert.equal(alerts.length, 0)
    assert.equal(creates.length, 0)
    assert.equal(box().draft, 'start')
    page.dispose()
  `)
})
