import { test } from 'bun:test'
import { phoneScreen } from './test/phoneScreen'

test('only the exact native session with missing material keeps its route after a cold start', () => {
  phoneScreen(`
    const { router } = require('expo-router')
    router.dismissTo = path => navigation.push(path)
    const { bindWorkspaceSettings, canOpenSessionInWorkspace, openSession, openWorkspaceTarget } = require('./src/ui/navigation')
    const { Drafts } = require('./src/state/storage')
    const { clearHostComposers, parkedComposer } = require('./src/ui/chat/queue')
    const { taskDraftStore } = require('./src/ui/newtask/taskDraft')
    const records = new Map()
    const storage = {
      async getItem(key) { return records.get(key) ?? null },
      async setItem(key, data) { records.set(key, data) },
      async removeItem() { assert.fail('routing must not delete files') },
    }
    const host = 'desk'
    const sessionId = 'existing'
    const key = host + ':' + sessionId
    const initial = new Drafts(storage)
    const store = taskDraftStore(initial, host)
    await store.native.load()
    const attachments = [{ id: 'a', type: 'file', name: '附件', data: 'YQ==', bytes: 1 }]
    const draft = store.save({ ...store.load('/项目'), attachments })
    const requestId = '12345678-1234-4123-8123-000000000001'
    store.setRequestId(draft.key, requestId, { requestId, permissionMode: 'default', workDir: '/项目' })
    assert.equal(await store.transfer(draft, sessionId, '/项目', false), 'stored')
    // The unassigned project key is also the string "desk:new". It is not a session receipt.
    store.save({ ...store.load(''), attachments })
    await store.native.flush()
    clearHostComposers(host)
    const opened = []
    const bind = (host, drafts) => bindWorkspaceSettings(host, assert.fail, { drafts, open: target => opened.push(target) })
    const warm = bind(host, initial)
    assert.equal(canOpenSessionInWorkspace(host, sessionId), true)
    warm()
    records.delete('desk.1')
    records.delete('desk.2')
    const original = records.get(host)
    const drafts = new Drafts(storage)
    const native = drafts.native(host)
    await native.load()
    assert.equal(drafts.get(key), undefined)
    assert.equal(parkedComposer(key), undefined)
    assert.equal(native.get(key).missing, true)
    assert.equal(native.get('desk:new').missing, true)
    const release = bind(host, drafts)
    assert.equal(canOpenSessionInWorkspace(host, sessionId), false)
    assert.equal(openWorkspaceTarget(host, { type: 'session', sessionId }), false)
    openSession(host, sessionId)
    assert.deepEqual(navigation.pop(), { pathname: '/chat/[id]', params: { host, id: sessionId } })
    assert.deepEqual(opened, [])
    assert.equal(canOpenSessionInWorkspace(host, 'new'), true)
    assert.equal(canOpenSessionInWorkspace(host, 'another'), true)
    release()
    await drafts.native('other').load()
    const other = bind('other', drafts)
    openSession('other', sessionId)
    other()
    assert.equal(records.get(host), original)
    const future = JSON.stringify({ ...JSON.parse(original), version: 2 })
    records.set(host, future)
    const unsupported = new Drafts(storage)
    await unsupported.native(host).load()
    const unknown = bind(host, unsupported)
    assert.equal(unsupported.native(host).ready, false)
    assert.equal(canOpenSessionInWorkspace(host, sessionId), true)
    assert.equal(await unsupported.native(host).flush(), false)
    assert.equal(records.get(host), future)
    unknown()
    const replacement = new Drafts(storage)
    records.set(host, JSON.stringify({ version: 1, preferences: {}, drafts: {}, sessionDrafts: {}, sequence: 0 }))
    await replacement.native(host).load()
    const current = bind(host, replacement)
    openSession(host, sessionId)
    current()
    assert.deepEqual(navigation, ['/', '/'])
    assert.deepEqual(opened, [{ type: 'session', sessionId }, { type: 'session', sessionId }])
    assert.ok(original.includes(requestId))
    assert.equal(native.get(key).creation.requestId, requestId)
  `)
})

test('同号登记按文档失效，旧注销和发送时发生的重绑不能把页面退到新工作区', () => {
  phoneScreen(`
    const { router } = require('expo-router')
    router.dismissTo = path => navigation.push(path)
    const { bindWorkspaceSettings, getWorkspaceBinding, watchWorkspaceBinding, openWorkspaceTarget } = require('./src/ui/navigation')
    const revisions = [], opened = [], drafts = new Map()
    const read = () => getWorkspaceBinding('desk')
    const stop = watchWorkspaceBinding(() => revisions.push(read()))
    let release
    const first = bindWorkspaceSettings('desk', assert.fail, {
      drafts, open(target) {
        opened.push(['first', target])
        release = bindWorkspaceSettings('desk', assert.fail, { drafts, open: value => opened.push(['second', value]) })
      },
    })
    const before = read()
    assert.equal(getWorkspaceBinding('another'), undefined)
    assert.equal(before(), true)
    assert.equal(read(), before)
    const target = { type: 'session', sessionId: 'session' }
    assert.equal(openWorkspaceTarget('desk', target), true)
    assert.equal(before(), false)
    const after = read()
    assert.notEqual(after, before)
    first()
    assert.equal(after(), true)
    assert.deepEqual(revisions, [before, after])
    assert.deepEqual(navigation, [])
    assert.deepEqual(opened, [['first', target]])
    assert.equal(openWorkspaceTarget('desk', target), true)
    assert.deepEqual(opened, [['first', target], ['second', target]])
    assert.deepEqual(navigation, ['/'])
    release()
    assert.equal(after(), false)
    assert.deepEqual(revisions, [before, after, undefined])
    stop()
    bindWorkspaceSettings('desk', assert.fail)()
    assert.equal(revisions.length, 3)
  `)
})

