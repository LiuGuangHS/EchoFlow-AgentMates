import { execFileSync } from 'node:child_process'
import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

test('a pending team operation or open picker blocks dismissal while offline reviews and read-only status stay accessible', () => {
  phoneScreen(`
    stub('./src/ui/EffortControl', 'EffortControl')
    stub('./src/ui/RuntimePicker', 'RuntimeSheet')
    stub('./src/ui/decision/parts', 'NoteInput', 'QuietButton')
    stub('./src/ui/newtask/ChoiceRow', 'ChoiceRow')
    const { TeamPlanSheet } = require('./src/ui/team/TeamPlanSheet')
    const { TeamControlSheet } = require('./src/ui/team/TeamControlSheet')
    const plan = { teamName: '审阅', members: [], tasks: [], leaderRuntime: { modelId: 'fixture' } }
    const review = screen(TeamPlanSheet)
    const control = screen(TeamControlSheet)
    let closed = 0
    const client = { get: async () => ({ providers: [] }) }
    const view = (pending, ready = true) => review.render({ visible: true, plan, team: { pending },
      client: ready ? client : null, ready, onClose() { closed++ } }).props
    for (const kind of ['edit', 'approve', 'return', 'cancel']) {
      const sheet = view(kind)
      assert.equal(sheet.dismissable, false, kind)
      assert.equal(sheet.left.props.disabled, true)
      sheet.left.props.onPress()
    }
    assert.equal(closed, 0)
    plan.members = ['A', 'B'].map(name => ({ id: name, name, runtime: plan.leaderRuntime }))
    const members = view(null).children.find(child => child?.props?.title === '成员')
    members.props.right.props.onPress()
    const nested = view(null)
    const picker = find({ props: nested }, 'RuntimeSheet')
    assert.equal(picker.props.visible, true)
    assert.equal(nested.dismissable, false)
    assert.equal(nested.left.props.disabled, true)
    nested.left.props.onPress()
    nested.onClose()
    assert.equal(closed, 0)
    picker.props.onClose()
    for (const ready of [false, true]) {
      const sheet = view(null, ready)
      assert.notEqual(sheet.dismissable, false)
      assert.ok(!sheet.left.props.disabled)
      sheet.left.props.onPress()
    }
    assert.equal(closed, 2)
    const status = (pending, state) => control.render({ team: { pending, plan: { ...plan, state: 'running' },
      control: { state, members: [] } }, ready: false }).props
    for (const kind of ['pause', 'resume']) assert.equal(status(kind, 'running').dismissable, false)
    for (const state of ['read_only', 'pausing', 'resuming']) assert.notEqual(status(null, state).dismissable, false)
    review.dispose()
    control.dispose()
  `)
})

test('a released member can receive another instruction without a second resume', () => {
  phoneScreen(`
    const { TeamControlSheet } = require('./src/ui/team/TeamControlSheet')
    const member = { id: 'reader', sessionId: 'one', name: 'Reader', selectable: false, state: 'stopped', requestIds: [] }
    const team = {
      plan: { state: 'running', teamName: 'Review', tasks: [] },
      control: { state: 'running', members: [member] },
    }
    const sheet = screen(TeamControlSheet)
    const show = (ready = true) => sheet.render({ team, ready })
    const released = show()
    assert.match(JSON.stringify(released), /发消息可从上次对话继续/)
    assert.equal(find(released, 'Button'), undefined)
    assert.equal(find(released, 'Pressable').props.disabled, true)
    assert.doesNotMatch(JSON.stringify(show(false)), /发消息可从上次对话继续|连上电脑/)
    for (const state of ['paused', 'resuming', 'running', 'waiting_approval', 'completed', 'unknown']) {
      member.state = state
      assert.doesNotMatch(JSON.stringify(show()), /发消息可从上次对话继续/)
    }
    sheet.dispose()
  `)
})

