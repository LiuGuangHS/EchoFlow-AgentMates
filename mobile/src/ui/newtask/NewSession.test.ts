import { test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { phoneScreen } from '../test/phoneScreen'

const fixture = `
  const { ApiError } = require('./src/core/client')
  const { peekPendingTask } = require('./src/core/pendingTask')
  const { Drafts } = require('./src/state/storage')
  const reads = [], creates = [], recoveries = [], drafts = new Drafts(route.storage), authChecks = [], requests = []
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
  let sequence = 0
  const getRandomValues = bytes => bytes.fill(++sequence)
  mock.module('expo-crypto', () => ({
    randomUUID: () => '12345678-1234-4123-8123-' + String(++sequence).padStart(12, '0'),
    getRandomValues,
  }))
  let host = { name: 'Fixture', auth: route.host === '@phone' ? 'lan' : 'remote', id: route.host ?? 'h' }
  let configured = host.id === '@phone' && !route.missing
  route.host = host.id
  if (route.storage && !route.deferDrafts) await drafts.native(host.id).load()
  route.dir ??= host.id === '@phone' ? '' : '/project'
  const connection = () => ({
    host, get(path, options) {
      requests.push(path)
      if (path === '/api/providers' && route.providers) return Promise.resolve(route.providers)
      if (path === '/api/models/current' && route.readModel) return route.readModel(options.signal)
      if (path === '/api/models' && route.catalog) return Promise.resolve(route.catalog)
      if (path.startsWith('/api/sessions/recent-projects')) return Promise.resolve({ projects: route.projects ?? [] })
      if (path.startsWith('/api/skills/')) return Promise.resolve({ skills: [], plugins: [], commands: [] })
      if (path.startsWith('/api/agents?')) return Promise.resolve({ activeAgents: [{ agentType: 'reviewer' }] })
      if (path.startsWith('/api/workflows?')) return Promise.resolve({ workflows: [{ name: 'audit' }] })
      if (route.id && path.startsWith('/api/sessions/' + route.id + '/')) {
        return Promise.resolve({ id: route.id, messageCount: 0, workDir: route.dir, checkpoints: [], commands: [] })
      }
      if (path.startsWith('/api/providers/auth-status')) {
        authChecks.push(path)
        return Promise.resolve({ hasAuth: configured })
      }
      if (path.includes('repository-context')) return new Promise((resolve, reject) => {
        reads.push({ path, signal: options?.signal, resolve, reject })
      })
      return Promise.resolve({
        model: { id: 'model' }, level: 'high', presets: [], mode: route.mode ?? 'default',
        providerId: route.currentProvider,
        models: [{ id: 'model', name: '测试模型', supportedReasoningEfforts: ['low', 'high'] }],
        activeId: configured ? 'mine' : null, provider: configured ? { id: 'mine' } : null,
        providers: configured ? [{ id: 'mine', name: '本机服务', hasApiKey: true }] : [],
      })
    },
    createSession({ requestId, recoverOnly, ...input }) {
      const calls = recoverOnly ? recoveries : creates
      return new Promise((resolve, reject) => calls.push({ input, requestId, resolve, reject }))
    },
  })
  let client = connection()
  mock.module('./src/state/AppContext', () => ({
    useConnection: () => ({ host, client, credential: 'fixture' }),
    useApp: () => ({
      ready: true, registry: {}, drafts, phoneInstance: route.instance,
      phoneProject: host.id === '@phone' && !route.starting ? '/private/project' : undefined,
    }),
  }))
  mock.module('react-native', () => ({
    BackHandler: AppState, AppState, Linking: {},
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
    ActionMenu: 'ActionMenu', Card: 'Card', CodeBlock: 'CodeBlock', DiffView: 'DiffView', Input: 'Input',
    NavBar: 'NavBar', Toast: 'Toast',
  }))
  const file = { id: 'id', type: 'file', name: '行程.txt', data: 'YQ==', mimeType: 'text/plain', bytes: 1 }
  mock.module('./src/ui/chatMaterials', () => ({ pickChatMaterial: async kind => kind === 'file' ? [file] : [] }))
  mock.module('./src/core/useVoiceDictation', () => ({ useVoiceDictation: () => ({ live: false, edited() {} }) }))
  stub('expo-linear-gradient', 'LinearGradient')
  stub('./src/ui/chat/ImagePreview', 'ImagePreview')
  if (route.command) {
    host.auth = 'lan'
    host.url = 'http://127.0.0.1:3456'
    client.sameConnection = other => other.host === host
    stub('./src/ui/compose/RunToggles', 'RunToggles')
    stub('./src/ui/ConnectorIcon', 'ConnectorIcon')
    mock.module('./src/ui/compose/recentStore', () => ({
      recentRepository: { load: async () => [{ key: route.command }], record: async () => {} },
    }))
  } else stub('./src/ui/compose/BringSheet', 'BringSheet')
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

const mounted = fixture + `
  const { default: NewSession } = require('./src/app/new')
  const { ConfirmSheet } = require('./src/ui/activity/ConfirmSheet')
  const posting = []
  const open = () => screen(() => {
    const tree = NewSession()
    return tree.type({ ...tree.props, onPosting: route.embedded ? value => posting.push(value) : undefined })
  })
  let page = open()
  const reopen = (dir = route.dir) => {
    page.dispose()
    route.dir = dir
    page = open()
  }
  const view = type => find(page.render(), type).props
  const box = () => view(ChatComposer)
  const where = () => view('WherePage')
  const choice = title => find(page.render(), ChoiceRow, title)?.props
  const repo = { state: 'ok', branches: [{ name: 'release' }], currentBranch: 'main' }
`

const setup = mounted + `
  box().onDraft('start')
  await tick()
`

const materials = `
  const refs = [
    { kind: 'skill', id: 'review', displayName: '审查', modelText: 'skill-A' },
    { kind: 'session', id: 'source', hostId: host.id, displayName: '项目 A' },
  ]
  const fill = item => {
    item.onDraft('draft-A')
    item.onAttachments([file])
    item.onReferences(refs)
    item.onTeam(true)
  }
  const check = (draft, attachments = [], references = [], team = false) => {
    const item = box()
    assert.deepEqual([item.draft, item.attachments, item.references, item.team], [draft, attachments, references, team])
  }
`

// Keep both screens and the session transport real. The socket is the delivery boundary.
const commandChat = `
  stub('./src/ui/chat/StatusCaption', 'StatusCaption')
  stub('./src/ui/chat/OlderHistoryStatus', 'OlderHistoryStatus')
  stub('./src/ui/chat/sheets', 'ConfirmSheet', 'EditResendSheet', 'RenameSheet', 'SelectTextSheet')
  const hooks = { ...require('react'), useEffectEvent: fn => fn }
  mock.module('react', () => hooks)
  globalThis.cancelAnimationFrame = () => {}
  globalThis.fetch = () => assert.fail('unexpected HTTP')
  const refresh = () => {}
  const wire = []
  let socket
  mock.module('./src/state/DashboardContext', () => ({ useDashboard: () => ({ snapshot: null, refresh, holdActivityScope: () => () => {} }) }))
  mock.module('./src/core/sessionActivity', () => ({ teamMembersAllStopped: () => false, useSessionActivity: () => ({ runningCount: 0 }) }))
  mock.module('./src/ui/team/useTeamPlan', () => ({ useTeamPlan: () => ({ plan: null, pending: null, error: '' }) }))
  mock.module('./src/ui/activity/useNow', () => ({ useNow: () => 1 }))
  mock.module('./src/ui/chat/ContextSheet', () => ({ ContextMenuHeader: 'ContextMenuHeader', ContextSheet: 'ContextSheet', useContextInspection: () => ({}) }))
  stub('expo-clipboard', 'setStringAsync')
  stub('./src/ui/Approval', 'Approval')
  stub('./src/ui/Message', 'Message')
  stub('./src/ui/chat/StepGroup', 'StepGroup', 'TurnFold')
  stub('./src/ui/chat/MessageMenu', 'MessageMenu')
  stub('./src/ui/team/TeamPlanCard', 'TeamPlanCard')
  stub('./src/ui/team/TeamPlanSheet', 'TeamPlanSheet')
  stub('./src/ui/SessionChangesCard', 'SessionChangesCard')
  stub('./src/ui/activity/ActivitySheet', 'ActivitySheet')
  stub('./src/ui/activity/ActivityCapsule', 'ActivityCapsule')
  mock.module('./src/state/api', () => ({
    hostLinkFor() {}, watchDeviceNetwork: () => () => {},
    nativeSocketFactory: () => socket = {
      readyState: 1, close() { this.readyState = 3 },
      send: raw => wire.push(JSON.parse(raw)),
      receive: frame => socket.onmessage({ data: JSON.stringify(frame) })
    }
  }))
  Object.assign(route, navigation[0].params)
  client = connection()
  client.history = async () => ({ messages: route.history ?? [], page: route.historyPage })
  const { default: Chat } = require('./src/app/chat/[id]')
  page = screen(() => {
    const chatPage = Chat()
    return chatPage.type(chatPage.props)
  })
  async function settle() {
    page.render()
    await tick()
    page.render()
    await tick()
  }
  const messages = () => wire.filter(frame => frame.type === 'user_message')
`

// Each screen process starts with fresh module maps. Only the private device files survive.
function coldScreens(...scenarios: string[]) {
  const directory = mkdtempSync(join(tmpdir(), 'native-first-task-'))
  try {
    for (const scenario of scenarios) phoneScreen(`
      const fs = require('node:fs')
      const root = ${JSON.stringify(directory)}
      const item = key => {
        assert.match(key, /^(?:@phone|@ui|[a-zA-Z0-9_-]{1,100})(?:\\.[0-9]+)?$/)
        return root + '/' + key
      }
      const read = key => fs.existsSync(item(key)) ? fs.readFileSync(item(key), 'utf8') : null
      route.storage = {
        async getItem(key) { return read(key) },
        async setItem(key, value) { fs.writeFileSync(item(key), value) },
        async removeItem(key) { fs.rmSync(item(key), { force: true }) },
      }
    ` + scenario)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('cold native projects keep separate drafts and recover only the committed create request', () => {
  coldScreens(mounted + materials + `
    fill(box())
    where().onPath('/其他')
    box().onDraft('另一份原稿')
    where().onPath('/project')
    await tick()
    where().onBranch('release')
    where().onWorktree(true)
    view(RunSheet).onMode('bypassPermissions')
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    assert.equal(creates.length, 1)
    assert.ok(read(host.id)?.includes(creates[0].requestId))
    assert.ok(!read(host.id).includes('fixture'))
    fs.writeFileSync(root + '/expected', JSON.stringify(creates[0]))
  `, mounted + materials + `
    check('draft-A', [file], refs, true)
    await tick()
    assert.match(view('InlineError').text, /核对/)
    assert.equal(creates.length + recoveries.length, 0)
    where().onPath('/其他')
    check('另一份原稿')
    where().onPath('/project')
    assert.equal(view(RunSheet).mode, 'default')
    box().onDraft('修订后的首问')
    box().onSend()
    await tick()
    assert.equal(creates.length, 0)
    assert.equal(recoveries.length, 1)
    const expected = JSON.parse(fs.readFileSync(root + '/expected', 'utf8'))
    assert.equal(recoveries[0].requestId, expected.requestId)
    assert.deepEqual(recoveries[0].input, expected.input)
    recoveries[0].resolve({ sessionId: 'original', workDir: '/worktree' })
    await tick()
    assert.equal(navigation[0].params.id, 'original')
    assert.equal(peekPendingTask(host.id, 'original'), undefined)
    assert.equal(drafts.get('h:original'), '修订后的首问')
    page.dispose()
  `, "route.host = 'another'\n" + mounted + materials + `
    check('')
    assert.equal(drafts.get('h:original'), undefined)
    page.dispose()
  `)
})

test('cold native late creation stays attached to the old project and is opened manually without a second POST', () => {
  coldScreens(mounted + materials + `
    fill(box())
    await tick()
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    where().onPath('/newer')
    box().onDraft('另一项目')
    creates[0].resolve({ sessionId: 'late', workDir: '/project' })
    await tick()
    assert.equal(peekPendingTask(host.id, 'late'), undefined)
    assert.deepEqual(navigation, [])
    check('另一项目')
    page.dispose()
  `, mounted + materials + `
    check('draft-A', [file], refs, true)
    const previous = find(page.render(), 'TextButton', '打开已创建的会话').props
    where().onPath('/newer')
    check('另一项目')
    previous.onPress()
    assert.deepEqual(navigation, [])
    where().onPath('/project')
    find(page.render(), 'TextButton', '打开已创建的会话').props.onPress()
    await tick()
    assert.equal(creates.length + recoveries.length, 0)
    assert.equal(navigation[0].params.id, 'late')
    assert.equal(peekPendingTask(host.id, 'late'), undefined)
    assert.equal(drafts.get('h:late'), 'draft-A')
    page.dispose()
  `)
})

test('cold native creation never overwrites a draft already open on the returned session', () => {
  coldScreens(mounted + materials + `
    fill(box())
    await tick()
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    drafts.set('h:existing', '新会话中的另一份草稿')
    creates[0].resolve({ sessionId: 'existing' })
    await tick()
    check('draft-A', [file], refs, true)
    assert.equal(drafts.get('h:existing'), '新会话中的另一份草稿')
    assert.equal(peekPendingTask('h', 'existing'), undefined)
    assert.deepEqual(navigation, [])
    assert.match(view('InlineError').text, /会话已创建/)
    assert.ok(read(host.id).includes('existing'))
    find(page.render(), 'TextButton', '打开已创建的会话').props.onPress()
    assert.equal(navigation[0].params.id, 'existing')
    page.dispose()
  `)
})

test('a late native success outranks a conflicting recovery response for the same request', () => {
  coldScreens(mounted + materials + `
    fill(box())
    await tick()
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    reopen()
    check('draft-A', [file], refs, true)
    await tick()
    box().onSend()
    reads[1].resolve(repo)
    await tick()
    assert.equal(recoveries[0].requestId, creates[0].requestId)
    creates[0].resolve({ sessionId: 'existing' })
    await tick()
    recoveries[0].reject(new ApiError('conflict', 409))
    await tick()
    assert.equal(view(ConfirmSheet).visible, false)
    assert.equal(creates.length, 1)
    assert.deepEqual(navigation, [])
    find(page.render(), 'TextButton', '打开已创建的会话').props.onPress()
    await tick()
    assert.equal(navigation[0].params.id, 'existing')
    assert.equal(peekPendingTask('h', 'existing'), undefined)
    page.dispose()
  `)
})

test('cold native changes during creation cannot turn an ambiguous POST into a second create', () => {
  coldScreens(mounted + materials + `
    fill(box())
    await tick()
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    box().onAttachments([])
    creates[0].reject(new ApiError('timeout', 0))
    await tick()
    check('draft-A', [], refs, true)
    assert.ok(read(host.id).includes(creates[0].requestId))
    page.dispose()
  `, mounted + materials + `
    check('draft-A', [], refs, true)
    await tick()
    box().onSend()
    await tick()
    assert.equal(creates.length, 0)
    assert.equal(recoveries.length, 1)
    recoveries[0].reject(new ApiError('unknown', 409))
    await tick()
    assert.equal(view(ConfirmSheet).visible, true)
    view(ConfirmSheet).onClose()
    check('draft-A', [], refs, true)
    page.dispose()
  `)
})

test('cold native definitive rejection releases only the request and a failed handoff never auto-sends', () => {
  coldScreens(mounted + materials + `
    fill(box())
    await tick()
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    creates[0].reject(new ApiError('rejected', 400, 'BAD_REQUEST'))
    await tick()
    check('draft-A', [file], refs, true)
    assert.ok(!read(host.id).includes(creates[0].requestId))
    page.dispose()
  `, "route.deferDrafts = true\n" + mounted + materials + `
    client = null
    check('')
    assert.equal(box().disabled, true)
    await drafts.native(host.id).load()
    client = connection()
    page.render()
    await tick()
    check('draft-A', [file], refs, true)
    assert.equal(recoveries.length, 0)
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    assert.equal(creates.length, 1)
    route.storage.setItem = async () => { throw Error('cannot commit receipt') }
    creates[0].resolve({ sessionId: 'received' })
    await tick()
    assert.ok(read(host.id).includes(creates[0].requestId))
    assert.match(view('InlineError').text, /会话已创建/)
    assert.equal(peekPendingTask(host.id, 'received'), undefined)
    assert.deepEqual(navigation, [])
    find(page.render(), 'TextButton', '打开已创建的会话').props.onPress()
    assert.equal(navigation[0].params.id, 'received')
    assert.equal(drafts.get('h:received'), 'draft-A')
    page.dispose()
  `)
})

test('cold native phone project selection keeps an originally unassigned draft readable after editing by name', () => {
  const local = "route.host = '@phone'; route.instance = 'one'\n"
  coldScreens(local + mounted + `
    view('FieldRow').onChangeText('甲')
    box().onDraft('原文')
    reopen('/private/project/甲')
    assert.equal(box().draft, '原文')
    box().onDraft('修改')
    await tick()
    page.dispose()
  `, local + mounted + `
    assert.equal(box().draft, '修改')
    assert.equal(box().workDir, '/private/project/甲')
    assert.equal(creates.length + recoveries.length, 0)
    page.dispose()
  `)
})

test('cold native launch never reuses a local creation on a different runtime instance', () => {
  const local = "route.host = '@phone'; route.dir = '/private/project/甲'\n"
  coldScreens(local + "route.instance = 'one'\n" + mounted + materials + `
    fill(box())
    await tick()
    box().onSend()
    await tick()
    assert.equal(creates.length, 1)
  `, local + "route.instance = 'two'\n" + mounted + materials + `
    check('draft-A', [file], refs, true)
    assert.equal(box().workDir, '/private/project/甲')
    await tick()
    box().onSend()
    await tick()
    assert.equal(creates.length + recoveries.length, 0)
    assert.ok(view(ConfirmSheet).visible)
    view(ConfirmSheet).onClose()
    check('draft-A', [file], refs, true)
    page.dispose()
  `)
})

const connectSocket = `
  await settle()
  socket.onopen()
  socket.receive({ type: 'stream_attached', epoch: 'phone', cack: 0, resumed: false, next: 1, last: 0 })
  socket.receive({ seq: 1, type: 'connected', sessionId: route.id, ...(!route.legacy && { stopTurnId: null, inputAttemptIds: true }),
    ...(route.runtimeRequestIds && { runtimeRequestIds: true }) })
  socket.receive({ seq: 2, type: 'permission_requests_snapshot', toolRequestIds: [], computerUseRequestIds: [], turnActive: false })
  socket.receive({ seq: 3, type: 'session_state', turnState: 'idle', activeBackgroundTaskIds: [] })
  await settle()
`

const connectedChat = commandChat + connectSocket

const nativeChat = mounted + materials + `
  globalThis.requestAnimationFrame = () => 0
  host.auth = 'lan'
  host.url = 'http://127.0.0.1:3456'
  client.sameConnection = other => other.host === host
  Object.assign(file, { type: 'image', name: '原图.png', mimeType: 'image/png' })
`

const accountRoutes = ['main-free', 'main-key', 'dedicated-oauth', 'dedicated-key', 'dedicated-legacy']

test.each([
  { source: 'free', provider: { credentialSource: { kind: 'echoflow-main-free', freeModels: ['model'] } } },
  { source: 'SiHub', provider: { credentialSource: {
    kind: 'echoflowsihub-app-oauth', models: [{ id: 'model', protocol: 'anthropic_messages' }],
  } } },
  { source: 'projected', provider: { hasModelCatalog: true } },
  ...accountRoutes.map(accountRoute => ({ source: accountRoute, provider: { accountRoute, hasModelCatalog: false } })),
  { source: 'ordinary', provider: { hasModelCatalog: false } },
])('first runtime keeps the original billing source through creation ($source)', ({ source, provider }) => {
  phoneScreen(nativeChat + `
    route.legacy = true
    configured = true
    const get = client.get
    const row = { id: 'mine', hasApiKey: true, ...${JSON.stringify(provider)} }
    client.get = (path, options) => path === '/api/providers'
      ? Promise.resolve({ activeId: 'mine', providers: [row] }) : get(path, options)
    box().onDraft('first draft')
    box().onAttachments([file])
    await tick()
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    configured = false
    creates[0].resolve({ sessionId: 'created' })
    await tick()
    page.dispose()
  ` + connectedChat + `
    const selected = { providerId: 'mine', modelId: 'model', effortLevel: 'high' }
    const ordinary = ${source === 'ordinary'}
    const configs = () => wire.filter(frame => frame.type === 'set_runtime_config')
    const runtimeRequestId = configs()[0]?.runtimeRequestId
    if (!ordinary) assert.match(runtimeRequestId, /^[A-Za-z0-9._:-]{1,128}$/)
    assert.deepEqual(configs(), [{ cseq: 1, type: 'set_runtime_config', ...selected, ...(!ordinary && { preserveProvider: true, runtimeRequestId }) }])
    socket.receive({ seq: 4, type: 'runtime_config_applied', ...selected, providerId: 'paid', requestedConfig: selected })
    await settle()
    assert.equal(messages().length, 0)
    check('first draft', [file])
    assert.equal(box().runtime.providerId, ordinary ? 'paid' : 'mine')
    if (!ordinary) {
      socket.receive({ seq: 5, type: 'runtime_config_applied', ...selected })
      await settle()
      assert.equal(box().onSend(), false)
      assert.equal(messages().length, 0)
      check('first draft', [file])
      socket.receive({ seq: 6, type: 'runtime_config_applied', ...selected, providerId: 'paid',
        requestedConfig: selected, runtimeRequestId })
      await settle()
      assert.equal(box().onSend(), false)
      assert.equal(messages().length, 0)
      check('first draft', [file])
      view(RunSheet).onRuntime({ providerId: null, modelId: 'other' })
      socket.receive({ seq: 7, type: 'runtime_config_applied', providerId: null, modelId: 'other' })
      await settle()
      assert.equal(messages().length, 0)
    }
    assert.equal(box().onSend(), true)
    assert.equal(messages().length, 1)
    assert.equal(messages()[0].content, 'first draft')
    assert.equal(messages()[0].attachments.length, 1)
    assert.ok(!('editRevision' in messages()[0]))
    page.dispose()
  `)
})

test.each(['projected', ...accountRoutes])('a matching account snapshot before the first send still requires an explicit binding on this socket (%s)', source => {
  phoneScreen(nativeChat + `
    configured = true
    const source = ${JSON.stringify(source)}
    const row = source === 'projected' ? { id: 'mine', hasModelCatalog: true } : {
      id: 'mine', accountRoute: source, hasApiKey: true, hasModelCatalog: false, editRevision: 'before-create',
    }
    route.providers = { activeId: 'mine', providers: [row] }
    box().onDraft('confirm first')
    box().onAttachments([file])
    await tick()
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    if (row.editRevision) row.editRevision = 'after-create'
    creates[0].resolve({ sessionId: 'created' })
    await tick()
    const task = peekPendingTask(host.id, 'created')
    assert.equal(task.runtime.providerId, 'mine')
    assert.ok(!('editRevision' in task.runtime))
    assert.equal(task.target.ordinaryProvider, false)
    const revision = source === 'projected' ? {} : { editRevision: 'before-create' }
    assert.equal(task.target.editRevision, revision.editRevision)
    page.dispose()
  ` + commandChat + `
    await settle()
    socket.onopen()
    socket.receive({ type: 'stream_attached', epoch: 'phone', cack: 0, resumed: false, next: 1, last: 0 })
    socket.receive({ seq: 1, type: 'connected', sessionId: route.id, stopTurnId: null, inputAttemptIds: true,
      ...(source === 'projected' && { runtimeRequestIds: true }) })
    socket.receive({ seq: 2, type: 'permission_requests_snapshot', toolRequestIds: [], computerUseRequestIds: [], turnActive: false })
    socket.receive({ seq: 3, type: 'runtime_config_applied', ...task.runtime })
    socket.receive({ seq: 4, type: 'session_state', turnState: 'idle', activeBackgroundTaskIds: [] })
    await settle()
    assert.equal(messages().length, 0)
    check('confirm first', [file])
    const configs = wire.filter(frame => frame.type === 'set_runtime_config')
    const runtimeRequestId = configs[0]?.runtimeRequestId
    assert.match(runtimeRequestId, /^[A-Za-z0-9._:-]{1,128}$/)
    assert.deepEqual(configs, [
      { cseq: 1, type: 'set_runtime_config', ...task.runtime, preserveProvider: true, runtimeRequestId, ...revision },
    ])
    socket.receive({ seq: 5, type: 'runtime_config_applied', ...task.runtime })
    await settle()
    assert.equal(box().onSend(), false)
    assert.equal(messages().length, 0)
    check('confirm first', [file])
    socket.receive({ seq: 6, type: 'runtime_config_applied', ...task.runtime, runtimeRequestId: 'stale' })
    await settle()
    check('confirm first', [file])
    assert.equal(messages().length, 0)
    socket.receive({ seq: 7, type: 'runtime_config_applied', ...task.runtime, runtimeRequestId })
    await settle()
    assert.equal(messages().length, 1)
    assert.equal(messages()[0].content, 'confirm first')
    assert.equal(messages()[0].attachments.length, 1)
    assert.equal(messages()[0].runtimeRequestId, runtimeRequestId)
    assert.ok(!('editRevision' in messages()[0]))
    assert.ok(!('preserveProvider' in messages()[0]))
    check('')

    // The server can invalidate a confirmed binding between the receipt and admission.
    const { clientMessageId } = messages()[0]
    assert.ok(clientMessageId)
    socket.receive({ seq: 8, type: 'error', code: 'RUNTIME_CONFIG_INVALID', message: 'select again' })
    socket.receive({ seq: 9, type: 'error', code: 'USER_TURN_FAILED', message: 'select again', retryable: true, clientMessageId })
    socket.receive({ seq: 10, type: 'status', state: 'idle' })
    await settle()
    check('confirm first', [file])
    socket.receive({ seq: 11, type: 'runtime_config_applied', ...task.runtime, runtimeRequestId })
    await settle()
    assert.equal(box().onSend(), false)
    assert.equal(messages().length, 1)
    check('confirm first', [file])
    page.dispose()
  `)
})

test('a restored selection keeps its provider and draft when an older host applies a paid default', () => {
  phoneScreen(nativeChat + `
    navigation.push({ params: { id: 'restored', host: host.id } })
    page.dispose()
  ` + commandChat + `
    const get = client.get
    client.get = async (path, options) => ({
      ...await get(path, options), runtimeProviderId: 'old', runtimeModelId: 'shared', openAIFastMode: false,
    })
  ` + connectSocket + `
    box().onDraft('keep this')
    const selected = { providerId: 'old', modelId: 'shared', openAIFastMode: false, effortLevel: 'low' }
    const sheet = view(RunSheet)
    sheet.onRuntime({ ...sheet.runtime, effortLevel: 'low' })
    const runtimeRequestId = wire.at(-1).runtimeRequestId
    assert.match(runtimeRequestId, /^[A-Za-z0-9._:-]{1,128}$/)
    assert.deepEqual(wire.at(-1), { cseq: 1, type: 'set_runtime_config', ...selected, preserveProvider: true, runtimeRequestId })
    socket.receive({ seq: 4, type: 'runtime_config_applied', providerId: 'paid', modelId: 'other', requestedConfig: selected })
    await settle()
    assert.equal(box().runtime.providerId, 'old')
    assert.equal(box().onSend(), false)
    assert.equal(messages().length, 0)
    check('keep this')
    page.dispose()
  `)
})

test.each([
  'unknown', 'missing', 'corrected', 'snapshot', 'account', 'main-free', 'dedicated-oauth',
  'delisted', 'ordinary', 'ordinary-lan', 'ordinary-corrected', 'official',
])('legacy summary checks the provider before sending (%s)', source => {
  phoneScreen(nativeChat + `
    navigation.push({ params: { id: 'legacy', host: host.id } })
    page.dispose()
  ` + commandChat + `
    const source = ${JSON.stringify(source)}
    const providerId = source === 'unknown' ? undefined : source === 'official' ? null : 'saved'
    const ordinary = source.startsWith('ordinary')
    const account = ['account', 'main-free', 'dedicated-oauth'].includes(source)
    const ready = ordinary || source === 'official' || account
    client.get = async path => {
      if (path === '/api/providers') {
        const providers = source === 'ordinary-lan' ? [{ id: 'saved', apiKey: 'fixture' }]
          : ordinary ? [{ id: 'saved', hasApiKey: true }]
          : account || ['corrected', 'delisted'].includes(source) ? [{ id: 'saved', hasModelCatalog: true,
              ...(account && source !== 'account' && { accountRoute: source }) }] : []
        return { activeId: 'paid', providers }
      }
      if (path === '/api/models/catalog?provider=saved') return { hasAuth: true, models: source === 'delisted' ? [] : [{ id: 'shared' }] }
      return { id: route.id, runtimeModelId: 'shared', runtimeProviderId: providerId }
    }
  ` + connectSocket + `
    box().onDraft('legacy')
    if (source.endsWith('corrected') || source === 'snapshot' || source === 'unknown') {
      const send = box().onSend
      socket.receive({ seq: 4, type: 'runtime_config_applied', providerId: source === 'unknown' ? null : 'paid', modelId: 'shared',
        ...(source.endsWith('corrected') && { requestedConfig: { providerId: 'saved', modelId: 'shared' } }) })
      if (source === 'corrected') assert.equal(send(), false)
      await settle()
    }
    if (account) {
      const config = wire.find(frame => frame.type === 'set_runtime_config')
      assert.equal(config?.preserveProvider, true)
      assert.match(config.runtimeRequestId, /^[A-Za-z0-9._:-]{1,128}$/)
      assert.equal(box().onSend(), false)
      check('legacy')
      socket.receive({ seq: 4, type: 'runtime_config_applied', providerId, modelId: 'shared' })
      await settle()
      assert.equal(box().onSend(), false)
      assert.equal(messages().length, 0)
      check('legacy')
      socket.receive({ seq: 5, type: 'runtime_config_applied', providerId, modelId: 'shared',
        runtimeRequestId: config.runtimeRequestId })
      await settle()
      assert.equal(messages().length, 0)
      check('legacy')
    }
    assert.equal(view(RunSheet).runtime?.providerId, source === 'ordinary-corrected' ? 'paid' : providerId)
    assert.equal(box().onSend(), ready)
    if (!ready) {
      check('legacy')
      view(RunSheet).onRuntime({ providerId: null, modelId: 'shared' })
      socket.receive({ seq: 5, type: 'runtime_config_applied', providerId: null, modelId: 'shared' })
      await settle()
      assert.equal(messages().length, 0)
      assert.equal(box().onSend(), true)
    }
    assert.equal(messages().length, 1)
    assert.equal(messages()[0].content, 'legacy')
    if (account) {
      assert.equal(messages()[0].runtimeRequestId, wire.find(frame => frame.type === 'set_runtime_config').runtimeRequestId)
      assert.ok(!('editRevision' in messages()[0]))
    }
    check('')
    page.dispose()
  `)
})

const legacyPairedChat = nativeChat + `
  host.auth = 'remote'
  host.url = 'https://fixture.invalid'
  route.legacy = true
  const row = { id: 'mine', name: '自配', presetId: 'custom', hasApiKey: true, baseUrl: 'https://other.invalid' }
  route.providers = { activeId: row.id, providers: [row, { ...row, id: 'other' }] }
  route.catalog = { provider: { id: row.id }, models: [{ id: 'model', name: 'Model' }] }
  const selected = { providerId: row.id, modelId: 'model', effortLevel: 'high' }
  const notice = () => find(box().above, 'InlineError')?.props.text ?? ''
`

test('a legacy paired SiHub default leaves the original task editable before session creation', () => {
  phoneScreen(legacyPairedChat + `
    row.baseUrl = 'https://api.echoflowai.cc'
    box().onDraft('draft')
    box().onAttachments([file])
    await tick()
    box().onSend()
    await tick()
    assert.match(view('InlineError').text, /升级电脑.*核对.*来源/)
    assert.equal(reads.length + creates.length, 0)
    route.providers.activeId = 'other'
    route.catalog.provider.id = 'other'
    client = connection()
    page.render()
    await tick()
    box().onSend()
    assert.equal(reads.length + creates.length, 0)
    check('draft', [file])
    view(RunSheet).onRuntime({ ...selected, providerId: 'other' }, route.catalog.models[0], true)
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    assert.equal(creates.length, 1)
    page.dispose()
  `)
})

test('a legacy paired first task keeps its draft when the same row moves to SiHub during creation', () => {
  phoneScreen(legacyPairedChat + `
    box().onDraft('keep')
    box().onAttachments([file])
    await tick()
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    row.baseUrl = 'https://api.echoflowai.cc'
    creates[0].resolve({ sessionId: 'created', workDir: '/project' })
    await tick()
    page.dispose()
  ` + connectedChat + `
    socket.receive({ seq: 4, type: 'runtime_config_applied', ...selected })
    await settle()
    assert.equal(messages().length, 0)
    assert.ok(!wire.some(frame => frame.type === 'set_runtime_config'))
    assert.match(notice(), /升级电脑.*核对.*来源/)
    assert.equal(box().onSend(), false)
    check('keep', [file])
    const other = { ...selected, providerId: 'other' }
    view(RunSheet).onRuntime(other, route.catalog.models[0], true)
    socket.receive({ seq: 5, type: 'runtime_config_applied', ...other })
    await settle()
    assert.equal(messages().length, 0)
    assert.doesNotMatch(notice(), /升级电脑/)
    assert.equal(box().onSend(), true)
    assert.equal(messages().length, 1)
    page.dispose()
  `)
})

test('resuming a legacy paired selection rechecks the public row even after a matching receipt', () => {
  phoneScreen(legacyPairedChat + `
    navigation.push({ params: { id: 'resume', host: host.id } })
    page.dispose()
  ` + connectedChat + `
    view(RunSheet).onRuntime(selected, route.catalog.models[0], true)
    socket.receive({ seq: 4, type: 'runtime_config_applied', ...selected })
    await settle()
    box().onDraft('keep')
    const send = box().onSend
    listeners.get('change')('background')
    row.baseUrl = 'https://expapi.echoflowai.cc'
    listeners.get('change')('active')
    await settle()
    socket.onopen()
    socket.receive({ type: 'stream_attached', epoch: 'phone', cack: 1, resumed: true, next: 5, last: 4 })
    assert.equal(send(), false)
    await settle()
    assert.equal(box().onSend(), false)
    assert.match(notice(), /升级电脑.*核对.*来源/)
    assert.equal(messages().length, 0)
    check('keep')
    page.dispose()
  `)
})

test('a lost command waits for the paired row before stream replay and returns to the composer on a SiHub switch', () => {
  phoneScreen(legacyPairedChat + `
    navigation.push({ params: { id: 'resume', host: host.id } })
    page.dispose()
  ` + commandChat + `
    const get = client.get
    let lists = 0
    client.get = async (path, options) => {
      if (path.endsWith('/summary')) return { id: route.id, runtimeProviderId: row.id, runtimeModelId: 'model' }
      if (path === '/api/providers') lists++
      return get(path, options)
    }
  ` + connectSocket + `
    box().onDraft('return this')
    box().onAttachments([file])
    assert.equal(box().onSend(), true)
    assert.equal(messages()[0].cseq, 1)
    listeners.get('change')('background')
    row.baseUrl = 'https://api.echoflowai.cc'
    listeners.get('change')('active')
    await settle()
    socket.onopen()
    socket.receive({ type: 'stream_attached', epoch: 'phone', cack: 0, resumed: true, next: 4, last: 3 })
    await settle()
    assert.equal(messages().length, 1)
    assert.equal(lists, 2)
    assert.match(notice(), /升级电脑.*核对.*来源/)
    check('return this', [file])
    page.dispose()
  `)
})

const pairedSession = legacyPairedChat + `
  navigation.push({ params: { id: 'paired', host: host.id } })
  page.dispose()
` + commandChat + `
  let summary = { id: route.id, runtimeProviderId: row.id, runtimeModelId: selected.modelId }
  let lists = 0, readList = () => structuredClone(route.providers)
  const get = client.get
  client.get = async (path, options) => {
    if (path.endsWith('/summary')) return summary
    if (path !== '/api/providers') return get(path, options)
    lists++
    return readList(options.signal)
  }
  const fail = () => { throw new ApiError('offline', 503, 'UNAVAILABLE') }
  const resume = async (cack, last, until = last) => {
    listeners.get('change')('background')
    listeners.get('change')('active')
    await settle()
    socket.onopen()
    socket.receive({ type: 'stream_attached', epoch: 'phone', cack, resumed: true, next: last + 1, last: until })
    await settle()
  }
  const finish = async seq => {
    socket.receive({ seq, type: 'message_complete', usage: { input_tokens: 2, output_tokens: 1 } })
    await settle()
  }
  const queueDraft = async seq => {
    socket.receive({ seq, type: 'status', state: 'thinking' })
    await settle()
    box().onDraft('queued')
    box().onAttachments([file])
    assert.equal(box().onSend(), true)
    await settle()
    assert.equal(messages().length, 0)
  }
`

const scannedLan = legacyPairedChat + `
  host.auth = 'lan'
  host.url = 'http://192.168.1.50:3456'
  row.apiKey = ''
`

test.each(['default', 'creation', 'third-party'])('a scanned LAN projection checks the source before first delivery (%s)', change => {
  const start = scannedLan + `
    const change = ${JSON.stringify(change)}
    if (change === 'default') row.baseUrl = 'https://api.echoflowai.cc'
    box().onDraft('lan')
    box().onAttachments([file])
    await tick()
    box().onSend()
  `
  if (change === 'default') {
    phoneScreen(start + `
      await tick()
      assert.equal(reads.length + creates.length, 0)
      assert.match(view('InlineError').text, /升级电脑/)
      check('lan', [file])
      page.dispose()
    `)
    return
  }
  phoneScreen(start + `
    reads[0].resolve(repo)
    await tick()
    if (change === 'creation') row.baseUrl = 'https://expapi.echoflowai.cc'
    creates[0].resolve({ sessionId: 'created', workDir: '/project' })
    await tick()
    page.dispose()
  ` + connectedChat + `
    await settle()
    const ordinary = change === 'third-party'
    assert.equal(wire.some(frame => frame.type === 'set_runtime_config'), ordinary)
    socket.receive({ seq: 4, type: 'runtime_config_applied', ...selected })
    await settle()
    assert.equal(messages().length, ordinary ? 1 : 0)
    if (ordinary) check('')
    else {
      assert.match(notice(), /升级电脑/)
      assert.equal(box().onSend(), false)
      check('lan', [file])
    }
    page.dispose()
  `)
})

test.each(['implicit', 'queue'])('a scanned LAN projection checks the active and queued source (%s)', when => {
  phoneScreen(pairedSession + `
    host.auth = 'lan'
    host.url = 'http://192.168.1.50:3456'
    row.apiKey = ''
    const queued = ${when === 'queue'}
    if (!queued) {
      summary = { id: route.id }
      row.baseUrl = 'https://api.echoflowai.cc'
    }
  ` + connectSocket + `
    if (queued) {
      await queueDraft(4)
      row.baseUrl = 'https://expapi.echoflowai.cc'
      await finish(5)
      await settle()
    } else {
      box().onDraft('queued')
      box().onAttachments([file])
    }
    assert.equal(box().onSend(), false)
    assert.equal(messages().length, 0)
    assert.match(notice(), /升级电脑/)
    check('queued', [file])
    page.dispose()
  `)
})

test.each(['same', 'changed', 'SiHub'])('a cold scanned LAN provider-only restore uses one directory (%s)', change => {
  phoneScreen(pairedSession + `
    host.auth = 'lan'
    host.url = 'http://192.168.1.50:3456'
    summary = { id: route.id, runtimeProviderId: row.id }
    for (const provider of route.providers.providers) provider.apiKey = ''
    const change = ${JSON.stringify(change)}
    if (change === 'changed') route.providers.activeId = 'other'
    if (change === 'SiHub') row.baseUrl = 'https://api.echoflowai.cc'
    readList = () => lists === 1 ? structuredClone(route.providers) : fail()
  ` + connectSocket + `
    await settle()
    box().onDraft('restored')
    box().onAttachments([file])
    const same = change === 'same'
    assert.deepEqual([box().onSend(), lists], [same, 1])
    assert.equal(messages().length, same ? 1 : 0)
    if (same) {
      assert.equal(messages()[0].attachments.length, 1)
      check('')
    } else check('restored', [file])
    if (change === 'SiHub') assert.match(notice(), /升级电脑/)
    page.dispose()
  `)
})

test.each(['legacy', 'modern'])('a provider-only record follows the actual host selection rules (%s)', version => {
  phoneScreen(pairedSession + `
    const modern = ${version === 'modern'}
    route.runtimeRequestIds = modern
    route.legacy = !modern
    summary = { id: route.id, runtimeProviderId: 'other' }
    row.baseUrl = 'https://api.echoflowai.cc'
    if (modern) row.accountRoute = 'main-key'
    await settle()
    assert.equal(box().disabled, true)
    assert.equal(lists, 0)
  ` + connectSocket + `
    if (modern) {
      socket.receive({ seq: 4, type: 'runtime_config_applied', ...selected, providerId: 'other', configVersion: 0 })
      await settle()
    }
    box().onDraft('restored')
    box().onAttachments([file])
    assert.equal(box().onSend(), modern)
    assert.equal(messages().length, modern ? 1 : 0)
    if (modern) assert.equal(messages()[0].attachments.length, 1)
    else {
      assert.match(notice(), /升级电脑/)
      check('restored', [file])
    }
    page.dispose()
  `)
})

test.each(['legacy', 'modern'])('manual first delivery needs a selection receipt after suspension (%s)', version => {
  phoneScreen(legacyPairedChat + `
    const modern = ${version === 'modern'}
    route.runtimeRequestIds = modern
    route.legacy = !modern
    row.baseUrl = 'https://api.echoflowai.cc'
    if (modern) row.accountRoute = 'main-key'
    const wanted = { ...selected, providerId: 'other' }
    const revision = modern ? 'rev1' : undefined
    route.providers.providers[1].editRevision = revision
    box().onDraft('first')
    box().onAttachments([file])
    await tick()
    view(RunSheet).onRuntime(wanted, route.catalog.models[0], true, revision)
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    creates[0].resolve({ sessionId: 'created', workDir: '/project' })
    await tick()
    assert.deepEqual(peekPendingTask(host.id, 'created').runtime, wanted)
    page.dispose()
  ` + commandChat + `
    const get = client.get
    let release
    const waiting = new Promise(done => { release = done })
    client.get = async (path, options) => {
      if (path.endsWith('/summary')) await waiting
      return get(path, options)
    }
  ` + connectSocket + `
    listeners.get('change')('background')
    listeners.get('change')('active')
    await settle()
    socket.onopen()
    socket.receive({ type: 'stream_attached', epoch: 'phone', cack: 0, resumed: true, next: 4, last: 3 })
    release()
    await settle()
    await settle()
    assert.equal(wire.some(frame => frame.type === 'set_runtime_config'), false)
    assert.equal(box().onSend(), false)
    check('first', [file])
    socket.receive({ seq: 4, type: 'runtime_config_applied', ...wanted })
    await settle()
    assert.equal(box().onSend(), false)
    view(RunSheet).onRuntime(wanted, route.catalog.models[0], true, revision)
    assert.equal(wire.at(-1).providerId, 'other')
    socket.receive({ seq: 5, type: 'runtime_config_applied', ...wanted })
    await settle()
    assert.equal(messages().length, 0)
    assert.equal(box().onSend(), true)
    assert.deepEqual(messages().map(m => m.content), ['first'])
    assert.equal(messages()[0].attachments.length, 1)
    socket.receive({ seq: 6, type: 'status', state: 'thinking', clientMessageId: messages()[0].clientMessageId, stopTurnId: 'turn' })
    socket.receive({ seq: 7, type: 'user_message_replay', content: 'first', messageUuid: 'turn' })
    socket.receive({ seq: 8, type: 'message_complete', usage: { input_tokens: 1, output_tokens: 1 } })
    await settle()
    box().onDraft('next')
    assert.equal(box().onSend(), true)
    assert.deepEqual(messages().map(m => m.content), ['first', 'next'])
    page.dispose()
  `)
})

test.each(['queue', 'replay', 'repeat'])('a legacy summary keeps its model until the first live snapshot (%s)', action => {
  phoneScreen(pairedSession + `
    summary.effortLevel = selected.effortLevel
  ` + connectSocket + `
    const action = ${JSON.stringify(action)}
    const replay = action === 'replay'
    if (replay) {
      box().onDraft('queued')
      box().onAttachments([file])
      assert.equal(box().onSend(), true)
      await resume(0, 3, 4)
    } else await queueDraft(4)
    socket.receive({ seq: replay ? 4 : 5, type: 'runtime_config_applied', ...selected,
      modelId: action === 'repeat' ? selected.modelId : 'other' })
    if (!replay) await finish(6)
    await settle()
    assert.equal(messages().length, action === 'queue' ? 0 : 1)
    if (action === 'repeat') check('')
    else check('queued', [file])
    page.dispose()
  `)
})

const versionedSession = pairedSession + `
  route.legacy = false
  route.runtimeRequestIds = true
  for (const provider of route.providers.providers) Object.assign(provider, {
    hasModelCatalog: false, editRevision: 'rev1', models: { main: 'model' },
  })
  const configs = () => wire.filter(frame => frame.type === 'set_runtime_config')
  const applied = (seq, configVersion, providerId = 'mine', runtimeRequestId) => socket.receive({
    seq, type: 'runtime_config_applied', ...selected, configVersion, providerId, runtimeRequestId,
  })
`

const peerSwitch = versionedSession + `
  const other = route.providers.providers[1]
  other.editRevision = 'rev2'
` + connectSocket + `
  applied(4, 1)
  await settle()
`

test.each(['replay', 'replay rotated', 'accepted', 'queued', 'rotated', 'deleted'])('a peer switch before input binds the live provider revision (%s)', change => {
  phoneScreen(peerSwitch + `
    const change = ${JSON.stringify(change)}
    applied(5, 2, other.id)
    await settle()
    const before = lists
    const direct = change.startsWith('replay') || change === 'accepted'
    if (direct) {
      box().onDraft('queued')
      box().onAttachments([file])
      assert.equal(box().onSend(), true)
      assert.equal(messages().length, 1)
    } else await queueDraft(6)
    if (change.endsWith('rotated') || change === 'accepted') other.editRevision = 'rev3'
    if (change === 'deleted') route.providers.providers.pop()
    if (direct) await resume(change === 'accepted' ? 1 : 0, 5)
    else {
      await resume(0, 6, 7)
      await finish(7)
    }
    await settle()
    assert.equal(configs().length, 0)
    if (change.endsWith('rotated') || change === 'deleted') {
      assert.equal(messages().length, direct ? 1 : 0)
      check('queued', [file])
    } else {
      assert.equal(messages().length, change === 'replay' ? 2 : 1)
      if (change === 'replay') assert.deepEqual(messages()[0], messages()[1])
      assert.equal(messages()[0].attachments.length, 1)
      check('')
    }
    assert.equal(lists, before + 1)
    page.dispose()
  `)
})

test('a peer cannot use a newly bound account through an earlier ordinary directory', () => {
  phoneScreen(peerSwitch + `
    other.accountRoute = 'main-key'
    other.editRevision = 'rev3'
    applied(5, 2, other.id)
    await settle()
    box().onDraft('next')
    box().onAttachments([file])
    assert.equal(box().onSend(), false)
    assert.equal(messages().length, 0)
    assert.equal(configs().length, 0)
    check('next', [file])
    page.dispose()
  `)
})

test('a peer switch after a completed local selection uses the new row in the run sheet', () => {
  phoneScreen(versionedSession + connectSocket + `
    view(RunSheet).onRuntime(selected, route.catalog.models[0], true, row.editRevision)
    applied(4, 1)
    await settle()
    box().onDraft('first')
    assert.equal(box().onSend(), true)
    socket.receive({ type: 'command_ack', cseq: 2 })
    socket.receive({ seq: 5, type: 'user_message_replay', content: 'first' })
    await finish(6)
    route.providers.providers[1].editRevision = 'rev2'
    applied(7, 2, 'other')
    await settle()
    assert.equal(view(RunSheet).runtime.providerId, 'other')
    assert.equal(view(RunSheet).editRevision, 'rev2')
    box().onDraft('next')
    assert.equal(box().onSend(), true)
    assert.deepEqual(messages().map(message => message.content), ['first', 'next'])
    page.dispose()
  `)
})

test.each(['repeat', 'version', 'peer', 'effort'])('same socket queue compares the original runtime once (%s)', change => {
  phoneScreen(versionedSession + connectSocket + `
    const change = ${JSON.stringify(change)}
    applied(4, 1)
    await settle()
    await queueDraft(5)
    const before = lists
    socket.receive({ seq: 6, type: 'message_complete', usage: { input_tokens: 2, output_tokens: 1 } })
    page.render()
    const next = {
      ...selected, providerId: change === 'peer' ? 'other' : 'mine',
      configVersion: change === 'version' ? 2 : 1, effortLevel: change === 'effort' ? 'low' : 'high',
    }
    for (const seq of [7, 8]) socket.receive({ seq, type: 'runtime_config_applied', ...next })
    await settle()
    assert.equal(lists, before)
    assert.equal(configs().length, 0)
    if (change === 'repeat') {
      assert.deepEqual(messages().map(frame => frame.content), ['queued'])
      assert.equal(messages()[0].attachments.length, 1)
      check('')
    } else {
      assert.equal(messages().length, 0)
      check('queued', [file])
    }
    page.dispose()
  `)
})

test('a fresh stream cannot inherit a queued selection from an expired stream', () => {
  phoneScreen(versionedSession + connectSocket + `
    applied(4, 1)
    await settle()
    await queueDraft(5)
    listeners.get('change')('background')
    listeners.get('change')('active')
    await settle()
    socket.onopen()
    socket.receive({ type: 'stream_attached', epoch: 'new', resumed: false, next: 1, last: 0, cack: 0 })
    await settle()
    socket.onopen()
    socket.receive({ type: 'stream_attached', epoch: 'new', resumed: false, next: 1, last: 0, cack: 0 })
    socket.receive({ seq: 1, type: 'connected', sessionId: route.id, inputAttemptIds: true, runtimeRequestIds: true })
    socket.receive({ seq: 2, type: 'permission_requests_snapshot', toolRequestIds: [], computerUseRequestIds: [], turnActive: false })
    applied(3, 1)
    socket.receive({ seq: 4, type: 'session_state', turnState: 'idle', activeBackgroundTaskIds: [] })
    await settle()
    await settle()
    assert.equal(box().disabled, false)
    assert.equal(messages().length, 0)
    check('queued', [file])
    page.dispose()
  `)
})

test.each([
  'picked', 'queued', 'replay', 'same', 'version', 'revision', 'replay revision', 'model', 'unknown', 'replay offline',
])('resumed ordinary input stays with its confirmed source (%s)', change => {
  phoneScreen(versionedSession + `
    const change = ${JSON.stringify(change)}
    const picked = change === 'picked'
    const replay = change.startsWith('replay') || change === 'same'
    if (picked) summary = { id: route.id }
  ` + connectSocket + `
    if (picked) view(RunSheet).onRuntime(selected, route.catalog.models[0], true, 'rev1')
    applied(4, change === 'unknown' ? undefined : 1)
    await settle()
    if (replay) {
      box().onDraft('queued')
      box().onAttachments([file])
      assert.equal(box().onSend(), true)
    } else await queueDraft(5)
    if (change.endsWith('revision')) row.editRevision = 'rev2'
    if (change === 'replay offline') readList = fail
    await resume(picked ? 1 : 0, replay ? 4 : 5, replay ? 5 : 7)
    if (!replay) await finish(6)
    const switched = change === 'queued' || change === 'replay'
    if (change === 'model') socket.receive({ seq: 7, type: 'runtime_config_applied', ...selected, modelId: 'other', configVersion: 1 })
    else if (change === 'unknown') applied(7, undefined)
    else applied(replay ? 5 : 7, switched || change === 'version' ? 2 : 1, switched ? 'other' : 'mine')
    await settle()
    await settle()
    assert.equal(box().disabled, false)
    if (picked || change === 'same') {
      assert.deepEqual(messages().map(frame => frame.content), picked ? ['queued'] : ['queued', 'queued'])
      if (replay) assert.deepEqual(messages()[0], messages()[1])
      assert.equal(messages()[0].attachments.length, 1)
      check('')
    } else {
      assert.equal(messages().length, replay ? 1 : 0)
      check('queued', [file])
    }
    page.dispose()
  `)
})

test.each(['same', 'peer', 'version', 'revision', 'unknown'])('a restored account cannot release a different version of the queued input (%s)', change => {
  phoneScreen(versionedSession + `
    const change = ${JSON.stringify(change)}
    configured = true
    row.accountRoute = 'main-key'
    route.catalog.hasAuth = true
    summary.effortLevel = selected.effortLevel
  ` + connectSocket + `
    await settle()
    const initial = configs()[0]
    assert.ok(initial.runtimeRequestId)
    applied(4, change === 'unknown' ? undefined : 1, 'mine', initial.runtimeRequestId)
    await settle()
    await queueDraft(5)
    if (change === 'revision') row.editRevision = 'rev2'
    await resume(1, 5, 7)
    await finish(6)
    const version = change === 'unknown' ? undefined : change === 'version' || change === 'peer' ? 2 : 1
    applied(7, version, change === 'peer' ? 'other' : 'mine')
    await settle()
    await settle()
    if (change === 'same') {
      const current = configs()[1]
      assert.notEqual(current.runtimeRequestId, initial.runtimeRequestId)
      applied(8, 1, 'mine', initial.runtimeRequestId)
      await settle()
      assert.equal(messages().length, 0)
      applied(9, 1, 'mine', current.runtimeRequestId)
      applied(10, 1, 'mine', current.runtimeRequestId)
      await settle()
      assert.equal(messages().length, 1)
      assert.equal(messages()[0].runtimeRequestId, current.runtimeRequestId)
      assert.equal(messages()[0].attachments.length, 1)
    } else {
      assert.equal(configs().length, 1)
      assert.equal(messages().length, 0)
      check('queued', [file])
      const revision = row.editRevision
      view(RunSheet).onRuntime(selected, route.catalog.models[0], false, revision)
      const fresh = configs()[1]
      assert.equal(fresh.editRevision, revision)
      applied(8, 3, 'mine', fresh.runtimeRequestId)
      await settle()
      assert.equal(messages().length, 0)
      check('queued', [file])
      assert.equal(box().onSend(), true)
      assert.equal(messages()[0].runtimeRequestId, fresh.runtimeRequestId)
      assert.equal(messages()[0].attachments.length, 1)
    }
    page.dispose()
  `)
})

test.each(['missing', 'offline', 'account', 'switched', 'ordinary'])('legacy paired first delivery verifies the handoff without a saved runtime (%s)', change => {
  phoneScreen(legacyPairedChat + `
    box().onDraft('first')
    box().onAttachments([file])
    await tick()
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    creates[0].resolve({ sessionId: 'created', workDir: '/project' })
    await tick()
    page.dispose()
  ` + commandChat + `
    const change = ${JSON.stringify(change)}
    const get = client.get
    let lists = 0
    client.get = async (path, options) => {
      if (path === '/api/providers') {
        lists++
        if (change === 'offline') throw new ApiError('offline', 503, 'UNAVAILABLE')
      }
      return get(path, options)
    }
    if (change === 'missing') route.providers.providers.shift()
    if (change === 'account') row.accountRoute = 'dedicated-key'
  ` + connectSocket + `
    await settle()
    const configs = wire.filter(frame => frame.type === 'set_runtime_config')
    if (change === 'switched') row.baseUrl = 'https://expapi.echoflowai.cc'
    socket.receive({ seq: 4, type: 'runtime_config_applied', ...selected })
    await settle()
    await settle()
    if (change === 'ordinary') {
      assert.equal(configs.length, 1)
      assert.equal(configs[0].runtimeRequestId, undefined)
      assert.deepEqual(messages().map(frame => frame.content), ['first'])
      assert.equal(messages()[0].attachments.length, 1)
      check('')
    } else if (change === 'switched') {
      assert.equal(messages().length, 0)
      assert.match(notice(), /升级电脑/)
      check('first', [file])
    } else {
      assert.equal(messages().length, 0)
      assert.equal(configs.length, 0)
      assert.equal(lists, 1)
      assert.match(notice(), /重新选择/)
      assert.equal(box().onSend(), false)
      check('first', [file])
    }
    page.dispose()
  `)
})

test.each(['main', 'dedicated', 'offline', 'other', 'official', 'cdn', 'lan', 'modern', 'versioned'])('a queued paired message stays on its original provider (%s)', change => {
  phoneScreen(pairedSession + `
    const change = ${JSON.stringify(change)}
    if (change === 'lan') {
      host.auth = 'lan'
      host.url = 'http://127.0.0.1:3456'
    }
    if (change === 'modern') {
      route.legacy = false
      route.runtimeRequestIds = true
      row.hasModelCatalog = false
    }
    if (change === 'versioned') row.editRevision = 'v2'
    if (change === 'cdn') row.baseUrl = 'https://cdn.echoflowai.cc'
  ` + connectSocket + `
    await queueDraft(4)
    box().onDraft('later')
    const corrected = change === 'other' || change === 'official'
    if (change === 'offline') readList = fail
    else if (corrected) socket.receive({ seq: 5, type: 'runtime_config_applied', ...selected, providerId: change === 'other' ? 'other' : null })
    else if (change !== 'cdn') row.baseUrl = change === 'dedicated' ? 'https://expapi.echoflowai.cc' : 'https://api.echoflowai.cc'
    await finish(corrected ? 6 : 5)
    await settle()
    if (['cdn', 'lan', 'modern', 'versioned'].includes(change)) {
      assert.deepEqual(messages().map(frame => frame.content), ['queued'])
      assert.equal(messages()[0].attachments.length, 1)
      assert.equal(lists, change === 'cdn' ? 2 : 1)
      check('later')
    } else {
      assert.equal(messages().length, 0)
      check('queued\\n\\nlater', [file])
      if (change === 'offline') assert.equal(box().onSend(), false)
      if (change === 'main' || change === 'dedicated') assert.match(notice(), /升级电脑/)
    }
    page.dispose()
  `)
})

test.each(['offline', 'same', 'running', 'changed while running'])('a picked ordinary provider resumes with a queued draft (%s)', change => {
  phoneScreen(pairedSession + `
    summary = { id: route.id }
  ` + connectSocket + `
    view(RunSheet).onRuntime(selected, route.catalog.models[0], true)
    socket.receive({ seq: 4, type: 'runtime_config_applied', ...selected })
    await settle()
    await queueDraft(5)
    const before = lists
    const change = ${JSON.stringify(change)}
    if (change === 'offline') readList = fail
    await resume(1, 5, change.endsWith('running') ? 5 : 6)
    if (change === 'changed while running') row.baseUrl = 'https://api.echoflowai.cc'
    await finish(6)
    await settle()
    assert.equal(lists, before + 1)
    if (change === 'offline' || change === 'changed while running') {
      assert.equal(messages().length, 0)
      check('queued', [file])
      assert.equal(box().onSend(), false)
      row.baseUrl = 'https://other.invalid'
      readList = () => route.providers
      view(RunSheet).onRuntime(selected, route.catalog.models[0], true)
      socket.receive({ seq: 7, type: 'runtime_config_applied', ...selected })
      await settle()
      assert.equal(box().onSend(), true)
    }
    assert.deepEqual(messages().map(frame => frame.content), ['queued'])
    assert.equal(messages()[0].attachments.length, 1)
    check('')
    page.dispose()
  `)
})

test.each(['offline', 'other', 'ordinary', 'accepted'])('paired replay keeps the original route and receipt (%s)', change => {
  phoneScreen(pairedSession + connectSocket + `
    const change = ${JSON.stringify(change)}
    box().onDraft('original')
    box().onAttachments([file])
    assert.equal(box().onSend(), true)
    box().onDraft('later')
    if (change === 'offline' || change === 'accepted') readList = fail
    await resume(change === 'accepted' ? 1 : 0, 3, change === 'other' ? 4 : 3)
    if (change === 'other') {
      socket.receive({ seq: 4, type: 'runtime_config_applied', ...selected, providerId: 'other' })
      await settle()
    }
    if (change === 'ordinary') {
      assert.deepEqual(messages(), [messages()[0], messages()[0]])
      assert.equal(lists, 2)
      await resume(1, 3)
      assert.equal(messages().length, 2)
      assert.equal(lists, 3)
      check('later')
    } else {
      assert.equal(messages().length, 1)
      assert.equal(lists, 2)
      if (change === 'accepted') check('later')
      else check('original\\n\\nlater', [file])
    }
    page.dispose()
  `)
})

test.each(['guide', 'manual', 'ordinary guide'])('a paired queue also checks its source on explicit delivery (%s)', action => {
  phoneScreen(pairedSession + connectSocket + `
    await queueDraft(4)
    const guide = ${action.endsWith('guide')}
    if (!guide) {
      socket.receive({ seq: 5, type: 'error', code: 'USER_TURN_FAILED', message: 'failed' })
      await settle()
    }
    const ordinary = ${action === 'ordinary guide'}
    if (!ordinary) row.baseUrl = 'https://expapi.echoflowai.cc'
    const queued = find(box().above, require('./src/ui/chat/QueuedMessages').QueuedMessages).props
    assert.ok(guide ? queued.guiding && !queued.guideDisabled : queued.paused)
    const deliver = guide ? queued.onGuide : queued.onSendNow
    deliver(queued.items[0].id)
    deliver(queued.items[0].id)
    await settle()
    await settle()
    assert.deepEqual(messages().map(frame => frame.content), ordinary ? ['queued'] : [])
    assert.equal(lists, 2)
    if (ordinary) check('')
    else check('queued', [file])
    page.dispose()
  `)
})

test.each(['missing', 'account'])('a live paired provider cannot borrow the saved ordinary row (%s)', change => {
  phoneScreen(pairedSession + connectSocket + `
    if (${change === 'missing'}) route.providers.providers.pop()
    else route.providers.providers[1].accountRoute = 'main-key'
    socket.receive({ seq: 4, type: 'runtime_config_applied', ...selected, providerId: 'other' })
    await settle()
    box().onDraft('keep')
    assert.equal(box().onSend(), false)
    assert.equal(messages().length, 0)
    check('keep')
    page.dispose()
  `)
})

test('a picked paired provider can send twice and resume once without checking each immediate send', () => {
  phoneScreen(pairedSession + connectSocket + `
    const other = { ...selected, providerId: 'other' }
    view(RunSheet).onRuntime(other, route.catalog.models[0], true)
    socket.receive({ seq: 4, type: 'runtime_config_applied', ...other })
    await settle()
    const before = lists
    box().onDraft('first')
    const send = box().onSend
    assert.equal(send(), true)
    assert.equal(send(), false)
    socket.receive({ type: 'command_ack', cseq: 2 })
    socket.receive({ seq: 5, type: 'user_message_replay', content: 'first' })
    await finish(6)
    box().onDraft('second')
    assert.equal(box().onSend(), true)
    assert.equal(lists, before)
    await resume(2, 6)
    assert.deepEqual(messages().map(frame => [frame.cseq, frame.content]), [[2, 'first'], [3, 'second'], [3, 'second']])
    assert.equal(lists, before + 1)
    check('')
    page.dispose()
  `)
})

test.each(['main', 'offline', 'ordinary', 'changed', 'official'])('a legacy paired session preserves its implicit or official source (%s)', change => {
  phoneScreen(pairedSession + `
    const change = ${JSON.stringify(change)}
    summary = change === 'official' ? { ...summary, runtimeProviderId: null } : { id: route.id, messageCount: 0 }
    if (change === 'main') row.baseUrl = 'https://api.echoflowai.cc'
    if (change === 'offline') readList = fail
  ` + connectSocket + `
    box().onDraft('original')
    box().onAttachments([file])
    if (change === 'main' || change === 'offline') {
      assert.equal(box().onSend(), false)
      assert.equal(messages().length, 0)
      check('original', [file])
    } else {
      assert.equal(box().onSend(), true)
      if (change === 'changed') route.providers.activeId = 'other'
      if (change === 'official') {
        await resume(0, 3, 4)
        socket.receive({ seq: 4, type: 'runtime_config_applied', ...selected })
        await settle()
      } else await resume(0, 3)
      if (change === 'ordinary') {
        assert.deepEqual(messages().map(frame => frame.cseq), [1, 1])
        check('')
      } else {
        assert.equal(messages().length, 1)
        check('original', [file])
      }
      assert.equal(lists, change === 'official' ? 1 : 2)
    }
    page.dispose()
  `)
})

test('a withdrawn paired queue cannot be consumed by a late directory reply', () => {
  phoneScreen(pairedSession + connectSocket + `
    await queueDraft(4)
    const queued = find(box().above, require('./src/ui/chat/QueuedMessages').QueuedMessages).props
    let resolve
    readList = () => new Promise(done => { resolve = done })
    await finish(5)
    assert.equal(messages().length, 0)
    queued.onWithdraw(queued.items[0].id)
    resolve(route.providers)
    await settle()
    assert.equal(messages().length, 0)
    assert.equal(lists, 2)
    check('queued', [file])
    page.dispose()
  `)
})

test('a restored selection keeps the draft across a client change and ignores the previous send callback', () => {
  phoneScreen(nativeChat + `
    navigation.push({ params: { id: 'restored', host: host.id } })
    page.dispose()
  ` + connectedChat + `
    box().onDraft('original')
    const send = box().onSend
    const sheet = view(RunSheet)
    const selection = { providerId: 'saved', modelId: 'shared' }
    const late = socket.onmessage
    sheet.onRuntime(selection)
    client = { ...client, host: { ...host, url: 'http://127.0.0.1:1234' } }
  ` + connectSocket + `
    late({ data: JSON.stringify({ seq: 4, type: 'runtime_config_applied', ...selection }) })
    sheet.onRuntime(selection)
    await settle()
    assert.equal(send(), false)
    assert.equal(wire.filter(frame => frame.type === 'set_runtime_config').length, 1)
    assert.equal(messages().length, 0)
    check('original')
    page.dispose()
  `)
})

const sendFirstText = nativeChat + `
  box().onDraft('继续')
  await tick()
  box().onSend()
  reads[0].resolve(repo)
  await tick()
  creates[0].resolve({ sessionId: 'created', workDir: '/project' })
  await tick()
  const task = peekPendingTask(host.id, 'created')
  assert.ok(task)
  page.dispose()
` + connectedChat + `
  socket.receive({ seq: 4, type: 'runtime_config_applied', ...task.runtime })
  await settle()
  assert.equal(messages().length, 1)
  const { clientMessageId } = messages()[0]
  assert.ok(clientMessageId)
  check('')
`

const reopenFirst = `
  navigation.push({ params: { id: 'created', host: 'h' } })
  page.dispose()
` + connectedChat + `
  assert.equal(creates.length + recoveries.length + messages().length, 0)
  assert.ok(!wire.some(frame => frame.type === 'set_runtime_config'))
`

test.each(['legacy', 'other sender', 'other message'])('cold native first text survives identical history from another device (%s)', scenario => {
  coldScreens(`const scenario = ${JSON.stringify(scenario)}; route.legacy = scenario === 'legacy'\n` + sendFirstText + `
    if (scenario !== 'legacy') socket.receive({
      seq: 5, type: 'status', state: 'thinking',
      clientMessageId: scenario === 'other sender' ? 'other' : clientMessageId,
      stopTurnId: scenario === 'other sender' ? 'desktop' : 'phone',
    })
    await settle()
    assert.equal(await drafts.native(host.id).flush(), true)
    page.dispose()
  `, nativeChat + `
    route.history = [{ id: 'desktop', type: 'user', timestamp: '', content: '继续' }]
  ` + reopenFirst + `
    check('继续')
    assert.match(find(box().above, 'Callout').props.children.join(''), /核对记录/)
    assert.equal(drafts.native(host.id).get('h:created').draft, '继续')
    assert.equal(messages().length, 0)
    page.dispose()
  `)
})

test('cold native first text needs its own complete record or a matching late replay and keeps both senders visible', () => {
  const saved = nativeChat + `
    route.history = [{ id: 'phone', type: 'user', timestamp: '', content: '继续' }]
  `
  coldScreens(sendFirstText + `
    socket.receive({ seq: 5, type: 'status', state: 'thinking', clientMessageId, stopTurnId: 'phone' })
    await settle()
    assert.equal(await drafts.native(host.id).flush(), true)
    page.dispose()
  `, saved + `
    route.historyPage = { historyComplete: true, hasMore: false, nextCursor: null, contentTruncated: true }
  ` + reopenFirst + `
    check('继续')
    page.dispose()
  `, saved + `
    route.history[0].bodyTruncated = true
  ` + reopenFirst + `
    check('继续')
    page.dispose()
  `, nativeChat + `
    route.history = [{ id: 'desktop', type: 'user', timestamp: '', content: '继续' }]
  ` + reopenFirst + `
    check('继续')
    assert.equal(drafts.native(host.id).get('h:created').expectedReplayUuid, 'phone')
    socket.receive({ seq: 4, type: 'user_message_replay', content: '继续' })
    await settle()
    check('继续')
    socket.receive({ seq: 5, type: 'user_message_replay', messageUuid: 'phone', content: '继续' })
    await settle()
    check('')
    const rows = view('FlatList').data.filter(row => row.item?.type === 'user')
    assert.deepEqual(rows.map(row => row.item.sourceMessageId), ['phone', undefined, 'desktop'])
    assert.equal(messages().length, 0)
    assert.equal(drafts.native(host.id).get('h:created'), undefined)
    page.dispose()
  `)
})

test.each(['unconfirmed', 'follow-up'])('a warm chat preserves the right same-text draft after remount (%s)', mode => {
  coldScreens(sendFirstText + `
    page.dispose()
  `, nativeChat + reopenFirst + `
    const followup = ${mode === 'follow-up'}
    assert.equal(box().onSend(), true)
    socket.receive({ seq: 4, type: 'status', state: 'thinking', clientMessageId: messages()[0].clientMessageId, stopTurnId: 'phone' })
    await settle()
    if (followup) box().onDraft('继续')
    check(followup ? '继续' : '')
    page.dispose()
    route.history = [{ id: followup ? 'phone' : 'other', type: 'user', timestamp: '', content: '继续' }]
    page = screen(() => {
      const chatPage = Chat()
      return chatPage.type(chatPage.props)
    })
  ` + connectSocket + `
    assert.equal(messages().length, 1)
    if (followup) assert.equal(drafts.native(host.id).get('h:created'), undefined)
    else assert.equal(drafts.native(host.id).get('h:created').expectedReplayUuid, 'phone')
    check('继续')
    assert.equal(drafts.get('h:created'), '继续')
    page.dispose()
  `)
})

test('a legacy live echo without a bound turn cannot delete the native first draft', () => {
  coldScreens('route.legacy = true\n' + sendFirstText + `
    socket.receive({ seq: 5, type: 'user_message_replay', content: '继续' })
    await settle()
    assert.equal(messages().length, 1)
    assert.equal(drafts.native(host.id).get('h:created')?.draft, '继续')
    page.dispose()
  `, nativeChat + reopenFirst + `
    check('继续')
    page.dispose()
  `)
})

test.each(['no receipt', 'other echo'])('manual native first delivery never resends on resume (%s)', outcome => {
  coldScreens(sendFirstText + `
    page.dispose()
  `, nativeChat + reopenFirst + `
    check('继续')
    assert.ok(box().onSend())
    await settle()
    assert.equal(messages().length, 1)
    listeners.get('change')('background')
    listeners.get('change')('active')
    await settle()
    socket.onopen()
    const other = ${outcome === 'other echo'}
    socket.receive({ type: 'stream_attached', epoch: 'phone', cack: 0, resumed: true, next: 4, last: other ? 4 : 3 })
    if (other) socket.receive({ seq: 4, type: 'user_message_replay', messageUuid: 'desktop', content: '继续' })
    await settle()
    assert.equal(messages().length, 1)
    check('继续')
    assert.equal(drafts.native(host.id).get('h:created').draft, '继续')
    page.dispose()
  `)
})

test('only the original targeted first receipt can settle while a later draft owns the composer', () => {
  coldScreens(sendFirstText + `
    const { parkedComposer } = require('./src/ui/chat/queue')
    box().onDraft('继续')
    box().onAttachments([file])
    const followup = parkedComposer('h:created')
    socket.receive({ seq: 5, type: 'status', state: 'thinking', clientMessageId, stopTurnId: 'phone' })
    socket.receive({ seq: 6, type: 'status', state: 'thinking', clientMessageId, stopTurnId: 'other' })
    socket.receive({ seq: 7, type: 'user_message_replay', messageUuid: 'other', content: '继续' })
    await settle()
    assert.equal(drafts.native(host.id).get('h:created')?.draft, '继续')
    check('继续', [file])
    socket.receive({ seq: 8, type: 'user_message_replay', messageUuid: 'phone', content: '继续' })
    await settle()
    check('继续', [file])
    assert.equal(drafts.native(host.id).get('h:created'), undefined)
    assert.equal(drafts.get('h:created'), '继续')
    assert.equal(parkedComposer('h:created'), followup)
    assert.equal(messages().length, 1)
    page.dispose()
  `)
})

const queueEditedFirst = nativeChat + reopenFirst + `
  const { QueuedMessages } = require('./src/ui/chat/QueuedMessages')
  const queued = () => find(box().above, QueuedMessages)?.props
  check('继续')
  socket.receive({ seq: 4, type: 'status', state: 'thinking', stopTurnId: 'desktop' })
  await settle()
  box().onDraft('校对')
  box().onAttachments([file])
  assert.equal(box().onSend(), true)
  await settle()
  check('')
  assert.equal(queued().items.length, 1)
  assert.equal(messages().length, 0)
  assert.equal(drafts.native(host.id).get('h:created').draft, '校对')
`

test.each(['auto', 'manual', 'guide'])('a queued native first draft settles only its own turn after %s dispatch', mode => {
  coldScreens(sendFirstText + `
    page.dispose()
  `, queueEditedFirst + `
    const mode = ${JSON.stringify(mode)}
    const later = { ...file, id: 'second', data: 'Yg==' }
    box().onDraft('校对')
    box().onAttachments([later])
    if (mode === 'guide') {
      assert.ok(queued().guiding && !queued().guideDisabled)
      queued().onGuide(queued().items[0].id)
    } else {
      socket.receive(mode === 'auto'
        ? { seq: 5, type: 'status', state: 'idle' }
        : { seq: 5, type: 'error', code: 'SEND_FAILED', message: 'stopped' })
      await settle()
      if (mode === 'manual') {
        assert.equal(messages().length, 0)
        const paused = queued()
        assert.ok(paused.paused)
        paused.onSendNow(paused.items[0].id)
        paused.onSendNow(paused.items[0].id)
      }
    }
    await settle()
    check('校对', [later])
    assert.equal(queued(), undefined)
    assert.equal(messages().length, 1)
    const sent = messages()[0]
    assert.ok(sent.clientMessageId)
    assert.equal(sent.content, '校对')
    assert.equal(sent.attachments[0].data, file.data)
    let seq = mode === 'guide' ? 5 : 6
    socket.receive({ seq: seq++, type: 'status', state: 'thinking', clientMessageId: sent.clientMessageId, stopTurnId: 'queued' })
    socket.receive({ seq: seq++, type: 'user_message_replay', messageUuid: 'desktop', content: sent.content })
    await settle()
    assert.equal(drafts.native(host.id).get('h:created').draft, '校对')
    assert.equal(drafts.native(host.id).get('h:created').expectedReplayUuid, 'queued')
    socket.receive({ seq, type: 'user_message_replay', messageUuid: 'queued', content: sent.content })
    await settle()
    check('校对', [later])
    assert.equal(drafts.get('h:created'), '校对')
    assert.deepEqual(require('./src/ui/chat/queue').parkedComposer('h:created').attachments, [later])
    assert.equal(messages().length, 1)
    assert.equal(await drafts.native(host.id).flush(), true)
    assert.equal(drafts.native(host.id).get('h:created'), undefined)
    box().onDraft('')
    box().onAttachments([])
    check('')
    page.dispose()
  `, nativeChat + reopenFirst + `
    check('')
    assert.equal(drafts.native(host.id).get('h:created'), undefined)
    page.dispose()
  `)
})

test('a targeted refusal returns a queued native first draft and retires the rejected turn across restart', () => {
  coldScreens(sendFirstText + `
    page.dispose()
  `, queueEditedFirst + `
    socket.receive({ seq: 5, type: 'status', state: 'idle' })
    await settle()
    assert.equal(messages().length, 1)
    const { clientMessageId } = messages()[0]
    socket.receive({ seq: 6, type: 'status', state: 'thinking', clientMessageId, stopTurnId: 'refused' })
    socket.receive({ seq: 7, type: 'error', code: 'RUNTIME_BUSY', message: 'busy', clientMessageId })
    socket.receive({ seq: 8, type: 'status', state: 'idle' })
    await settle()
    assert.equal(queued(), undefined)
    check('校对', [file])
    assert.equal(drafts.native(host.id).get('h:created').expectedReplayUuid, undefined)
    box().onDraft('校对新稿')
    await settle()
    assert.equal(messages().length, 1)
    assert.equal(await drafts.native(host.id).flush(), true)
    page.dispose()
  `, nativeChat + reopenFirst + `
    check('校对新稿', [file])
    assert.equal(drafts.native(host.id).get('h:created').expectedReplayUuid, undefined)
    page.dispose()
  `)
})

test('cold native attachment-only first task reaches the missing material notice through the ordinary session action', () => {
  coldScreens(nativeChat + `
    box().onAttachments([file])
    await tick()
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    creates[0].resolve({ sessionId: 'created', workDir: '/project' })
    await tick()
    assert.ok(peekPendingTask(host.id, 'created'))
    fs.rmSync(item('h.1'))
    page.dispose()
  `, nativeChat + `
    const { bindWorkspaceSettings, openSession, canOpenSessionInWorkspace } = require('./src/ui/navigation')
    const opened = []
    require('expo-router').router.dismissTo = path => navigation.push(path)
    const release = bindWorkspaceSettings(host.id, assert.fail, { drafts, open: target => opened.push(target) })
    openSession(host.id, 'created')
    assert.deepEqual(opened, [])
    assert.deepEqual(navigation, [{ pathname: '/chat/[id]', params: { host: host.id, id: 'created' } }])
    page.dispose()
  ` + connectedChat + `
    check('')
    assert.match(find(box().above, 'Callout').props.children.join(''), /材料未能恢复/)
    assert.equal(creates.length + recoveries.length + messages().length, 0)
    box().onAttachments([file])
    check('', [file])
    assert.equal(box().onSend(), true)
    await settle()
    assert.equal(messages().length, 1)
    socket.receive({ seq: 4, type: 'status', state: 'thinking', clientMessageId: messages()[0].clientMessageId, stopTurnId: 'picture' })
    socket.receive({ seq: 5, type: 'user_message_replay', content: messages()[0].content, messageUuid: 'picture' })
    await settle()
    assert.equal(drafts.native(host.id).get('h:created'), undefined)
    assert.equal(canOpenSessionInWorkspace(host.id, 'created'), true)
    release()
    page.dispose()
  `)
})

test('cold native first history cannot retire a later edit even when the text is changed back', () => {
  coldScreens(nativeChat + `
    box().onDraft('原文')
    await tick()
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    creates[0].resolve({ sessionId: 'created' })
    await tick()
    page.dispose()
  `, nativeChat + `
    route.history = [{ id: 'old', type: 'user', timestamp: '2026-01-01T00:00:00Z', content: '原文' }]
    route.historyPage = { historyComplete: false, hasMore: false, nextCursor: null, omittedOversizedEntries: 1 }
    navigation.push({ params: { id: 'created', host: 'h' } })
    page.dispose()
  ` + connectedChat + `
    check('原文')
    assert.equal(messages().length, 0)
    page.dispose()
  `, nativeChat + `
    route.dir = '/changed'
    route.history = [{ id: 'old', type: 'user', timestamp: '2026-01-01T00:00:00Z', content: '原文' }]
    navigation.push({ params: { id: 'created', host: 'h' } })
    page.dispose()
  ` + connectedChat + `
    check('原文')
    assert.equal(box().onSend(), false)
    assert.equal(messages().length, 0)
    page.dispose()
  `, nativeChat + `
    navigation.push({ params: { id: 'created', host: 'h' } })
    page.dispose()
  ` + connectedChat + `
    check('原文')
    box().onDraft('改稿')
    box().onDraft('原文')
    await tick()
    page.dispose()
  `, nativeChat + `
    route.history = [{ id: 'old', type: 'user', timestamp: '2026-01-01T00:00:00Z', content: '原文' }]
    navigation.push({ params: { id: 'created', host: 'h' } })
    page.dispose()
  ` + connectedChat + `
    check('原文')
    assert.equal(messages().length, 0)
    box().onDraft('确认后手动发送')
    assert.equal(box().onSend(), true)
    await settle()
    assert.equal(messages().length, 1)
    socket.receive({ seq: 4, type: 'status', state: 'thinking', clientMessageId: messages()[0].clientMessageId, stopTurnId: 'manual' })
    socket.receive({ seq: 5, type: 'user_message_replay', content: '确认后手动发送', messageUuid: 'manual' })
    await settle()
    check('')
    page.dispose()
  `, mounted + `
    assert.equal(drafts.get('h:created'), undefined)
    page.dispose()
  `)
})

test('cold native first delivery opens the existing session for reconciliation without replay', () => {
  const imageHistory = nativeChat + `
    const sent = JSON.parse(fs.readFileSync(root + '/sent', 'utf8'))
    const picture = { id: 'user-1', type: 'user', timestamp: '2026-01-01T00:00:00Z',
      sessionReferences: sent.sessionReferences, content: [
        { type: 'text', text: sent.content },
        { type: 'image', source: { type: 'base64', media_type: file.mimeType, data: file.data } },
      ] }
    route.history = [picture]
  `
  coldScreens(nativeChat + `
    fill(box())
    await tick()
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    creates[0].resolve({ sessionId: 'created', workDir: '/project' })
    await tick()
    const task = peekPendingTask(host.id, 'created')
    assert.ok(task)
    page.dispose()
  ` + connectedChat + `
    socket.receive({ seq: 4, type: 'runtime_config_applied', ...task.runtime })
    await settle()
    assert.equal(messages().length, 1)
    assert.equal(box().draft, '')
    fs.writeFileSync(root + '/sent', JSON.stringify(messages()[0]))
    socket.receive({ seq: 5, type: 'status', state: 'thinking', clientMessageId: messages()[0].clientMessageId, stopTurnId: 'user-1' })
    await settle()
    assert.equal(await drafts.native(host.id).flush(), true)
    assert.equal(drafts.native(host.id).get('h:created').expectedReplayUuid, 'user-1')
    page.dispose()
  `, nativeChat + `
    check('')
    await tick()
    assert.equal(peekPendingTask(host.id, 'created'), undefined)
    find(page.render(), 'TextButton', '打开已创建的会话').props.onPress()
    assert.deepEqual(navigation, [{ pathname: '/chat/[id]', params: { id: 'created', host: 'h' } }])
    assert.equal(creates.length + recoveries.length, 0)
    page.dispose()
  ` + connectedChat + `
    check('draft-A', [file], refs, true)
    assert.equal(messages().length, 0)
    assert.ok(!wire.some(frame => frame.type === 'set_runtime_config'))
    const sent = JSON.parse(fs.readFileSync(root + '/sent', 'utf8'))
    socket.receive({ seq: 4, type: 'user_message_replay', content: sent.content, messageUuid: 'user-1',
      sessionReferences: sent.sessionReferences })
    await settle()
    // An unsolicited replay carries no image bytes. Text alone cannot retire this draft.
    check('draft-A', [file], refs, true)
    assert.equal(messages().length, 0)
    page.dispose()
  `, imageHistory + `
    picture.id = 'desktop'
  ` + reopenFirst + `
    check('draft-A', [file], refs, true)
    assert.equal(drafts.native(host.id).get('h:created').expectedReplayUuid, 'user-1')
    page.dispose()
  `, imageHistory + `
    picture.content[1].source.data = 'Yg=='
  ` + reopenFirst + `
    check('draft-A', [file], refs, true)
    page.dispose()
  `, imageHistory + `
    picture.content.push({ type: 'text', text: '[Image source: /fixture/uploads/created/img.png]' })
    route.history.unshift({ ...picture, id: 'desktop' })
  ` + reopenFirst + `
    check('')
    assert.equal(messages().length, 0)
    assert.equal(await drafts.native(host.id).flush(), true)
    assert.equal(drafts.native(host.id).get('h:created'), undefined)
    page.dispose()
  `, mounted + `
    assert.equal(drafts.get('h:created'), undefined)
    assert.equal(find(page.render(), 'TextButton', '打开已创建的会话'), undefined)
    page.dispose()
  `)
})

test('cold native creation waits for storage and keeps text when a material file disappears', () => {
  coldScreens(mounted + materials + `
    fill(box())
    await tick()
    const gate = Promise.withResolvers()
    const save = route.storage.setItem
    route.storage.setItem = async (key, data) => {
      if (key === host.id) await gate.promise
      await save(key, data)
    }
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    assert.equal(creates.length, 0)
    gate.reject(new Error('storage full'))
    await tick()
    assert.equal(creates.length, 0)
    assert.match(view('InlineError').text, /保存/)
    check('draft-A', [file], refs, true)
    fs.rmSync(item('h.1'))
    page.dispose()
  `, mounted + materials + `
    check('draft-A', [], refs, true)
    assert.match(view('Footnote').children, /材料/)
    assert.equal(creates.length + recoveries.length, 0)
    page.dispose()
  `)
})

test.each(['workflow:audit', 'agent:reviewer'])('native %s quick pick sends once on first and continuing turns', command => {
  phoneScreen('route.command = ' + JSON.stringify(command) + '\n' + mounted + materials + `
    globalThis.requestAnimationFrame = () => 0
    const { BringSheet } = require('./src/ui/compose/BringSheet')
    const { parkedComposer } = require('./src/ui/chat/queue')
    const [kind, name] = route.command.split(':')
    const head = kind === 'agent' ? '/agent ' + name : '/' + name
    const buttons = node => !node?.props ? [] : [
      ...(node.type === 'Pressable' ? [node.props] : []), ...[node.props.children].flat(Infinity).flatMap(buttons),
    ]
    async function pick(body) {
      const editor = screen(ChatComposer)
      const sheet = screen(BringSheet)
      const render = () => editor.render(box())
      find(render(), 'TextInput').props.onChangeText(body)
      await tick()
      box().onAttachments([file])
      box().onReferences([refs[1]])
      buttons(render()).find(item => item.accessibilityLabel === '添加：技能、命令、材料').onPress()
      const menu = () => sheet.render(find(render(), BringSheet).props)
      menu()
      await tick()
      const quick = find(menu(), 'Pressable').props
      assert.ok(quick.accessibilityLabel.includes(name))
      quick.onPress()
      check(head + ' ' + body, [file], [refs[1]])
      sheet.dispose()
      editor.dispose()
    }
    function send(label) {
      const editor = screen(ChatComposer)
      const button = buttons(editor.render(box())).find(item => item.accessibilityLabel === label)
      assert.equal(button.disabled, false)
      button.onPress()
      button.onPress()
      editor.dispose()
    }
    await pick('检查代码')
    assert.deepEqual(parkedComposer('h:new:/project')?.selectedCommand, { kind, name })
    box().onDraft(head + ' 修改正文')
    where().onPath('/other')
    check('')
    box().onDraft(head + ' 修改正文')
    assert.equal(parkedComposer('h:new:/other').selectedCommand, undefined)
    where().onPath('/project')
    reopen()
    check(head + ' 修改正文', [file], [refs[1]])
    await tick()
    send('开始任务')
    assert.equal(reads.length, 1)
    reads[0].resolve(repo)
    await tick()
    assert.equal(creates.length, 1)
    creates[0].resolve({ sessionId: 'picked' })
    await tick()
    const task = peekPendingTask(host.id, 'picked')
    assert.equal(task.content, head + ' 修改正文')
    assert.deepEqual(task.selectedCommand, { kind, name })
    assert.deepEqual(task.attachments, [file])
    assert.deepEqual(task.references, [refs[1]])
    assert.equal(navigation.length, 1)
    page.dispose()
  ` + commandChat + `
    await settle()
    socket.onopen()
    socket.receive({ type: 'stream_attached', epoch: 'phone', cack: 0, resumed: false, next: 1, last: 0 })
    socket.receive({ seq: 1, type: 'connected', sessionId: route.id })
    socket.receive({ seq: 2, type: 'permission_requests_snapshot', toolRequestIds: [], computerUseRequestIds: [], turnActive: false })
    socket.receive({ seq: 3, type: 'session_state', turnState: 'idle', activeBackgroundTaskIds: [] })
    await settle()
    assert.deepEqual(wire.filter(frame => frame.type === 'set_runtime_config'), [{ type: 'set_runtime_config', ...task.runtime, cseq: 1 }])
    assert.equal(messages().length, 0)
    socket.receive({ seq: 4, type: 'runtime_config_applied', ...task.runtime })
    await settle()
    assert.equal(messages().length, 1)
    assert.equal(peekPendingTask(host.id, route.id), undefined)
    const first = messages()[0]
    socket.receive({
      seq: 5, type: 'user_message_replay', content: first.content,
      attachments: first.attachments, sessionReferences: first.sessionReferences,
    })
    socket.receive({ seq: 6, type: 'status', state: 'idle' })
    await settle()
    await pick('复查')
    send('发送')
    await settle()
    const { parseSlashCommand } = require('../src/utils/slashCommandParsing')
    const { parseAgentCommandArgs } = require('../src/commands/agent')
    assert.equal(messages().length, 2)
    for (const [index, body] of ['修改正文', '复查'].entries()) {
      const frame = messages()[index]
      assert.equal(frame.cseq, index + 2)
      assert.deepEqual(frame.selectedCommand, { kind, name })
      assert.equal(frame.content, head + ' ' + body)
      assert.equal(frame.attachments[0].data, file.data)
      assert.deepEqual(frame.sessionReferences, [{ sessionId: 'source' }])
      const parsed = parseSlashCommand(frame.content)
      assert.equal(parsed.isMcp, false)
      assert.equal(parsed.commandName, kind === 'agent' ? 'agent' : name)
      if (kind === 'agent') assert.deepEqual(parseAgentCommandArgs(parsed.args), { agentType: name, prompt: body })
      else assert.equal(parsed.args, body)
    }
    page.dispose()
    assert.equal(socket.readyState, 3)
  `)
})

test.each(['binding', 'project', 'edited', 'multi', 'team', 'lean', 'skill'])('new task drops a stale or incompatible pick on %s', reason => {
  phoneScreen("route.host = '@phone'\n" + setup + materials + `
    const reason = ${JSON.stringify(reason)}
    const text = '/audit 检查代码'
    const original = client
    original.sameConnection = other => other === original
    box().onDraft(text, { kind: 'workflow', name: 'audit' })
    if (reason === 'binding') {
      client = connection()
      reopen()
      box()
      await tick()
    }
    if (reason === 'project') {
      view('FieldRow').onChangeText('other')
      view('FieldRow').onChangeText('')
    }
    if (reason === 'edited') {
      const edit = box().onDraft
      edit('/audit-more 检查代码')
      edit(text)
    }
    if (reason === 'multi') box().onDraft(text + ' /second ', null)
    if (reason === 'team') box().onTeam(true)
    if (reason === 'lean') view(RunSheet).profile.onChange('lean')
    if (reason === 'skill') box().onReferences([refs[0]])
    box().onSend()
    await tick()
    assert.equal(creates.length, 1)
    creates[0].resolve({ sessionId: 'plain' })
    await tick()
    const task = peekPendingTask(host.id, 'plain')
    assert.ok(task.content.includes(text))
    assert.equal(task.selectedCommand, undefined)
    page.dispose()
  `)
})

test('paired project switches restore each complete first draft and hand off only the submitted one', () => {
  phoneScreen(mounted + materials + `
    fill(box())
    const first = box()
    where().onPath('/project/')
    check('draft-A', [file], refs, true)
    where().onPath('/Project')
    check('')
    first.onDraft('late A')
    first.onAttachments([file])
    first.onSend()
    box().onSend()
    await tick()
    check('')
    assert.equal(reads.length, 0)
    assert.equal(creates.length, 0)
    box().onDraft('draft-B')
    where().onPath('/project')
    check('draft-A', [file], refs, true)
    where().onPath('/Project')
    check('draft-B')
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    assert.equal(creates[0].input.workDir, '/Project')
    creates[0].resolve({ sessionId: 'B' })
    await tick()
    const pending = peekPendingTask(host.id, 'B')
    assert.equal(pending.content, 'draft-B')
    assert.deepEqual(pending.attachments, [])
    assert.equal(pending.references, undefined)
    reopen()
    check('draft-A', [file], refs, true)
    where().onPath('/Project')
    check('')
    page.dispose()
  `)
})

test('explicit and recent paired directories restore their own drafts even after an immediate departure', () => {
  phoneScreen(mounted + materials + `
    fill(box())
    reopen('/other')
    check('')
    box().onDraft('draft-B')
    route.projects = [{ realPath: '/other', projectName: 'B' }]
    reopen('')
    check('')
    await tick()
    assert.equal(box().workDir, '/other')
    check('draft-B')
    where().onPath('/project')
    check('draft-A', [file], refs, true)
    page.dispose()
  `)
})

test('an unassigned legacy draft stays recoverable without following an explicit or suggested project', () => {
  phoneScreen(mounted + materials + `
    const { parkComposer } = require('./src/ui/chat/queue')
    drafts.set('h:new', 'legacy')
    parkComposer('h:new', { attachments: [file], references: refs, team: true })
    check('')
    route.projects = [{ realPath: '/other', projectName: 'B' }]
    reopen('')
    check('legacy', [file], refs, true)
    await tick()
    assert.equal(box().workDir, undefined)
    where().onPath('/other')
    check('')
    reopen()
    check('legacy', [file], refs, true)
    page.dispose()
  `)
})

test('a delayed recent project cannot replace a manual directory or an active material-only draft', () => {
  phoneScreen("route.dir = ''; route.projects = [{ realPath: '/recent' }]\n" + mounted + materials + `
    box().onAttachments([file])
    await tick()
    assert.equal(box().workDir, undefined)
    check('', [file])
    box().onAttachments([])
    reopen()
    where().onPath('/custom')
    await tick()
    assert.equal(box().workDir, '/custom')
    check('')
    page.dispose()
  `)
})

test('switching away during preflight or creation ignores late results and keeps both drafts for recovery', () => {
  phoneScreen(setup + materials + `
    fill(box())
    box().onSend()
    where().onPath('/other')
    box()
    assert.ok(reads[0].signal.aborted)
    reads[0].resolve(repo)
    await tick()
    assert.equal(creates.length, 0)
    box().onDraft('draft-B')
    box().onSend()
    reads[1].resolve(repo)
    await tick()
    where().onPath('/project')
    check('draft-A', [file], refs, true)
    creates[0].resolve({ sessionId: 'late' })
    await tick()
    assert.equal(peekPendingTask(host.id, 'late'), undefined)
    assert.deepEqual(navigation, [])
    assert.match(view('InlineError').text, /确认|核对/)
    where().onPath('/other')
    check('draft-B')
    box().onSend()
    reads[2].resolve(repo)
    await tick()
    assert.equal(creates.length, 1)
    assert.equal(recoveries[0].requestId, creates[0].requestId)
    recoveries[0].reject(new ApiError('rejected', 400))
    await tick()
    assert.equal(box().busy, false)
    reopen('/other')
    check('draft-B')
    where().onPath('/project')
    check('draft-A', [file], refs, true)
    page.dispose()
  `)
})

const twoPages = `
  let focused = true
  const { router, useLocalSearchParams } = require('expo-router')
  mock.module('expo-router', () => ({
    router, useLocalSearchParams,
    useFocusEffect: fn => effect(focused ? fn : () => {}, [fn, focused]),
  }))
` + mounted + materials + `
  // Mount the first page and settle its default model before capturing send callbacks.
  page.render()
  await tick()
  const otherPage = (edit, blur = false) => {
    const first = page
    if (blur) {
      focused = false
      page.render()
      focused = true
    }
    page = open()
    edit(box())
    page.dispose()
    page = first
    if (blur) page.render()
  }
  const replacement = { ...file, id: 'B', name: 'B.txt', data: 'Yg==' }
`

test('a stale first-message tap refreshes changed materials before preflight and only a new tap can submit', () => {
  phoneScreen(twoPages + `
    fill(box())
    const old = box()
    otherPage(item => item.onAttachments([replacement]))
    old.onSend()
    old.onSend()
    assert.equal(reads.length, 0)
    assert.equal(creates.length, 0)
    check('draft-A', [replacement], refs, true)
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    assert.equal(creates.length, 1)
    creates[0].reject(new ApiError('rejected', 400))
    await tick()
    assert.deepEqual(navigation, [])
    assert.equal(box().busy, false)
    reopen()
    check('draft-A', [replacement], refs, true)
    page.dispose()
  `)
})

test('refocusing a first draft restores the complete edit and revokes earlier callbacks with identical text', () => {
  phoneScreen(twoPages + `
    fill(box())
    const old = box()
    const nextRefs = [{ ...refs[0], modelText: 'skill-B' }, { ...refs[1], id: 'ref-B' }]
    otherPage(item => {
      item.onAttachments([replacement])
      item.onReferences(nextRefs)
      item.onTeam(false)
    }, true)
    check('draft-A', [replacement], nextRefs)
    await tick()
    old.onAttachments([file])
    old.onDraft('late edit')
    old.onSend()
    check('draft-A', [replacement], nextRefs)
    assert.equal(reads.length, 0)
    const fresh = box()
    fresh.onSend()
    fresh.onSend()
    assert.equal(reads.length, 1)
    reads[0].resolve(repo)
    await tick()
    assert.deepEqual(creates.map(x => x.input), [{ workDir: '/project', permissionMode: 'default' }])
    creates[0].resolve({ sessionId: 'fresh' })
    await tick()
    const pending = peekPendingTask(host.id, 'fresh')
    assert.equal(pending.content, 'skill-B\\n\\ndraft-A')
    assert.deepEqual(pending.attachments, [replacement])
    assert.deepEqual(pending.references, nextRefs)
    assert.deepEqual(navigation, [{ pathname: '/chat/[id]', params: { id: 'fresh', host: 'h' } }])
    reopen()
    check('')
    page.dispose()
  `)
})

test('late editor callbacks cannot restore removed materials or overwrite a cleared first draft', () => {
  phoneScreen(twoPages + `
    fill(box())
    const old = box()
    otherPage(item => {
      item.onAttachments([])
      item.onReferences([])
      item.onTeam(false)
    })
    old.onDraft('late edit')
    old.onTeam(true)
    check('draft-A')
    const textOnly = box()
    otherPage(item => item.onDraft(''))
    textOnly.onSend()
    textOnly.onAttachments([file])
    assert.equal(reads.length, 0)
    assert.equal(creates.length, 0)
    reopen()
    check('')
    page.dispose()
  `)
})

test.each(['preflight', 'posting'])('undoing another page’s attachment edit supersedes a text-only first draft during %s', phase => {
  phoneScreen(twoPages + `
    box().onDraft('same')
    box().onSend()
    const postingStarted = ${phase === 'posting'}
    if (postingStarted) {
      reads[0].resolve(repo)
      await tick()
      assert.equal(creates.length, 1)
    }
    otherPage(item => {
      item.onAttachments([file])
      item.onAttachments([])
    })
    if (postingStarted) creates[0].resolve({ sessionId: 'superseded' })
    else reads[0].resolve(repo)
    await tick()
    assert.equal(creates.length, postingStarted ? 1 : 0)
    assert.equal(peekPendingTask(host.id, 'superseded'), undefined)
    assert.deepEqual(navigation, [])
    assert.equal(box().busy, false)
    reopen()
    check('same')
    page.dispose()
  `)
})

test('returning during creation reloads the replacement and the blurred request cannot claim it', () => {
  phoneScreen(twoPages + `
    fill(box())
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    otherPage(item => item.onAttachments([replacement]), true)
    creates[0].resolve({ sessionId: 'late' })
    await tick()
    assert.equal(creates.length, 1)
    assert.equal(peekPendingTask(host.id, 'late'), undefined)
    assert.deepEqual(navigation, [])
    assert.match(view('InlineError').text, /确认|核对/)
    check('draft-A', [replacement], refs, true)
    page.dispose()
  `)
})

test('other projects and hosts can edit the same text without invalidating the submitted first draft', () => {
  phoneScreen(twoPages + `
    fill(box())
    const send = box().onSend
    otherPage(() => {
      where().onPath('/other')
      box().onDraft('draft-A')
      box().onAttachments([replacement])
    })
    send()
    reads[0].resolve(repo)
    await tick()
    const original = { host, client }
    host = { ...host, id: 'other' }
    route.host = host.id
    client = connection()
    otherPage(item => {
      item.onDraft('draft-A')
      item.onReferences([refs[0]])
    })
    host = original.host
    route.host = host.id
    client = original.client
    creates[0].resolve({ sessionId: 'accepted' })
    await tick()
    assert.equal(creates.length, 1)
    assert.deepEqual(peekPendingTask('h', 'accepted').attachments, [file])
    reopen()
    check('')
    where().onPath('/other')
    check('draft-A', [replacement])
    host = { ...host, id: 'other' }
    route.host = host.id
    client = connection()
    reopen()
    check('draft-A', [], [refs[0]])
    page.dispose()
  `)
})

test('a refocused phone draft follows its edited project instead of reapplying the launch directory', () => {
  phoneScreen("route.host = '@phone'; route.dir = '/private/project/读书'\n" + twoPages + `
    fill(box())
    const old = box()
    otherPage(() => {
      view('FieldRow').onChangeText('笔记')
      box().onAttachments([replacement])
    }, true)
    check('draft-A', [replacement], refs, true)
    assert.equal(box().workDir, '/private/project/笔记')
    await tick()
    old.onSend()
    assert.equal(authChecks.length, 0)
    box().onSend()
    await tick()
    assert.equal(creates.length, 1)
    assert.equal(creates[0].input.workDir, '/private/project/笔记')
    creates[0].reject(new ApiError('rejected', 400))
    await tick()
    reopen('')
    check('draft-A', [replacement], refs, true)
    assert.equal(box().workDir, '/private/project/笔记')
    page.dispose()
  `)
})

test('a late creation receipt cannot erase a newer same-project draft with different materials', () => {
  phoneScreen(setup + materials + `
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    const previous = page
    page = open()
    box().onAttachments([file])
    creates[0].resolve({ sessionId: 'older' })
    await tick()
    assert.deepEqual(navigation, [])
    assert.equal(peekPendingTask(host.id, 'older'), undefined)
    previous.dispose()
    reopen()
    check('start', [file])
    page.dispose()
  `)
})

test('removal clears all projects on one device and its late edits and receipt cannot resurrect them', () => {
  phoneScreen(mounted + materials + `
    const { clearHostComposers } = require('./src/ui/chat/queue')
    const switchHost = id => {
      host = { ...host, id }
      route.host = id
      client = connection()
      page = open()
    }
    fill(box())
    where().onPath('/other')
    fill(box())
    await tick()
    const old = box()
    old.onSend()
    reads[0].resolve(repo)
    await tick()
    const removed = page
    switchHost('another')
    check('')
    box().onDraft('other device')
    box().onAttachments([file])
    page.dispose()
    drafts.removeHost('h')
    clearHostComposers('h')
    switchHost('h')
    old.onDraft('stale')
    old.onAttachments([file])
    creates[0].resolve({ sessionId: 'late' })
    await tick()
    removed.dispose()
    assert.deepEqual(navigation, [])
    assert.equal(peekPendingTask('h', 'late'), undefined)
    check('')
    where().onPath('/other')
    check('')
    page.dispose()
    switchHost('another')
    check('other device', [file])
    page.dispose()
  `)
})

const materialDraft = `
  const refs = [{ kind: 'session', id: 'source', hostId: host.id, displayName: '原会话' }]
  const fill = item => {
    item.onDraft('A')
    item.onAttachments([file])
    item.onReferences(refs)
    item.onTeam(true)
  }
  function check(draft, attachments = [], references = [], team = false) {
    const item = box()
    assert.deepEqual([item.draft, item.attachments, item.references, item.team], [draft, attachments, references, team])
  }
`

test('paired project changes restore the whole draft and hand off only the selected directory', () => {
  phoneScreen(mounted + materialDraft + `
    fill(box())
    const old = box()
    where().onPath('/project/')
    check('A', [file], refs, true)
    where().onPath('/Project')
    check('')
    old.onAttachments([file])
    old.onDraft('late')
    old.onSend()
    check('')
    assert.equal(reads.length, 0)
    box().onDraft('B')
    where().onPath('/project')
    check('A', [file], refs, true)
    old.onSend()
    assert.equal(reads.length, 0)
    reopen('/Project')
    check('B')
    await tick()
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    assert.equal(creates[0].input.workDir, '/Project')
    creates[0].resolve({ sessionId: 'created' })
    await tick()
    const pending = peekPendingTask('h', 'created')
    assert.equal(pending.content, 'B')
    assert.deepEqual(pending.attachments, [])
    assert.equal(pending.references, undefined)
    reopen('/Project')
    check('')
    where().onPath('/project')
    check('A', [file], refs, true)
    page.dispose()
  `)
})

test('Windows directory aliases recover one draft but submit the path selected by the user', () => {
  phoneScreen("route.dir = 'C:/Work/App'\n" + setup + `
    const alias = 'c:\\\\work\\\\APP\\\\'
    where().onPath(alias)
    assert.equal(box().draft, 'start')
    where().onPath('C:/Work/Other')
    assert.equal(box().draft, '')
    where().onPath(alias)
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    assert.equal(creates[0].input.workDir, alias)
    creates[0].reject(new ApiError('rejected', 400))
    await tick()
    reopen('C:/Work/App')
    assert.equal(box().draft, 'start')
    page.dispose()
  `)
})

test('a suggestion loads its own draft but cannot move an unassigned old draft or a new attachment', () => {
  phoneScreen(mounted + materialDraft + `
    fill(box())
    route.projects = [{ realPath: '/project', projectName: 'A' }]
    reopen('')
    check('')
    await tick()
    check('A', [file], refs, true)
    assert.equal(box().workDir, '/project')
    drafts.set('h:new', '旧稿')
    reopen('')
    check('旧稿')
    await tick()
    assert.equal(box().workDir, undefined)
    box().onDraft('')
    reopen('')
    box().onAttachments([file])
    await tick()
    assert.equal(box().workDir, undefined)
    check('', [file])
    where().onPath('/project')
    check('A', [file], refs, true)
    where().onPath('')
    check('', [file])
    page.dispose()
  `)
})

test('explicit phone projects never adopt another first draft, while editing its name keeps the message', () => {
  phoneScreen("route.host = '@phone'; route.dir = '/private/project/甲'\n" + mounted + materialDraft + `
    fill(box())
    reopen('/private/project/乙')
    check('')
    assert.equal(box().workDir, '/private/project/乙')
    box().onDraft('B')
    reopen('/private/project/甲')
    check('A', [file], refs, true)
    assert.equal(box().workDir, '/private/project/甲')
    reopen('/private/project/乙')
    check('B')
    view('FieldRow').onChangeText('新项目')
    check('B')
    reopen('')
    check('B')
    assert.equal(box().workDir, '/private/project/新项目')
    page.dispose()
  `)
})

test('an invalid phone project name survives opening another project without blocking it', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    view('FieldRow').onChangeText('未完成/项目')
    reopen('/private/project/笔记')
    assert.equal(box().draft, '')
    assert.equal(box().workDir, '/private/project/笔记')
    box().onDraft('新稿')
    await tick()
    box().onSend()
    await tick()
    creates[0].resolve({ sessionId: 'notes' })
    await tick()
    reopen('')
    assert.equal(box().draft, 'start')
    assert.equal(view('FieldRow').value, '未完成/项目')
    assert.equal(box().disabled, true)
    page.dispose()
  `)
})