test('配对 LAN 工作区失败重开沿用同一连接，旧交接不能跳到新文档', () => {
  phoneScreen(`
    const react = require('react')
    mock.module('react', () => ({ ...react, useSyncExternalStore(subscribe, read) {
      effect(() => subscribe(() => {}), [subscribe])
      return read()
    } }))
    const { router } = require('expo-router')
    router.dismissTo = path => navigation.push(path)
    mock.module('react-native', () => ({
      AppState, Alert: { alert: assert.fail }, Linking: {}, View: 'View', Platform: { OS: 'android' },
      BackHandler: { addEventListener: () => ({ remove() {} }) },
    }))
    mock.module('./src/ui/kit', () => ({
      useColors: () => ({}), Button: 'Button', Callout: 'Callout', InlineError: 'InlineError',
      Loading: 'Loading', ScreenView: 'ScreenView',
    }))
    mock.module('expo', () => ({ requireNativeView: () => 'WorkspaceView' }))
    mock.module('./src/state/api', () => ({
      watchDeviceNetwork: () => () => {}, nativeSocketFactory: assert.fail,
    }))
    mock.module('./src/state/DashboardContext', () => ({
      useDashboard: () => ({ holdActivityScope: () => () => {} }),
    }))
    stub('./src/ui/home/Dashboard', 'Dashboard')
    stub('./src/ui/chat/BrowserSheet', 'BrowserSheet')
    stub('./src/core/workspaceSave', 'saveFocusedWorkspaceFile')
    const host = { id: 'desk', name: 'Desk', auth: 'lan', url: 'http://192.168.1.10:3457' }
    const sessionId = '5c48c5e4-a8e3-4087-aecc-0d07649272e1'
    const registry = { selectedId: host.id, hosts: [host] }
    const drafts = new (require('./src/state/storage').Drafts)()
    const reply = Promise.withResolvers()
    const client = { host, get: () => reply.promise }
    const connection = { client, host, credential: 'fixture' }
    const app = { ready: true, workspaceAvailable: true, registry, drafts, startPhone: assert.fail }
    mock.module('./src/state/AppContext', () => ({ useApp: () => app, useConnection: () => connection }))
    const { hasWorkspaceTargets, openSession, openWorkspaceSettings } = require('./src/ui/navigation')
    const { TeamPlanCard } = require('./src/ui/team/TeamPlanCard')
    const home = screen(require('./src/ui/home/WorkspaceHome').WorkspaceHome)
    function ready() {
      const document = home.render()
      assert.equal(document.props.client, client)
      assert.equal(app.registry, registry)
      const page = screen(document.type)
      const view = find(page.render(document.props), 'WorkspaceView')
      const posts = []
      view.props.ref.current = { async postMessage(data) { posts.push(JSON.parse(data)) } }
      for (const type of ['hello', 'ready']) view.props.onMessage({ nativeEvent: { data: JSON.stringify({ type }) } })
      assert.equal(hasWorkspaceTargets(host.id), true)
      return { ...page, posts, fail: view.props.onFailure }
    }
    const first = ready()
    const plan = { teamName: 'Board', state: 'interrupted', sessionId, planId: 'p', incarnationId: 'run', revision: 4 }
    const card = screen(TeamPlanCard)
    const tree = card.render({ plan, team: { plan, pending: null }, surface: 'interrupted', ready: true,
      workspace: { client, sessionId, isCurrent: () => true } })
    const pending = find(tree, 'Button', '去工作区恢复团队').props.onPress()
    first.fail()
    assert.equal(hasWorkspaceTargets(host.id), false)
    first.dispose()
    await find(home.render(), 'Button', '重新打开工作区').props.onPress()
    const next = ready()
    reply.resolve({ plan })
    await pending
    assert.deepEqual(first.posts.map(post => post.type), ['welcome'])
    assert.deepEqual(next.posts.map(post => post.type), ['welcome'])
    assert.deepEqual(navigation, [])

    drafts.set(host.id + ':' + sessionId, '原生草稿')
    openSession(host.id, sessionId)
    assert.deepEqual(navigation.pop(), { pathname: '/chat/[id]', params: { id: sessionId, host: host.id } })
    assert.equal(drafts.get(host.id + ':' + sessionId), '原生草稿')
    drafts.delete(host.id + ':' + sessionId)
    openSession(host.id, sessionId)
    assert.equal(openWorkspaceSettings(host.id, 'general', 'effort'), true)
    assert.deepEqual(next.posts.slice(1), [
      { type: 'target', target: { type: 'session', sessionId } },
      { type: 'settings', tab: 'general', control: 'effort' },
    ])
    assert.deepEqual(navigation, ['/', '/'])
    card.dispose()
    next.dispose()
    home.dispose()
  `)
})