test('remote team status stays readable without pause or resume and a LAN connection keeps both controls', () => {
  phoneScreen(`
    const react = require('react')
    mock.module('react', () => ({ ...react, useSyncExternalStore: (_subscribe, read) => read() }))
    mock.module('expo-crypto', () => ({ randomUUID: () => 'fixture', getRandomValues: bytes => bytes }))
    const { TeamControlSheet } = require('./src/ui/team/TeamControlSheet')
    const { useTeamPlan } = require('./src/ui/team/useTeamPlan')
    const posts = []
    const plan = { teamName: 'fixture', sessionId: 'lead', planId: 'plan', incarnationId: 'team', revision: 1,
      state: 'running', tasks: [{ ownerId: 'reader', subject: 'Read changes' }] }
    const members = [
      { id: 'reader', sessionId: 'one', name: 'Reader', selectable: true, state: 'paused', requestIds: [] },
      { id: 'writer', sessionId: 'two', name: 'Writer', selectable: false, state: 'running', requestIds: [] },
      { id: 'approver', sessionId: 'three', name: 'Approver', selectable: false, state: 'waiting_approval', requestIds: ['request'] },
    ]
    const client = (auth, state) => ({
      host: { auth },
      get: async () => ({ plan, control: { state, revision: 1, members } }),
      post: async path => { posts.push(path) },
    })
    const hook = screen(useTeamPlan)
    const sheet = screen(TeamControlSheet)
    async function load(auth, state = 'partial') {
      const props = { client: client(auth, state), sessionId: 'lead', ready: true, turnActive: false }
      hook.render(props)
      await tick()
      const team = hook.render(props)
      assert.equal(team.control, hook.render(props).control)
      return team
    }
    const remote = await load('remote')
    const view = sheet.render({ team: remote, ready: true })
    assert.match(JSON.stringify(view), /Read changes/)
    assert.match(JSON.stringify(view), /部分成员需要核对/)
    assert.match(JSON.stringify(view), /请先在会话中处理审批/)
    assert.equal(remote.control.members, members)
    assert.equal(find(view, 'Button'), undefined)
    assert.doesNotMatch(JSON.stringify(view), /checkbox|可选/)
    assert.equal(await remote.controlTeam('pause'), false)
    assert.equal(await remote.controlTeam('resume', ['one']), false)
    const paused = await load('remote', 'paused')
    assert.notEqual(paused.control.state, 'paused')
    const pausedView = sheet.render({ team: paused, ready: true })
    assert.match(JSON.stringify(pausedView), /fixture · 已暂停/)
    assert.equal(find(pausedView, 'Button'), undefined)
    assert.deepEqual(posts, [])
    const local = await load('lan')
    const localView = sheet.render({ team: local, ready: true })
    assert.ok(find(localView, 'Button', '暂停团队…'))
    find(localView, 'Pressable').props.onPress()
    const selected = sheet.render({ team: local, ready: true })
    assert.equal(find(selected, 'Button', '恢复选中的 1 名成员').props.disabled, false)
    sheet.dispose()
    hook.dispose()
  `)
})

const cardSetup = `
  const react = require('react')
  mock.module('react', () => ({ ...react, useSyncExternalStore(subscribe, read) {
    effect(() => subscribe(() => {}), [subscribe])
    return read()
  } }))
`

test('the pending cleanup card asks for confirmation before retrying', () => {
  phoneScreen(cardSetup + `
    const { TeamPlanCard } = require('./src/ui/team/TeamPlanCard')
    const calls = []
    const card = screen(TeamPlanCard)
    const tree = card.render({
      plan: { teamName: 'fixture', pendingEnd: { version: 1 } }, surface: 'interrupted', ready: true,
      team: { pending: null, act: action => calls.push(action) },
    })
    find(tree, 'Button', '重试结束团队').props.onPress()
    assert.deepEqual(calls, [])
    alerts[0][2].find(option => option.style === 'destructive').onPress()
    assert.deepEqual(calls, ['end'])
    card.dispose()
  `)
})