test('renaming a phone target cannot overwrite a different draft started from that project', () => {
  phoneScreen("route.host = '@phone'; route.dir = '/private/project/甲'\n" + setup + `
    reopen('/private/project/乙')
    box().onDraft('B')
    view('FieldRow').onChangeText('甲')
    assert.equal(box().draft, 'B')
    reopen('/private/project/丙')
    assert.equal(box().draft, '')
    reopen('/private/project/甲')
    assert.equal(box().draft, 'start')
    reopen('/private/project/乙')
    assert.equal(box().draft, 'B')
    page.dispose()
  `)
})

test('switching the draft drops the previous project’s explicit permission and rejects a stale mode callback', () => {
  phoneScreen("route.mode = 'acceptEdits'\n" + setup + `
    const initial = view(RunSheet)
    initial.onMode('bypassPermissions')
    assert.equal(view(RunSheet).mode, 'bypassPermissions')
    where().onPath('/project/')
    assert.equal(view(RunSheet).mode, 'bypassPermissions')
    where().onPath('/other')
    assert.equal(view(RunSheet).mode, 'acceptEdits')
    initial.onMode('auto')
    box().onDraft('B')
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    assert.deepEqual(creates[0].input, { workDir: '/other', permissionMode: 'acceptEdits' })
    creates[0].reject(new ApiError('rejected', 400))
    await tick()
    where().onPath('/project')
    assert.equal(view(RunSheet).mode, 'acceptEdits')
    page.dispose()
  `)
})