test.each(['@phone', 'desk'])('中断卡只向同设备工作区交接原主会话，恢复由用户另行确认 %s', hostId => {
  phoneScreen(cardSetup + `
    const { router } = require('expo-router')
    router.dismissTo = path => navigation.push(path)
    const { bindWorkspaceSettings } = require('./src/ui/navigation')
    const { TeamPlanCard } = require('./src/ui/team/TeamPlanCard')
    const { ApiClient } = require('./src/core/client')
    const id = ${JSON.stringify(hostId)}
    const sessionId = '5c48c5e4-a8e3-4087-aecc-0d07649272e1'
    const plan = { teamName: 'Board', state: 'interrupted', sessionId, planId: 'p', incarnationId: 'run', revision: 4 }
    const calls = [], opened = [], drafts = new Map()
    const client = new ApiClient({ id, auth: 'lan', url: 'http://127.0.0.1:3457' }, 'fixture', {
      localInstanceId: id === '@phone' ? 'local' : undefined,
      fetch: async (url, init) => {
        calls.push([init.method, new URL(url).pathname])
        return Response.json({ plan })
      },
    })
    const workspace = { client, sessionId, isCurrent: () => true }
    const team = { plan, pending: null, act: action => calls.push(action), controlTeam: action => calls.push(action) }
    const card = screen(TeamPlanCard)
    const view = (changes = {}) => card.render({ plan, surface: 'interrupted', ready: true, team, workspace, ...changes })
    const recovery = changes => find(view(changes), 'Button', '去工作区恢复团队')
    const bind = host => bindWorkspaceSettings(host, () => assert.fail(), { drafts, open: target => opened.push(target) })
    assert.equal(recovery(), undefined)
    bind('other')
    assert.equal(recovery(), undefined)
    const release = bind(id)
    assert.ok(find(view(), 'Button', '结束团队'))
    for (const changes of [
      { workspace: undefined }, { ready: false }, { team: { ...team, pending: 'end' } },
      { hostId: 'another' },
      { workspace: { ...workspace, sessionId: 'another' } },
      { workspace: { ...workspace, client: { host: { id, auth: 'remote' } } } },
      { workspace: { ...workspace, client: { host: { id, auth: 'lan', page: true } } } },
    ]) assert.equal(recovery(changes), undefined)
    const ending = { ...plan, pendingEnd: { version: 1 } }
    assert.equal(recovery({ plan: ending, team: { ...team, plan: ending } }), undefined)
    const legacy = { ...plan, sessionId: 'lead' }
    assert.equal(recovery({ plan: legacy, team: { ...team, plan: legacy }, workspace: { ...workspace, sessionId: 'lead' } }), undefined)
    const beforeDraft = recovery()
    drafts.set(id + ':' + sessionId, '留在原生')
    await beforeDraft.props.onPress()
    assert.equal(recovery(), undefined)
    assert.equal(drafts.get(id + ':' + sessionId), '留在原生')
    drafts.clear()
    const { putPendingTask, takePendingTask } = require('./src/core/pendingTask')
    const task = putPendingTask(id, sessionId, { content: '尚未首发', attachments: [] })
    assert.equal(recovery(), undefined)
    assert.equal(takePendingTask(id, sessionId, task), true)
    assert.deepEqual(calls, [])
    const button = recovery()
    await Promise.all([button.props.onPress(), button.props.onPress()])
    assert.deepEqual(calls, [['GET', '/api/teams/session/' + sessionId + '/plan']])
    assert.deepEqual(opened, [{ type: 'session', sessionId }])
    assert.deepEqual(navigation, ['/'])
    release()
    card.dispose()
  `)
})