test('a cold native launch waits for the phone root before applying an explicit project', () => {
  phoneScreen("route.host = '@phone'; route.dir = '/private/project/笔记'; route.starting = true\n" + mounted + `
    assert.equal(box().disabled, true)
    route.starting = false
    page.render()
    assert.equal(box().workDir, '/private/project/笔记')
    reopen('')
    assert.equal(box().workDir, '/private/project/笔记')
    page.dispose()
  `)
})

test('removing the paired device invalidates every project and all earlier callbacks', () => {
  phoneScreen(mounted + materialDraft + `
    const { clearHostComposers } = require('./src/ui/chat/queue')
    fill(box())
    where().onPath('/other')
    fill(box())
    await tick()
    const late = box()
    late.onSend()
    reads[0].resolve(repo)
    await tick()
    drafts.set('other:new:/project', '另一台电脑')
    await drafts.removeHost(host.id)
    clearHostComposers(host.id)
    late.onDraft('late')
    late.onAttachments([file])
    creates[0].resolve({ sessionId: 'removed' })
    await tick()
    assert.deepEqual(navigation, [])
    assert.equal(peekPendingTask(host.id, 'removed'), undefined)
    assert.equal(drafts.get('other:new:/project'), '另一台电脑')
    reopen('/other')
    check('')
    where().onPath('/project')
    check('')
    page.dispose()
  `)
})