test('中断卡拒绝同名新团队、过期回执、旧主机和换机后的迟到交接', () => {
  phoneScreen(cardSetup + `
    const { router } = require('expo-router')
    router.dismissTo = path => navigation.push(path)
    const { bindWorkspaceSettings } = require('./src/ui/navigation')
    const { TeamPlanCard } = require('./src/ui/team/TeamPlanCard')
    const { ApiError } = require('./src/core/client')
    const sessionId = '5c48c5e4-a8e3-4087-aecc-0d07649272e1'
    const plan = { teamName: 'Board', state: 'interrupted', sessionId, planId: 'p', incarnationId: 'run', revision: 4 }
    const opened = [], requests = [], drafts = new Map()
    const release = bindWorkspaceSettings('desk', () => assert.fail(), { drafts, open: target => opened.push(target) })
    let reply, current = true
    const client = { host: { id: 'desk', auth: 'lan' }, get: async (path, { signal }) => {
      requests.push(signal)
      if (reply instanceof Error) throw reply
      return { plan: await reply }
    } }
    const workspace = { client, sessionId, isCurrent: () => current }
    const card = screen(TeamPlanCard)
    const render = (target = workspace, record = plan) => card.render({
      plan: record, surface: 'interrupted', ready: true, team: { plan: record, pending: null }, workspace: target,
    })
    const press = () => find(render(), 'Button', '去工作区恢复团队').props.onPress
    for (const change of [
      { sessionId: 'other' }, { planId: 'other' }, { teamName: 'other' }, { incarnationId: 'new' },
      { revision: 5 }, { pendingEnd: {} }, { state: 'running' },
    ]) {
      reply = { ...plan, ...change }
      await press()()
      assert.ok(find(render(), 'InlineError').props.text)
    }
    for (const status of [401, 403, 404, 405]) {
      reply = new ApiError('unavailable', status)
      await press()()
      assert.ok(find(render(), 'InlineError').props.text)
    }
    const oldPress = press()
    render(workspace, { ...plan, incarnationId: 'new' })
    await oldPress()
    assert.equal(requests.length, 11)
    const waiting = Promise.withResolvers()
    reply = waiting.promise
    const inFlight = press()()
    assert.equal(find(render(), 'Button', '结束团队').props.disabled, true)
    drafts.set('desk:' + sessionId, '另一页的草稿')
    waiting.resolve(plan)
    await inFlight
    assert.equal(drafts.get('desk:' + sessionId), '另一页的草稿')
    assert.deepEqual(opened, [])
    drafts.clear()
    for (const change of ['client', 'revoked', 'dispose']) {
      const delayed = Promise.withResolvers()
      reply = delayed.promise
      const before = requests.length
      const checking = press()()
      assert.equal(requests.length, before + 1)
      const signal = requests.at(-1)
      assert.equal(signal.aborted, false)
      if (change === 'client') render({ ...workspace, client: { ...client } })
      if (change === 'revoked') current = false
      if (change === 'dispose') card.dispose()
      delayed.resolve(plan)
      await checking
      if (change !== 'revoked') assert.equal(signal.aborted, true)
      current = true
    }
    assert.deepEqual(opened, [])
    assert.deepEqual(navigation, [])
    release()
  `)
})

test.each(['@phone', 'desk'])('同号工作区重复登记后，旧卡片、结束确认和未完成的交接全部失效 %s', hostId => {
  phoneScreen(cardSetup + `
    const { router } = require('expo-router')
    router.dismissTo = path => navigation.push(path)
    const { bindWorkspaceSettings } = require('./src/ui/navigation')
    const { TeamPlanCard } = require('./src/ui/team/TeamPlanCard')
    const id = ${JSON.stringify(hostId)}
    const sessionId = '5c48c5e4-a8e3-4087-aecc-0d07649272e1'
    const plan = { teamName: 'Board', state: 'interrupted', sessionId, planId: 'p', incarnationId: 'run', revision: 4 }
    const opened = [], writes = [], reads = []
    const team = { plan, pending: null, act: async action => { writes.push(action); return false } }
    const client = { host: { id, auth: 'lan' }, get: async (_, { signal }) => {
      const reply = Promise.withResolvers()
      reads.push({ reply, signal })
      return { plan: await reply.promise }
    } }
    const workspace = { client, sessionId, isCurrent: () => true }
    // 保持同一连接、同一组回调和草稿对象，只替换工作区登记。
    const targets = { drafts: new Map(), open: target => opened.push(target) }
    const bind = () => bindWorkspaceSettings(id, assert.fail, targets)
    const card = screen(TeamPlanCard)
    const render = () => card.render({ plan, team, ready: true, surface: 'interrupted', hostId: id, workspace })
    const recover = () => find(render(), 'Button', '去工作区恢复团队').props.onPress
    const end = () => find(render(), 'Button', '结束团队').props.onPress
    const confirm = () => alerts.at(-1)[2].find(option => option.style === 'destructive').onPress
    const releaseFirst = bind()
    const oldPress = recover(), oldEnd = end()
    oldEnd()
    const oldConfirm = confirm()
    const releaseSecond = bind()
    releaseFirst()
    const retired = oldPress()
    oldEnd()
    oldConfirm()
    assert.equal(reads.length, 0)
    await retired
    assert.equal(alerts.length, 1)
    assert.deepEqual(writes, [])
    const inFlight = recover()()
    assert.equal(reads.length, 1)
    releaseSecond()
    const releaseThird = bind()
    reads[0].reply.resolve(plan)
    await inFlight
    assert.deepEqual(opened, [])
    assert.deepEqual(navigation, [])
    const fresh = recover()
    const expired = oldPress()
    oldConfirm()
    assert.equal(reads.length, 1)
    await expired
    assert.deepEqual(writes, [])
    end()()
    const replaced = confirm()
    end()()
    const accepted = confirm()
    replaced()
    assert.deepEqual(writes, [])
    accepted()
    accepted()
    assert.deepEqual(writes, ['end'])
    const next = fresh()
    reads[1].reply.resolve(plan)
    await next
    assert.deepEqual(opened, [{ type: 'session', sessionId }])
    assert.deepEqual(navigation, ['/'])
    releaseThird()
    card.dispose()
  `)
})