test('changing the paired project invalidates both preflight and a delayed creation receipt', () => {
  phoneScreen(setup + `
    box().onSend()
    where().onPath('/second')
    box()
    assert.ok(reads[0].signal.aborted)
    reads[0].resolve(repo)
    await tick()
    assert.equal(creates.length, 0)
    box().onDraft('B')
    box().onSend()
    reads[1].resolve(repo)
    await tick()
    where().onPath('/project')
    assert.equal(box().draft, 'start')
    creates[0].resolve({ sessionId: 'stale' })
    await tick()
    assert.equal(peekPendingTask('h', 'stale'), undefined)
    assert.deepEqual(navigation, [])
    assert.match(view('InlineError').text, /核对/)
    reopen('/second')
    assert.equal(box().draft, 'B')
    page.dispose()
  `)
})

test.each(['changed', 'undone'])('a late receipt cannot consume a same-text draft edited on another page (%s)', action => {
  phoneScreen(setup + materialDraft + `
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    const old = page
    page = open()
    const edit = box()
    edit.onAttachments([file])
    const undo = ${action === 'undone'}
    if (undo) edit.onAttachments([])
    creates[0].resolve({ sessionId: 'stale' })
    await tick()
    assert.deepEqual(navigation, [])
    assert.equal(peekPendingTask('h', 'stale'), undefined)
    old.dispose()
    reopen('/project')
    check('start', undo ? [] : [file])
    page.dispose()
  `)
})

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
    assert.equal(drafts.get('h:new'), undefined)
    assert.equal(drafts.get('h:new:/project'), undefined)
    reopen()
    assert.equal(box().draft, '')
    assert.deepEqual(box().references, [])
    page.dispose()
  `)
})

test('new task keeps the creating connection and the server-selected worktree for first delivery', () => {
  phoneScreen(setup + `
    where().onWorktree(true)
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    creates[0].resolve({ sessionId: 'fresh', workDir: '/generated/worktree' })
    await tick()
    const pending = peekPendingTask('h', 'fresh')
    assert.equal(pending.target.client, client)
    assert.equal(pending.target.workDir, '/generated/worktree')
    assert.equal(pending.target.permissionMode, 'default')
    assert.equal(pending.target.agentProfile, 'standard')
    page.dispose()
  `)
})

test('navigation failure parks the first command on the created worktree for manual recovery', () => {
  phoneScreen(setup + `
    const { router } = require('expo-router')
    const { parkedComposer } = require('./src/ui/chat/queue')
    router.replace = () => { throw new Error('Route unavailable') }
    const selectedCommand = { kind: 'workflow', name: 'audit' }
    box().onDraft('/audit 检查代码', selectedCommand)
    where().onWorktree(true)
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    creates[0].resolve({ sessionId: 'manual', workDir: '/generated/worktree' })
    await tick()
    assert.equal(peekPendingTask(host.id, 'manual'), undefined)
    assert.equal(drafts.get('h:manual'), '/audit 检查代码')
    const parked = parkedComposer('h:manual')
    assert.deepEqual(parked.selectedCommand, selectedCommand)
    assert.equal(parked.commandTarget.client, client)
    assert.equal(parked.commandTarget.workDir, '/generated/worktree')
    page.dispose()
  `)
})

test.each(['push', 'replace'])('a failed %s after creation leaves one manual draft and no automatic send', operation => {
  phoneScreen('route.embedded = ' + String(operation === 'push') + '\n' + setup + `
    const { router } = require('expo-router')
    const { parkedComposer } = require('./src/ui/chat/queue')
    const navigate = router.${operation}
    router.${operation} = () => { throw new Error('Route unavailable') }
    box().onAttachments([file])
    box().onTeam(true)
    const send = box().onSend
    send()
    reads[0].resolve(repo)
    await tick()
    creates[0].resolve({ sessionId: 'fresh', workDir: '/project' })
    await tick()
    assert.equal(peekPendingTask('h', 'fresh'), undefined)
    assert.equal(drafts.get('h:fresh'), 'start')
    assert.deepEqual(parkedComposer('h:fresh').attachments, [file])
    assert.equal(parkedComposer('h:fresh').team, true)
    assert.match(view('InlineError').text, /会话已创建/)
    assert.equal(box().busy, false)
    send()
    assert.equal(reads.length, 1)
    router.${operation} = navigate
    const retry = find(page.render(), 'TextButton', '打开已创建的会话').props.onPress
    retry()
    retry()
    assert.deepEqual(navigation, [{ pathname: '/chat/[id]', params: { id: 'fresh', host: 'h' } }])
    assert.equal(creates.length, 1)
    page.dispose()
  `)
})

test('the first message reserves the client ID before checking the project or creating a session', () => {
  phoneScreen(setup + `
    const { MESSAGE_LIMIT_BYTES, validateMessageSize } = require('./src/core/chatComposer')
    const content = 'x'.repeat(MESSAGE_LIMIT_BYTES.remote - 100)
    validateMessageSize({ type: 'user_message', content }, 'remote')
    box().onDraft(content)
    box().onSend()
    await tick()
    assert.equal(reads.length, 0)
    assert.equal(creates.length, 0)
    assert.equal(box().draft, content)
    assert.match(view('InlineError').text, /1 MB/)
    page.dispose()
  `)
})

test.each(['checking', 'posting'])('removing a material during %s revokes the first send', stage => {
  phoneScreen(setup + `
    const duringPost = ${stage === 'posting'}
    const { parkedComposer } = require('./src/ui/chat/queue')
    box().onAttachments([file])
    const previous = box().onSend
    previous()
    if (duringPost) {
      reads[0].resolve(repo)
      await tick()
      assert.equal(creates.length, 1)
    }
    box().onAttachments([])
    if (duringPost) creates[0].resolve({ sessionId: 'after', workDir: '/project' })
    else reads[0].resolve(repo)
    await tick()
    assert.equal(creates.length, duringPost ? 1 : 0)
    assert.equal(peekPendingTask(host.id, 'after'), undefined)
    assert.equal(navigation.length, 0)
    assert.equal(box().busy, false)
    assert.deepEqual(box().attachments, [])
    assert.equal(box().draft, 'start')
    previous()
    assert.equal(reads.length, 1)
    if (duringPost) assert.match(view('InlineError').text, /会话已创建/)
    page.dispose()
    assert.equal(parkedComposer('h:new:/project')?.attachments.length ?? 0, 0)
    assert.equal(drafts.get('h:new:/project'), 'start')
  `)
})

test('a lost create receipt recovers the original checkout and hands off the full draft only once', () => {
  phoneScreen(setup + materials + `
    fill(box())
    where().onBranch('release')
    where().onWorktree(true)
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    creates[0].reject(new ApiError('timeout', 0, 'TIMEOUT'))
    await tick()
    check('draft-A', [file], refs, true)
    assert.deepEqual(recoveries, [])
    const { mergeComposerReferences } = require('./src/core/composerReferences')
    box().onReferences(mergeComposerReferences(box().references, [refs[0]]))
    box().onAttachments([...box().attachments])
    const retry = box().onSend
    retry()
    retry()
    reads[1].resolve(repo)
    await tick()
    assert.equal(creates.length, 1)
    assert.match(creates[0].requestId, uuid)
    assert.equal(recoveries.length, 1)
    assert.equal(recoveries[0].requestId, creates[0].requestId)
    assert.deepEqual(recoveries[0].input, creates[0].input)
    assert.deepEqual(recoveries[0].input.repository, { branch: 'release', worktree: true })
    recoveries[0].resolve({ sessionId: 'original' })
    await tick()
    retry()
    assert.deepEqual(navigation, [{ pathname: '/chat/[id]', params: { id: 'original', host: 'h' } }])
    const task = peekPendingTask(host.id, 'original')
    assert.deepEqual([task.displayText, task.attachments, task.references], ['draft-A', [file], refs])
    reopen()
    check('')
    box().onDraft('draft-A')
    await tick()
    box().onSend()
    reads[2].resolve(repo)
    await tick()
    assert.notEqual(creates[1].requestId, creates[0].requestId)
    page.dispose()
  `)
})

test('a lost create receipt survives a conflicting catalog and recovery on a host that omits model owners', () => {
  phoneScreen(mounted + `
    configured = true
    box().onDraft('recover')
    box().onAttachments([file])
    await tick()
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    creates[0].reject(new ApiError('timeout', 0, 'TIMEOUT'))
    await tick()

    route.catalog = { models: [], provider: null }
    client = connection()
    box()
    await tick()
    assert.match(view('InlineError').text, /服务商已切换/)
    box().onSend()
    await tick()
    assert.equal(reads.length, 1)
    assert.deepEqual(recoveries, [])
    assert.equal(box().draft, 'recover')
    assert.deepEqual(box().attachments, [file])
    view(RunSheet).onClose()

    route.catalog = { models: [] }
    find(page.render(), 'TextButton', '重新读取默认模型').props.onPress()
    await tick()
    assert.equal(reads.length, 1)
    assert.match(view('InlineError').text, /找回原会话/)
    box().onSend()
    reads[1].resolve(repo)
    await tick()
    assert.equal(creates.length, 1)
    assert.equal(recoveries[0].requestId, creates[0].requestId)
    recoveries[0].resolve({ sessionId: 'original' })
    await tick()
    const task = peekPendingTask(host.id, 'original')
    assert.equal(task.target.client, client)
    assert.deepEqual(task.runtime, { providerId: 'mine', modelId: 'model' })
    assert.deepEqual(task.attachments, [file])
    assert.equal(navigation.length, 1)
    page.dispose()
  `)
})

test.each(['<html>proxy</html>', '', '{}', 'null'])('only a confirmed rejection releases the create ID before a broken 400 response (%s)', broken => {
  phoneScreen(setup + `
    const { ApiClient } = require('./src/core/client')
    const calls = []
    const responses = [
      JSON.stringify({ error: 'BAD_REQUEST', message: 'rejected' }),
      JSON.stringify({ message: 'legacy rejection' }),
    ]
    const api = new ApiClient({ ...host, url: 'https://fixture.invalid' }, 'fixture', {
      fetch: async (url, init) => {
        calls.push({ path: new URL(url).pathname, body: JSON.parse(init.body) })
        const text = responses.shift() ?? ${JSON.stringify(broken)}
        return { status: 400, ok: false, redirected: false, url, text: async () => text }
      },
    })
    client.createSession = input => api.createSession(input)
    const submit = async () => {
      box().onSend()
      reads.at(-1).resolve(repo)
      await tick()
    }
    await submit()
    assert.equal(view('InlineError').text, 'rejected')
    await submit()
    assert.equal(view('InlineError').text, 'legacy rejection')
    assert.notEqual(calls[1].body.requestId, calls[0].body.requestId)
    await submit()
    assert.notEqual(calls[2].body.requestId, calls[1].body.requestId)
    await submit()
    assert.deepEqual(calls.map(item => item.path), [
      '/api/sessions', '/api/sessions', '/api/sessions', '/api/sessions/recover-create',
    ])
    assert.deepEqual(calls[3].body, calls[2].body)
    assert.ok(view(ConfirmSheet).visible)
    assert.equal(box().draft, 'start')
    assert.deepEqual(navigation, [])
    page.dispose()
  `)
})

test('a late rejection after refocus cannot clear the receipt or authorize a replacement draft', () => {
  phoneScreen(twoPages + `
    fill(box())
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    focused = false
    page.render()
    focused = true
    page.render()
    await tick()
    const retry = box().onSend
    retry()
    retry()
    assert.equal(reads.length, 2)
    creates[0].reject(new ApiError('late', 400, 'BAD_REQUEST'))
    reads[1].resolve(repo)
    await tick()
    assert.equal(creates.length, 1)
    assert.equal(recoveries.length, 1)
    assert.equal(recoveries[0].requestId, creates[0].requestId)
    recoveries[0].reject(new ApiError('conflict', 409))
    await tick()
    const review = view(ConfirmSheet)
    assert.ok(review.visible)
    otherPage(item => item.onAttachments([replacement]))
    review.onConfirm()
    review.onConfirm()
    assert.equal(reads.length, 2)
    check('draft-A', [replacement], refs, true)
    assert.deepEqual(navigation, [])
    page.dispose()
  `)
})

test('an unchanged draft keeps its receipt through redundant input and rechecks the current permission with the server', () => {
  phoneScreen(setup + `
    view(RunSheet).onMode('bypassPermissions')
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    creates[0].reject(new ApiError('timeout', 0))
    await tick()
    box().onDraft('start')
    view(RunSheet).onMode('default')
    view(RunSheet).profile.onChange('lean')
    box().onSend()
    reads[1].resolve(repo)
    await tick()
    assert.equal(creates.length, 1)
    assert.equal(recoveries[0].requestId, creates[0].requestId)
    assert.deepEqual(recoveries[0].input, { workDir: '/project', permissionMode: 'default', agentProfile: 'lean' })
    recoveries[0].reject(new ApiError('changed', 409))
    await tick()
    const review = view(ConfirmSheet)
    assert.ok(review.visible)
    review.onClose()
    box().onDraft('different task')
    assert.equal(view('InlineError').text, '')
    review.onConfirm()
    assert.equal(reads.length, 2)
    page.dispose()
  `)
})

test.each([201, 401, 499, 503])('phone first task retains an uncertain creation across remount and reconnect (%i)', status => {
  phoneScreen("route.host = '@phone'; route.embedded = true\n" + setup + `
    view('FieldRow').onChangeText(' 笔记 ')
    box().onSend()
    await tick()
    creates[0].reject(new ApiError('unknown', ${status}))
    await tick()
    assert.match(view('InlineError').text, /核对/)
    client = connection()
    reopen('/private/project/笔记')
    assert.equal(box().draft, 'start')
    await tick()
    assert.deepEqual(recoveries, [])
    box().onSend()
    await tick()
    assert.equal(creates.length, 1)
    assert.match(creates[0].requestId, uuid)
    assert.equal(recoveries[0].requestId, creates[0].requestId)
    assert.deepEqual(recoveries[0].input, { workDir: '/private/project/笔记', permissionMode: 'default' })
    recoveries[0].resolve({ sessionId: 'phone' })
    await tick()
    assert.deepEqual(posting, [true, false, true, false])
    assert.equal(peekPendingTask('@phone', 'phone').content, 'start')
    assert.deepEqual(navigation, [{ pathname: '/chat/[id]', params: { id: 'phone', host: '@phone' } }])
    page.dispose()
  `)
})

test.each([404, 405, 409, 0])('failed recovery (%i) requires a fresh explicit decision before creating another session', status => {
  phoneScreen(setup + `
    require('react-native').Platform.OS = 'web'
    Object.defineProperty(globalThis, 'crypto', { value: { getRandomValues } })
    const submit = async () => {
      box().onSend()
      reads.at(-1).resolve(repo)
      await tick()
    }
    await submit()
    creates[0].resolve({})
    await tick()
    const fail = async () => {
      await submit()
      assert.equal(creates.length, 1)
      const recovery = recoveries.at(-1)
      assert.equal(recovery.requestId, creates[0].requestId)
      recovery.reject(new ApiError('unavailable', ${status}))
      await tick()
      const sheet = view(ConfirmSheet)
      assert.equal(sheet.visible, true)
      assert.match(sheet.detail, /核对/)
      assert.match(sheet.confirmTitle, /另建/)
      assert.equal(box().draft, 'start')
      assert.deepEqual(navigation, [])
      return sheet
    }
    const cancelled = await fail()
    cancelled.onClose()
    cancelled.onConfirm()
    assert.equal(reads.length, 2)
    const stale = await fail()
    client = connection()
    box()
    stale.onConfirm()
    assert.equal(reads.length, 3)
    await tick()
    const current = await fail()
    cancelled.onConfirm()
    const confirm = find(ConfirmSheet(current), 'Button', current.confirmTitle).props.onPress
    confirm()
    confirm()
    assert.equal(reads.length, 5)
    reads[4].resolve(repo)
    await tick()
    assert.equal(creates.length, 2)
    assert.match(creates[1].requestId, uuid)
    assert.notEqual(creates[1].requestId, creates[0].requestId)
    creates[1].resolve({ sessionId: 'replacement' })
    await tick()
    assert.equal(peekPendingTask('h', 'replacement').content, 'start')
    assert.equal(navigation.length, 1)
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