test('只提供结束的卡片也隔离旧弹框，换绑后可以重新确认原有操作', () => {
  phoneScreen(cardSetup + `
    const { bindWorkspaceSettings } = require('./src/ui/navigation')
    const { TeamPlanCard } = require('./src/ui/team/TeamPlanCard')
    const plan = { state: 'interrupted', teamName: 'Board', pendingEnd: { version: 1 } }
    const writes = []
    const team = { plan, pending: null, act: action => writes.push(action) }
    const card = screen(TeamPlanCard)
    const render = () => card.render({ plan, team, surface: 'interrupted', hostId: 'desk', ready: true })
    const show = () => {
      const tree = render()
      assert.equal(find(tree, 'Button', '去工作区恢复团队'), undefined)
      find(tree, 'Button', '重试结束团队').props.onPress()
      return alerts.at(-1)[2].find(option => option.style === 'destructive').onPress
    }
    const standalone = show()
    const release = bindWorkspaceSettings('desk', assert.fail)
    standalone()
    const first = show()
    release()
    const detach = bindWorkspaceSettings('desk', assert.fail)
    first()
    const cancelled = show()
    alerts.at(-1)[2].find(option => option.style === 'cancel').onPress()
    cancelled()
    assert.deepEqual(writes, [])
    show()()
    assert.deepEqual(writes, ['end'])
    const stale = show()
    card.dispose()
    stale()
    assert.deepEqual(writes, ['end'])
    detach()
  `)
})

test('the real chat page keeps the composer and Stop while a team plan waits, pops the sheet once per plan, and confirms an approval', () => {
  // Same harness as the other real-chat-page tests: native views become strings,
  // hooks are deterministic, and useTeamPlan returns whatever plan the case sets.
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    const React = require(${JSON.stringify(import.meta.resolve('react'))})
    let cursor = 0, slots = [], running = false, plan = null, membersStopped = false
    const sent = []
    const native = { state: {}, send(message) { sent.push(message); return true }, scrollToOffset() {} }
    mock.module(${JSON.stringify(import.meta.resolve('react'))}, () => ({
      ...React, default: React,
      useState(initial) {
        const id = cursor++
        if (!(id in slots)) { const value = typeof initial === 'function' ? initial() : initial; slots[id] = value === 'connecting' ? 'ready' : value }
        const value = slots[id]
        return [value && Array.isArray(value.items) ? { ...value, turnActive: running, ...native.state } : value, next => { slots[id] = typeof next === 'function' ? next(slots[id]) : next }]
      },
      useRef(initial) { const id = cursor++; if (!(id in slots)) slots[id] = { current: initial === null ? native : initial }; return slots[id] },
      useMemo: fn => fn(), useCallback: fn => fn, useEffect: () => {}, useLayoutEffect: () => {}, useEffectEvent: fn => fn,
    }))
    mock.module('react-native', () => ({ View: 'View', Image: 'Image', TextInput: 'TextInput', Pressable: 'Pressable', ScrollView: 'ScrollView', FlatList: 'FlatList', Platform: { OS: 'ios' }, AppState: {} }))
    mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 44, bottom: 34 }) }))
    mock.module('expo-router', () => ({ router: {}, useFocusEffect: () => {}, useLocalSearchParams: () => ({ id: 'team-review', host: 'fixture' }) }))
    mock.module('expo-clipboard', () => ({}))
    mock.module('expo-crypto', () => ({ getRandomValues: array => array, randomUUID: () => 'fixture-uuid' }))
    mock.module('expo-network', () => ({ addNetworkStateListener: () => ({ remove() {} }) }))
    mock.module(${JSON.stringify(import.meta.resolve('../../state/api'))}, () => ({ hostLinkFor: () => undefined, nativeSocketFactory: () => ({}), watchDeviceNetwork: () => () => {} }))
    mock.module(${JSON.stringify(import.meta.resolve('../../state/AppContext'))}, () => ({
      useApp: () => ({ drafts: new Map(), registry: { hosts: [], selectedId: 'fixture' } }),
      useConnection: () => ({ client: null, host: { name: 'Fixture', auth: 'lan' } }),
    }))
    mock.module(${JSON.stringify(import.meta.resolve('../../state/DashboardContext'))}, () => ({ useDashboard: () => ({ snapshot: null }) }))
    mock.module(${JSON.stringify(import.meta.resolve('../../core/useComputerUse'))}, () => ({ useComputerUse: () => ({ enabled: true }) }))
    mock.module(${JSON.stringify(import.meta.resolve('../../core/sessionActivity'))}, () => ({ teamMembersAllStopped: () => membersStopped, useSessionActivity: () => ({ runningCount: 0 }) }))
    mock.module(${JSON.stringify(import.meta.resolve('../kit'))}, () => ({
      ...Object.fromEntries(['ActionMenu', 'Button', 'Callout', 'Card', 'Group', 'FloatingButton', 'InlineError', 'Input', 'Mono', 'NavBar', 'ScreenView', 'Spinner', 'Toast', 'Icon', 'Sheet', 'TextButton', 'CodeBlock', 'DiffView'].map(name => [name, name])),
      goBack() {}, useColors: () => ({}),
    }))
    mock.module(${JSON.stringify(import.meta.resolve('../Text'))}, () => ({ Text: 'Text' }))
    mock.module(${JSON.stringify(import.meta.resolve('../theme'))}, () => ({ errorText: String }))
    const views = [
      [${JSON.stringify(import.meta.resolve('../KeyboardViewport'))}, ['KeyboardViewport']],
      [${JSON.stringify(import.meta.resolve('../Approval'))}, ['Approval']],
      [${JSON.stringify(import.meta.resolve('./TeamPlanCard'))}, ['TeamPlanCard']],
      [${JSON.stringify(import.meta.resolve('./TeamPlanSheet'))}, ['TeamPlanSheet']],
      [${JSON.stringify(import.meta.resolve('../ChatComposer'))}, ['ChatComposer']],
      [${JSON.stringify(import.meta.resolve('../Message'))}, ['Message']],
      [${JSON.stringify(import.meta.resolve('../compose/RunSheet'))}, ['RunSheet', 'AntigravitySheet']],
      [${JSON.stringify(import.meta.resolve('../activity/ActivityCapsule'))}, ['ActivityCapsule']],
      [${JSON.stringify(import.meta.resolve('../activity/ActivitySheet'))}, ['ActivitySheet']],
      [${JSON.stringify(import.meta.resolve('../chat/StatusCaption'))}, ['StatusCaption']],
      [${JSON.stringify(import.meta.resolve('../SessionChangesCard'))}, ['SessionChangesCard']],
      [${JSON.stringify(import.meta.resolve('../chat/StepGroup'))}, ['StepGroup', 'TurnFold']],
      [${JSON.stringify(import.meta.resolve('../chat/QueuedMessages'))}, ['QueuedMessages']],
      [${JSON.stringify(import.meta.resolve('../chat/OlderHistoryStatus'))}, ['OlderHistoryStatus']],
      [${JSON.stringify(import.meta.resolve('../chat/MessageMenu'))}, ['MessageMenu']],
      [${JSON.stringify(import.meta.resolve('../chat/sheets'))}, ['ConfirmSheet', 'EditResendSheet', 'RenameSheet', 'SelectTextSheet']],
    ]
    for (const [path, names] of views) mock.module(path, () => Object.fromEntries(names.map(name => [name, name])))
    mock.module(${JSON.stringify(import.meta.resolve('../activity/useNow'))}, () => ({ useNow: () => 1 }))
    mock.module(${JSON.stringify(import.meta.resolve('./useTeamPlan'))}, () => ({ useTeamPlan: () => ({ plan, pending: null, error: '', edit: async () => true, act: async () => true }) }))
    mock.module(${JSON.stringify(import.meta.resolve('../chat/ContextSheet'))}, () => ({ ContextMenuHeader: 'ContextMenuHeader', ContextSheet: 'ContextSheet', useContextInspection: () => ({}) }))
    const { default: Chat } = require(${JSON.stringify(import.meta.resolve('../../app/chat/[id]'))})
    function find(node, type) {
      if (!node || typeof node !== 'object') return
      if (node.type === type) return node
      for (const child of [node.props?.children].flat(Infinity)) { const match = find(child, type); if (match) return match }
    }
    function findAll(node, type, out = []) {
      if (!node || typeof node !== 'object') return out
      if (node.type === type) out.push(node)
      for (const child of [node.props?.children].flat(Infinity)) findAll(child, type, out)
      return out
    }
    function page() { cursor = 0; const screen = Chat(); return screen.type(screen.props) }
    const review = (patch = {}) => ({ planId: 'p1', revision: 2, state: 'review_pending', teamName: 'taskboard', members: [], tasks: [], ...patch })

    // The lead is still working (an addition to a running team): Stop and typing stay available.
    running = true
    plan = review({ parentPlanId: 'p0' })
    let tree = page()
    const composer = find(tree, 'ChatComposer')
    assert.ok(composer, 'a plan under review must not take the composer away')
    assert.equal(typeof composer.props.onStop, 'function')
    assert.equal(composer.props.busy, true, 'the running turn keeps its Stop button')
    const card = find(composer.props.above, 'TeamPlanCard')
    assert.equal(card?.props.surface, 'review')
    assert.equal(find(tree, 'Approval'), undefined)

    // The sheet pops up once for a newly submitted plan, then only on request.
    tree = page()
    let sheet = find(tree, 'TeamPlanSheet')
    assert.equal(sheet.props.visible, true, 'a newly submitted plan pops the sheet up')
    sheet.props.onClose()
    plan = review({ parentPlanId: 'p0', revision: 3 })
    tree = page()
    assert.equal(find(tree, 'TeamPlanSheet').props.visible, false, 'editing the same plan must not pop it up again')
    find(find(tree, 'ChatComposer').props.above, 'TeamPlanCard').props.onOpen()
    assert.equal(find(page(), 'TeamPlanSheet').props.visible, true)

    // A different plan pops up again; a plan nobody has to act on shows nothing.
    plan = review({ planId: 'p2' })
    page()
    assert.equal(find(page(), 'TeamPlanSheet').props.visible, true)
    plan = review({ planId: 'p2', state: 'running' })
    tree = page()
    assert.equal(find(tree, 'TeamPlanSheet'), undefined)
    assert.equal(find(find(tree, 'ChatComposer').props.above, 'TeamPlanCard'), undefined)

    // Approving: the review card goes away, so a toast says so, the capsule shows the
    // launch and the activity sheet holds a placeholder until members appear.
    plan = review({ planId: 'p4' })
    tree = page()
    plan = review({ planId: 'p4', state: 'launching', members: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] })
    page()
    tree = page()
    assert.equal(find(tree, 'Toast')?.props.text, '已确认，正在启动 3 名成员')
    assert.equal(find(find(tree, 'NavBar').props.right, 'ActivityCapsule')?.props.launching, true)
    assert.equal(find(tree, 'ActivitySheet')?.props.launching, 3)
    assert.equal(find(find(tree, 'ChatComposer').props.above, 'TeamPlanCard'), undefined)
    plan = review({ planId: 'p4', state: 'running', members: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] })
    tree = page()
    assert.equal(find(find(tree, 'NavBar').props.right, 'ActivityCapsule')?.props.launching, false)
    assert.equal(find(tree, 'ActivitySheet')?.props.launching, undefined)

    // The lead's turn ended while approved members still work: the composer key
    // offers Stop (it pauses the team); once every member stopped, it does not.
    running = false
    tree = page()
    assert.equal(find(tree, 'ChatComposer').props.background, true)
    assert.ok(findAll(tree, 'ConfirmSheet').some((sheet) => sheet.props.title === '停止团队？'))
    membersStopped = true
    tree = page()
    assert.equal(find(tree, 'ChatComposer').props.background, false)
    membersStopped = false
    running = true
    assert.equal(find(page(), 'ChatComposer').props.background, false, 'a running turn already offers Stop')

    const stopSheet = () => findAll(page(), 'ConfirmSheet').find(sheet => sheet.props.visible && sheet.props.confirmLabel === '停止')
    running = false
    native.state.stopTurnId = null
    native.state.teamStopApproval = true
    const approval = { requestId: 'first', revision: 1 }
    plan = review({ sessionId: 'team-review', state: 'running', incarnationId: 'old', approvedSnapshot: { ...approval, members: [] } })
    find(page(), 'ChatComposer').props.onStop()
    plan = { ...plan, incarnationId: 'new' }
    stopSheet().props.onConfirm()
    assert.equal(sent.length, 0)
    stopSheet().props.onClose()
    find(page(), 'ChatComposer').props.onStop()
    stopSheet().props.onConfirm()
    const team = { planId: 'p1', incarnationId: 'new' }
    assert.deepEqual(sent.pop(), { type: 'stop_generation', target: { sessionId: 'team-review', turnId: null, team: { ...team, approval } } })

    running = true
    native.state.stopTurnId = 'turn'
    plan = { ...plan, parentPlanId: 'parent', state: 'review_pending', approvedSnapshot: undefined }
    find(page(), 'ActivitySheet').props.onStopTurn()
    assert.deepEqual(sent.pop(), { type: 'stop_generation', target: {
      sessionId: 'team-review', turnId: 'turn', team: { ...team, parentPlanId: 'parent', approval: null },
    } })
    const previousKey = find(page(), 'ActivitySheet').props.stopKey
    find(page(), 'ChatComposer').props.onStop()
    const approved = { requestId: 'approve-writer', revision: 2 }
    plan = { ...plan, state: 'running', revision: 4, approvedSnapshot: { ...approved, members: [{ id: 'writer' }] } }
    assert.notEqual(find(page(), 'ActivitySheet').props.stopKey, previousKey)
    stopSheet().props.onConfirm()
    assert.equal(sent.length, 0)
    stopSheet().props.onClose()
    find(page(), 'ChatComposer').props.onStop()
    stopSheet().props.onConfirm()
    assert.deepEqual(sent.pop(), { type: 'stop_generation', target: {
      sessionId: 'team-review', turnId: 'turn', team: { ...team, parentPlanId: 'parent', approval: approved },
    } })
    native.state.teamStopApproval = false
    find(page(), 'ChatComposer').props.onStop()
    stopSheet().props.onConfirm()
    assert.equal(sent.length, 0)
    assert.ok(stopSheet().props.error)
    stopSheet().props.onClose()
    native.state.stopTurnId = undefined
    find(page(), 'ChatComposer').props.onStop()
    stopSheet().props.onConfirm()
    assert.equal(sent.length, 0)
    assert.ok(stopSheet().props.error)
    stopSheet().props.onClose()
    native.state.stopTurnId = 'turn'
    plan = null
    find(page(), 'ChatComposer').props.onStop()
    native.state.stopTurnId = 'replacement'
    stopSheet().props.onConfirm()
    assert.equal(sent.length, 0)
    stopSheet().props.onClose()
    find(page(), 'ChatComposer').props.onStop()
    stopSheet().props.onConfirm()
    assert.deepEqual(sent.pop().target, { sessionId: 'team-review', turnId: 'replacement' })
    native.state.stopTurnId = undefined
    find(page(), 'ChatComposer').props.onStop()
    stopSheet().props.onConfirm()
    assert.deepEqual(sent.pop(), { type: 'stop_generation' })

    // A failed launch is a card above the composer without the sheet.
    running = false
    plan = review({ planId: 'p3', state: 'launch_failed' })
    tree = page()
    assert.equal(find(find(tree, 'ChatComposer').props.above, 'TeamPlanCard')?.props.surface, 'failed')
    assert.equal(find(tree, 'TeamPlanSheet'), undefined)
  `
  try {
    execFileSync(process.execPath, ['--no-env-file', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    throw new Error(String((error as { stderr?: Buffer }).stderr || error))
  }
})