test('the selected phone project survives a trip to model settings before the first edit', () => {
  phoneScreen("route.host = '@phone'; route.missing = true; route.dir = '/private/project/读书'\n" + mounted + `
    box()
    await tick()
    box().onConfigureModel()
    reopen('')
    assert.equal(view('FieldRow').value, '读书')
    assert.equal(box().workDir, '/private/project/读书')
    assert.equal(creates.length, 0)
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

test.each(['@phone', 'desk'])('new task waits for model ownership before creating on %s', host => {
  phoneScreen('route.host = ' + JSON.stringify(host) + '\n' + `
    let finish
    route.readModel = () => new Promise(resolve => { finish = resolve })
  ` + setup + `
    const send = box().onSend
    send()
    send()
    reads[0]?.resolve(repo)
    await tick()
    assert.equal(creates.length, 0)
    assert.deepEqual(authChecks, [])
    assert.equal(reads.length, 0)
    finish({ providerId: 'elsewhere', model: { id: 'other' } })
    await tick()
    assert.match(view('InlineError').text, /服务商已切换/)
    assert.equal(box().draft, 'start')
    assert.equal(box().disabled, false)
    send()
    await tick()
    assert.equal(reads.length, 0)
    assert.equal(creates.length, 0)
    assert.deepEqual(navigation, [])
    page.dispose()
  `)
})

test('new task waits for model ownership without queuing a first send or trusting generic auth', () => {
  phoneScreen(`
    route.host = '@phone'
    route.missing = true
    let finish
    route.readModel = () => new Promise(resolve => { finish = resolve })
  ` + setup + `
    box().onSend()
    await tick()
    assert.deepEqual(navigation, [])
    assert.equal(box().disabled, false)
    box().onDraft('updated')
    finish({ model: { id: 'fallback' } })
    await tick()
    configured = true
    box().onSend()
    await tick()
    assert.equal(creates.length, 0)
    assert.equal(box().draft, 'updated')
    client = connection()
    box()
    box().onSend()
    finish({ model: { id: 'confirmed' }, providerId: 'mine' })
    await tick()
    assert.equal(creates.length, 0)
    box().onSend()
    await tick()
    assert.equal(creates.length, 1)
    creates[0].resolve({ sessionId: 'ready' })
    await tick()
    assert.equal(peekPendingTask('@phone', 'ready').runtime.modelId, 'confirmed')
    page.dispose()
  `)
})

test.each([
  { reply: { providerId: 'mine', model: { id: 'local:7b', context: '1m' }, selectedModelId: 'local:7b:1m' }, expected: 'local:7b:1m' },
  { reply: { model: { id: 'model', context: '1m' } }, expected: 'model' },
])('new task hands off the exact default model without inferring a suffix from capacity %j', ({ reply, expected }) => {
  phoneScreen(`
    route.host = '@phone'
    route.readModel = async () => (${JSON.stringify(reply)})
  ` + setup + `
    box().onSend()
    await tick()
    assert.equal(creates.length, 1)
    creates[0].resolve({ sessionId: 'fresh' })
    await tick()
    assert.equal(peekPendingTask('@phone', 'fresh').runtime.modelId, ${JSON.stringify(expected)})
    page.dispose()
  `)
})

const protectedTask = `
  const row = { id: 'mine', accountRoute: 'main-key', hasModelCatalog: false,
    hasApiKey: true, editRevision: ' selected:v1 ', models: { main: 'model' } }
  route.providers = { activeId: row.id, providers: [{ id: 'other', editRevision: 'wrong' }, row] }
  route.catalog = { provider: { id: row.id }, hasAuth: true, models: [{ id: 'model', name: '主模型' }] }
`

test.each(['account', 'ordinary'])('the first %s message reserves the selected route before creating a session', source => {
  phoneScreen(protectedTask + setup + `
    const ordinary = ${source === 'ordinary'}
    if (ordinary) view(RunSheet).onRuntime({ providerId: 'custom', modelId: 'model' }, route.catalog.models[0], true)
    assert.equal(view(RunSheet).ordinaryProvider, ordinary)
    const { MESSAGE_LIMIT_BYTES, buildComposerMessage } = require('./src/core/chatComposer')
    const id = 'x'.repeat(22) + '-' + Number.MAX_SAFE_INTEGER
    const frame = { cseq: Number.MAX_SAFE_INTEGER, ...buildComposerMessage('文', [], false), clientMessageId: id, runtimeRequestId: id }
    const used = new TextEncoder().encode(JSON.stringify(frame)).length
    const content = '文' + 'x'.repeat(MESSAGE_LIMIT_BYTES.remote - used)
    box().onDraft(content)
    box().onSend()
    await tick()
    assert.equal(creates.length, 0)
    assert.equal(reads.length, ordinary ? 1 : 0)
    if (!ordinary) {
      assert.equal(box().draft, content)
      assert.match(view('InlineError').text, /1 MB/)
      box().onDraft(content.slice(0, -1))
      box().onSend()
      assert.equal(reads.length, 1)
    }
    page.dispose()
  `)
})

test.each(['default', 'picked', 'ordinary'])('new task keeps the selected provider revision through creation (%s)', source => {
  coldScreens(protectedTask + nativeChat + `
    const source = ${JSON.stringify(source)}
    const ordinary = source === 'ordinary'
    if (ordinary) delete row.accountRoute
    box().onDraft('保留原文')
    box().onAttachments([file])
    await tick()
    const expected = source === 'picked' ? ' picked:v2 ' : row.editRevision
    const config = { providerId: 'mine', modelId: 'model' }
    if (source === 'picked') view(RunSheet).onRuntime(config, route.catalog.models[0], false, expected)
    const sheet = view(RunSheet)
    assert.equal(sheet.ordinaryProvider, ordinary)
    assert.equal(sheet.editRevision, expected)
    assert.deepEqual(sheet.runtime, config)
    row.editRevision = 'rotated before creation'
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    assert.equal(creates.length, 1)
    assert.ok(!('editRevision' in creates[0].input))
    assert.ok(!read(host.id).includes('editRevision'))
    row.editRevision = 'rotated while posting'
    creates[0].resolve({ sessionId: 'created' })
    await tick()
    const task = peekPendingTask(host.id, 'created')
    assert.equal(task.target.editRevision, expected)
    assert.equal(task.target.ordinaryProvider, ordinary)
    assert.deepEqual(task.runtime, config)
    assert.equal(task.content, '保留原文')
    assert.deepEqual(task.attachments, [file])
    assert.equal(await drafts.native(host.id).flush(), true)
    assert.ok(!read(host.id).includes('editRevision'))
    assert.ok(!read(host.id).includes(expected))
    page.dispose()
  `)
})

test('a first protected task can use the catalog main model when no model was chosen', () => {
  phoneScreen(protectedTask + `
    route.readModel = async () => ({ providerId: row.id, model: { id: '' } })
    route.catalog.models.unshift({ id: 'other', name: '其他模型' })
  ` + setup + `
    assert.deepEqual(box().runtime, { providerId: 'mine', modelId: 'model' })
    assert.equal(view(RunSheet).editRevision, row.editRevision)
    page.dispose()
  `)
})

test('a delisted protected model requires an explicit choice and keeps the draft and attachments', () => {
  phoneScreen(protectedTask + `
    route.readModel = async () => ({ providerId: row.id, model: { id: 'model' }, selectedModelId: 'gone' })
  ` + setup + materials + `
    box().onAttachments([file])
    box().onSend()
    assert.equal(reads.length, 0)
    assert.equal(creates.length, 0)
    assert.match(view('InlineError').text, /重新选择/)
    assert.equal(view(RunSheet).visible, true)
    check('start', [file])
    view(RunSheet).onRuntime({ providerId: 'mine', modelId: 'model' }, route.catalog.models[0], false, row.editRevision)
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    creates[0].resolve({ sessionId: 'fresh' })
    await tick()
    const task = peekPendingTask(host.id, 'fresh')
    assert.equal(task.runtime.modelId, 'model')
    assert.equal(task.target.editRevision, row.editRevision)
    assert.equal(task.content, 'start')
    assert.deepEqual(task.attachments, [file])
    page.dispose()
  `)
})

test.each(['refocus', 'reconnect', 'delisted', 'ordinary revision'])('new task rechecks the old selection without adopting a changed catalog (%s)', change => {
  phoneScreen(protectedTask + twoPages + `
    const change = ${JSON.stringify(change)}
    const ordinary = change === 'ordinary revision'
    if (ordinary) delete row.accountRoute
    configured = true
    client.sameConnection = other => other.host === host
    const selected = { providerId: 'mine', modelId: 'model' }
    view(RunSheet).onRuntime(selected, route.catalog.models[0], ordinary, row.editRevision)
    box().onDraft('keep this')
    box().onAttachments([file])
    const old = view(RunSheet)
    requests.length = 0
    if (change === 'delisted') route.catalog.models = [{ id: 'replacement', name: '替代' }]
    else row.editRevision = 'rotated'
    if (change === 'reconnect') {
      client = null
      page.render()
      client = connection()
    } else {
      focused = false
      page.render()
      focused = true
    }
    page.render()
    await tick()
    assert.ok(requests.includes('/api/providers') && requests.includes('/api/models'))
    old.onRuntime(selected, route.catalog.models[0], ordinary, row.editRevision)
    assert.equal(view(RunSheet).editRevision, ' selected:v1 ')
    assert.match(view('InlineError').text, /重新选择/)
    box().onSend()
    assert.equal(reads.length, 0)
    assert.equal(creates.length, 0)
    check('keep this', [file])
    const model = route.catalog.models[0]
    view(RunSheet).onRuntime({ ...selected, modelId: model.id }, model, ordinary, row.editRevision)
    assert.equal(view('InlineError').text, '')
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    creates[0].resolve({ sessionId: 'confirmed' })
    await tick()
    const task = peekPendingTask(host.id, 'confirmed')
    assert.equal(task.target.editRevision, row.editRevision)
    assert.equal(task.target.ordinaryProvider, ordinary)
    assert.equal(task.runtime.modelId, model.id)
    assert.equal(task.content, 'keep this')
    assert.deepEqual(task.attachments, [file])
    page.dispose()
  `)
})

test('new task keeps the chosen row on an effort edit and requires a new pick after invalidation', () => {
  phoneScreen(protectedTask + setup + `
    const selected = { ...box().runtime, effortLevel: 'high' }
    const old = view(RunSheet)
    old.onRuntime(selected, undefined, true, 'newer')
    old.onRuntimeInvalid()
    const sheet = view(RunSheet)
    assert.equal(sheet.editRevision, row.editRevision)
    assert.equal(sheet.ordinaryProvider, false)
    assert.equal(view('InlineError').text, '')
    sheet.onRuntimeInvalid()
    view(RunSheet).onRuntime(selected, undefined, false, 'newer')
    box().onSend()
    assert.equal(reads.length, 0)
    assert.equal(box().draft, 'start')
    assert.match(view('InlineError').text, /重新选择/)
    view(RunSheet).onRuntime(selected, route.catalog.models[0], false, 'newer')
    assert.equal(view(RunSheet).editRevision, 'newer')
    assert.equal(view('InlineError').text, '')
    page.dispose()
  `)
})

test('retrying an interrupted catalog check keeps the original selection and effort', () => {
  phoneScreen(protectedTask + twoPages + `
    configured = true
    const selected = { providerId: 'mine', modelId: 'model', effortLevel: 'low' }
    view(RunSheet).onRuntime(selected, route.catalog.models[0], false, row.editRevision)
    box().onDraft('keep this')
    focused = false
    page.render()
    const get = client.get
    client.get = (path, options) => path === '/api/providers' ? Promise.reject(new Error('offline')) : get(path, options)
    focused = true
    page.render()
    await tick()
    assert.match(view('InlineError').text, /offline/)
    client.get = get
    route.readModel = async () => ({ providerId: 'paid', model: { id: 'other' } })
    find(page.render(), 'TextButton', '重新读取所选模型').props.onPress()
    await tick()
    assert.equal(view('InlineError').text, '')
    assert.deepEqual(box().runtime, selected)
    assert.equal(view(RunSheet).editRevision, row.editRevision)
    check('keep this')
    page.dispose()
  `)
})

test('new task scopes an explicit model and delayed defaults to the current connection', () => {
  phoneScreen(`
    route.host = '@phone'
    const models = []
    route.readModel = signal => new Promise((resolve, reject) => models.push({ signal, resolve, reject }))
  ` + setup + `
    const oldSheet = view(RunSheet)
    oldSheet.onRuntime({ providerId: 'old', modelId: 'explicit' })
    models[0].reject(new ApiError('服务商已切换', 409))
    await tick()
    assert.equal(box().runtime.modelId, 'explicit')
    assert.equal(view('InlineError').text, '')
    client = connection()
    box()
    assert.equal(models[0].signal.aborted, true)
    oldSheet.onRuntime({ providerId: 'old', modelId: 'late' })
    assert.equal(box().runtime, undefined)
    models[1].resolve({ providerId: 'mine', model: { id: 'current' } })
    await tick()
    box().onSend()
    await tick()
    assert.deepEqual(authChecks, ['/api/providers/auth-status?providerId=mine'])
    assert.equal(creates.length, 1)
    creates[0].resolve({ sessionId: 'fresh' })
    await tick()
    assert.deepEqual(peekPendingTask('@phone', 'fresh').runtime, { providerId: 'mine', modelId: 'current' })
    page.dispose()
  `)
})

test('refocusing a draft cannot replace its account catalog with a changed default', () => {
  phoneScreen(twoPages + `
    const get = client.get
    configured = true
    client.get = (path, options) => path === '/api/providers' && configured
      ? Promise.resolve({ activeId: 'mine', providers: [{ id: 'mine', hasModelCatalog: true }] }) : get(path, options)
    focused = false
    page.render()
    focused = true
    page.render()
    await tick()
    assert.equal(box().runtime.providerId, 'mine')
    box().onDraft('keep me')
    focused = false
    page.render()
    configured = false
    focused = true
    page.render()
    await tick()
    assert.equal(box().runtime.providerId, 'mine')
    check('keep me')
    page.dispose()
  `)
})

test('refocusing the same connection keeps the chosen model and revokes earlier model and send callbacks', () => {
  phoneScreen(twoPages + `
    box().onDraft('start')
    const oldSend = box().onSend
    const oldSheet = view(RunSheet)
    oldSheet.onRuntime({ providerId: 'mine', modelId: 'chosen' })
    oldSend()
    assert.equal(reads.length, 0)
    focused = false
    page.render()
    focused = true
    page.render()
    oldSheet.onRuntime({ providerId: 'mine', modelId: 'late' })
    await tick()
    assert.equal(box().runtime.modelId, 'chosen')
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    creates[0].resolve({ sessionId: 'fresh' })
    await tick()
    assert.deepEqual(peekPendingTask(host.id, 'fresh').runtime, { providerId: 'mine', modelId: 'chosen' })
    page.dispose()
  `)
})

test('a model retry belongs to its failed read and cannot replace a newer connection or selection', () => {
  phoneScreen(`
    route.host = '@phone'
    const models = []
    route.readModel = signal => new Promise((resolve, reject) => models.push({ signal, resolve, reject }))
  ` + setup + `
    models[0].reject(new Error('offline'))
    await tick()
    const stale = find(page.render(), 'TextButton', '重新读取默认模型').props.onPress
    client = connection()
    box()
    stale()
    box()
    assert.equal(models.length, 2)
    assert.equal(models[1].signal.aborted, false)
    models[1].reject(new Error('offline again'))
    await tick()
    const retry = find(page.render(), 'TextButton', '重新读取默认模型').props.onPress
    retry()
    retry()
    box()
    assert.equal(models.length, 3)
    box().onSend()
    assert.equal(creates.length, 0)
    view(RunSheet).onRuntime({ providerId: 'mine', modelId: 'manual' })
    models[2].resolve({ providerId: 'mine', model: { id: 'late' } })
    await tick()
    retry()
    assert.equal(box().runtime.modelId, 'manual')
    assert.equal(models.length, 3)
    assert.equal(view('InlineError').text, '')
    assert.equal(box().draft, 'start')
    page.dispose()
  `)
})

test('new task keeps an offline model read editable and accepts a subsequent explicit selection', () => {
  phoneScreen(`
    route.host = '@phone'
    route.readModel = () => Promise.reject(new Error('offline'))
  ` + setup + `
    box().onSend()
    await tick()
    assert.equal(creates.length, 0)
    assert.equal(box().disabled, false)
    assert.match(view('InlineError').text, /offline/)
    box().onDraft('edited')
    view(RunSheet).onRuntime({ providerId: 'mine', modelId: 'manual' })
    box().onSend()
    await tick()
    assert.equal(creates.length, 1)
    creates[0].resolve({ sessionId: 'fresh' })
    await tick()
    const task = peekPendingTask('@phone', 'fresh')
    assert.equal(task.runtime.modelId, 'manual')
    assert.equal(task.content, 'edited')
    page.dispose()
  `)
})

test('a new task keeps the draft until a conflicting model provider has been resolved', () => {
  phoneScreen("route.host = '@phone'; route.currentProvider = 'elsewhere'\n" + setup + `
    assert.match(view('InlineError').text, /服务商已切换/)
    assert.equal(box().runtime, undefined)
    assert.equal(box().disabled, false)
    box().onSend()
    await tick()
    assert.equal(view(RunSheet).visible, true)
    assert.equal(creates.length, 0)
    assert.equal(box().draft, 'start')
    view(RunSheet).onRuntime({ providerId: 'mine', modelId: 'explicit' })
    box().onSend()
    await tick()
    assert.equal(creates.length, 1)
    creates[0].resolve({ sessionId: 'mine' })
    await tick()
    assert.equal(peekPendingTask('@phone', 'mine').runtime.modelId, 'explicit')
    page.dispose()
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

const permissions = `
  box().onOpenRun()
  const sheet = screen(RunSheet)
  const render = () => sheet.render(view(RunSheet))
  const choose = id => {
    const rows = find(render(), 'Group').props.children
    rows.flatMap(row => row.props.children).find(item => item?.props.id === id).props.onPress()
  }
  const prompt = id => {
    choose(id)
    assert.equal(alerts.length, 1)
    return alerts.pop()[2][1].onPress
  }
`

test('web confirms once inside the new task sheet and discards a decision after switching projects', () => {
  phoneScreen(setup + permissions + `
    require('react-native').Platform.OS = 'web'
    const button = title => find(render(), 'Button', title).props.onPress
    choose('bypassPermissions')
    assert.equal(render().props.title, '启用全权限？')
    assert.match(find(render(), 'Callout').props.children, /project/)
    const old = button('启用全权限')
    where().onPath('/other')
    assert.equal(render().props.title, '运行方式')
    old()
    assert.equal(view(RunSheet).mode, 'default')
    choose('auto')
    button('取消')()
    assert.equal(view(RunSheet).mode, 'default')
    choose('bypassPermissions')
    assert.match(find(render(), 'Callout').props.children, /other/)
    button('启用全权限')()
    assert.equal(render().props.title, '运行方式')
    assert.equal(view(RunSheet).mode, 'bypassPermissions')
    assert.deepEqual(alerts, [])
    sheet.dispose()
    page.dispose()
  `)
})

test.each(['bypassPermissions', 'auto'])('a confirmed %s belongs to the paired directory and connection', mode => {
  phoneScreen("route.mode = 'acceptEdits'\n" + setup + permissions + `
    const mode = ${JSON.stringify(mode)}
    prompt(mode)()
    where().onPath('/project/')
    assert.equal(view(RunSheet).mode, mode)
    where().onPath('/other')
    box().onDraft('draft-B')
    assert.equal(view(RunSheet).mode, 'acceptEdits')
    assert.equal(box().run.risk, 'normal')
    assert.equal(alerts.length, 0)
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    assert.deepEqual(creates[0].input, { workDir: '/other', permissionMode: 'acceptEdits' })
    creates[0].reject(new ApiError('rejected', 400))
    await tick()
    prompt(mode)()
    client = connection()
    assert.equal(view(RunSheet).mode, 'acceptEdits')
    await tick()
    assert.equal(view(RunSheet).mode, 'acceptEdits')
    prompt(mode)()
    box().onSend()
    reads[1].resolve(repo)
    await tick()
    assert.deepEqual(creates[1].input, { workDir: '/other', permissionMode: mode })
    creates[1].resolve({ sessionId: 'B' })
    await tick()
    assert.equal(peekPendingTask(host.id, 'B').content, 'draft-B')
    assert.equal(alerts.length, 0)
    sheet.dispose()
    page.dispose()
  `)
})

test('equivalent Windows paths keep the draft and approval, and submit the chosen spelling', () => {
  phoneScreen("route.dir = 'C:/Work/App'\n" + setup + permissions + `
    const accept = prompt('bypassPermissions')
    const selected = 'c:\\\\work\\\\APP\\\\'
    where().onPath(selected)
    render()
    accept()
    assert.equal(box().draft, 'start')
    assert.equal(view(RunSheet).mode, 'bypassPermissions')
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    assert.deepEqual(creates[0].input, { workDir: selected, permissionMode: 'bypassPermissions' })
    creates[0].resolve({ sessionId: 'same' })
    await tick()
    sheet.dispose()
    page.dispose()
  `)
})

test('a delayed confirmation cannot follow a changed directory, a round trip, or a new connection', () => {
  phoneScreen("route.mode = 'acceptEdits'\n" + setup + permissions + `
    const first = prompt('bypassPermissions')
    where().onPath('/other')
    render()
    first()
    assert.equal(view(RunSheet).mode, 'acceptEdits')
    const second = prompt('auto')
    where().onPath('/project')
    render()
    where().onPath('/other')
    render()
    second()
    assert.equal(view(RunSheet).mode, 'acceptEdits')
    const third = prompt('bypassPermissions')
    client = connection()
    render()
    third()
    await tick()
    assert.equal(view(RunSheet).mode, 'acceptEdits')
    sheet.dispose()
    page.dispose()
  `)
})

test('a delayed tap from before a downgrade cannot create a more privileged task', () => {
  phoneScreen(setup + permissions + `
    prompt('bypassPermissions')()
    const previous = box().onSend
    choose('default')
    previous()
    assert.equal(view(RunSheet).mode, 'default')
    previous()
    assert.equal(reads.length, 0)
    box().onSend()
    reads[0].resolve(repo)
    await tick()
    assert.equal(creates[0].input.permissionMode, 'default')
    creates[0].resolve({ sessionId: 'normal' })
    await tick()
    sheet.dispose()
    page.dispose()
  `)
})

test('filling the default directory revokes explicit elevation and keeps a later manual downgrade', () => {
  phoneScreen("route.dir = ''; route.mode = 'bypassPermissions'\n" + mounted + `
    box()
    await tick()
  ` + permissions + `
    assert.equal(view(RunSheet).mode, 'bypassPermissions')
    choose('plan')
    prompt('auto')()
    where().onPath('/custom')
    assert.equal(view(RunSheet).mode, 'plan')
    prompt('bypassPermissions')()
    view(RunSheet).profile.onChange('lean')
    where().onPath('/lean')
    assert.equal(view(RunSheet).mode, 'default')
    prompt('auto')()
    choose('default')
    where().onPath('/other')
    assert.equal(view(RunSheet).mode, 'default')
    assert.equal(alerts.length, 0)
    sheet.dispose()
    page.dispose()
  `)
})

test('typing a phone project or picking a recent one retains the message but not another project’s elevation', () => {
  phoneScreen(`
    route.host = '@phone'
    route.mode = 'acceptEdits'
    route.projects = [{ realPath: '/private/project/旅行', projectName: '旅行' }]
  ` + setup + permissions + `
    view('FieldRow').onChangeText('笔记')
    prompt('bypassPermissions')()
    view('FieldRow').onChangeText(' 笔记 ')
    assert.equal(view(RunSheet).mode, 'bypassPermissions')
    view('FieldRow').onChangeText('新笔记')
    assert.equal(view(RunSheet).mode, 'acceptEdits')
    prompt('auto')()
    choice('旅行').onPress()
    assert.equal(view(RunSheet).mode, 'acceptEdits')
    assert.equal(box().draft, 'start')
    box().onSend()
    await tick()
    assert.deepEqual(creates[0].input, { workDir: '/private/project/旅行', permissionMode: 'acceptEdits' })
    creates[0].resolve({ sessionId: 'local' })
    await tick()
    assert.equal(peekPendingTask(host.id, 'local').content, 'start')
    sheet.dispose()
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

test.each([
  { kind: 'echoflow-main-free', freeModels: ['other'] },
  { kind: 'echoflowsihub-app-oauth', models: [{ id: 'other', protocol: 'anthropic_messages' }] },
  { kind: 'echoflow-main-free' },
  { kind: 'echoflowsihub-app-oauth' },
])('a legacy LAN model missing from the inline $kind list cannot launch a new task', source => {
  phoneScreen(`
    route.providers = { activeId: 'mine', providers: [{ id: 'mine', models: { main: 'model' },
      credentialSource: ${JSON.stringify(source)} }] }
    route.catalog = { provider: { id: 'mine' }, models: [{ id: 'model', name: 'stale' }] }
  ` + mounted + `
    host.auth = 'lan'
    box().onDraft('start')
    await tick()
    box().onSend()
    reads[0]?.resolve(repo)
    await tick()
    assert.equal(creates.length, 0)
    assert.equal(reads.length, 0)
    assert.match(view('InlineError').text, /重新选择/)
    assert.equal(box().draft, 'start')
    page.dispose()
  `)
})
