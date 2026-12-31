import { test } from 'bun:test'
import { phoneScreen } from '../ui/test/phoneScreen'

const setup = `
  const { ApiClient } = require('./src/core/client')
  const workstation = { id: 'desk', name: 'Computer', url: 'https://desk.invalid', auth: 'remote' }
  const phone = { id: '@phone', name: 'Phone', url: 'http://127.0.0.1:4501', auth: 'lan' }
  const list = '/api/sessions?limit=500&offset=0'
  const activity = '/api/sessions/mobile-status'
  const calls = []
  const paths = () => calls.splice(0).map(call => call.path)
  function fixture(host, name, instance, credential = 'test-' + name) {
    const replies = {
      [list]: { sessions: [{ id: name, title: name }], total: 1 },
      [activity]: { sessions: [{ id: name, activityState: 'running' }] },
    }
    const client = new ApiClient(host, credential, {
      localInstanceId: instance,
      async fetch(url, init) {
        const path = url.slice(host.url.length)
        calls.push({ name, path, signal: init.signal })
        const result = await replies[path]
        if (!result) throw Error('unexpected request')
        return result instanceof Response ? result : Response.json(result)
      },
    })
    return { client, replies }
  }
  let client
  mock.module('./src/state/AppContext', () => ({ useConnection: () => ({ client }) }))
  const { DashboardProvider } = require('./src/state/DashboardContext')
  const page = screen(DashboardProvider)
  const view = () => page.render().props.value
  function empty(state) {
    assert.equal(state.snapshot, null)
    assert.equal(state.fresh, false)
    assert.equal(state.loading, false)
    assert.equal(state.error, '')
    assert.equal(state.failure, null)
  }
`

test('首帧按实际连接隔离同 ID 换凭据、换址、本机重启和断开重入', () => {
  phoneScreen(setup + `
    const original = fixture(workstation, 'first')
    for (const current of [
      original, fixture(workstation, 'second'),
      fixture({ ...workstation }, 'replaced', undefined, 'test-second'),
      fixture({ ...workstation, url: 'https://moved.invalid' }, 'third', undefined, 'test-second'),
      fixture(phone, 'phone-one', 'launch-1', 'test-phone'),
      fixture(phone, 'phone-two', 'launch-2', 'test-phone'),
    ]) {
      client = current.client
      empty(view())
      assert.equal(view().loading, true)
      await tick()
      const state = view()
      assert.equal(state.snapshot.sessions[0].id, current.replies[list].sessions[0].id)
      assert.equal(state.snapshot.hostId, client.host.id)
      assert.equal(state.fresh, true)
      assert.equal(state.loading, false)
      assert.deepEqual(paths(), [list, activity])
    }
    const last = client
    client = null
    empty(view())
    client = last
    empty(view())
    await tick()
    assert.equal(view().fresh, true)
    assert.deepEqual(paths(), [list, activity])
    page.dispose()
  `)
})

test('同连接故障保留原快照，换连接立即清除失败原因，迟到成功和错误不能覆盖新结果', () => {
  phoneScreen(setup + `
    const privateText = 'Bearer private-key mail@fixture.invalid /private/path body'
    const first = fixture(workstation, 'first')
    client = first.client
    view()
    await tick()
    const before = view()
    first.replies[list] = Response.json({ message: privateText }, { status: 401 })
    before.refresh()
    await tick()
    const failed = view()
    assert.equal(failed.snapshot, before.snapshot)
    assert.equal(failed.fresh, false)
    assert.equal(failed.failure, 'unauthorized')
    assert.ok(failed.error)
    assert.doesNotMatch(failed.error, /private-key|mail@|private|body/)
    paths()
    const pending = []
    for (const name of ['lateSuccess', 'lateError']) {
      const source = fixture(workstation, name)
      const deferred = Promise.withResolvers()
      source.replies[activity] = deferred.promise
      pending.push(deferred)
      client = source.client
      empty(view())
      await tick()
      assert.equal(view().loading, true)
    }
    client = fixture(workstation, 'current').client
    empty(view())
    await tick()
    const oldRequests = calls.filter(call => call.name.startsWith('late') && call.path === activity)
    assert.equal(oldRequests.length, 2)
    assert.ok(oldRequests.every(call => call.signal.aborted))
    const current = view()
    assert.equal(current.snapshot.sessions[0].id, 'current')
    pending[0].resolve({ sessions: [] })
    pending[1].reject(new Error(privateText))
    await tick()
    assert.equal(view().snapshot, current.snapshot)
    assert.equal(view().fresh, true)
    assert.equal(view().failure, null)
    assert.equal(view().error, '')
    assert.deepEqual(paths(), [list, activity, list, activity, list, activity])
    page.dispose()
  `)
})

test('不变连接复用轮询和操作，旧刷新与活动范围释放不向替换连接发请求', () => {
  phoneScreen(setup + `
    client = fixture(workstation, 'first').client
    const first = view()
    await tick()
    for (let i = 0; i < 4; i++) {
      assert.equal(view().refresh, first.refresh)
      assert.equal(view().holdActivityScope, first.holdActivityScope)
      listeners.get('change')('active')
    }
    assert.deepEqual(paths(), [list, activity])
    const releaseOld = first.holdActivityScope()
    first.refresh()
    await tick()
    assert.deepEqual(paths(), [activity])
    client = fixture(workstation, 'second').client
    view()
    await tick()
    assert.deepEqual(paths(), [list, activity])
    first.refresh()
    releaseOld()
    await tick()
    assert.deepEqual(paths(), [])
    const current = view()
    const release = current.holdActivityScope()
    const releaseOther = current.holdActivityScope()
    current.refresh()
    await tick()
    release()
    release()
    await tick()
    assert.deepEqual(paths(), [activity])
    releaseOther()
    await tick()
    assert.deepEqual(paths(), [list, activity])
    page.dispose()
    current.refresh()
    await tick()
    assert.deepEqual(paths(), [])
  `)
})

test('后台换机撤销首读，前台等待聊天恢复期间只同步最后一台设备一次', () => {
  phoneScreen(setup + `
    const { foregroundGate } = require('./src/core/foregroundGate')
    const first = fixture(workstation, 'first')
    const pending = Promise.withResolvers()
    first.replies[list] = pending.promise
    client = first.client
    view()
    assert.equal(view().loading, true)
    AppState.currentState = 'background'
    listeners.get('change')('background')
    assert.ok(calls[0].signal.aborted)
    assert.deepEqual(paths(), [list])
    empty(view())
    client = fixture(workstation, 'second').client
    const previous = view()
    previous.refresh()
    assert.deepEqual(paths(), [])
    const release = foregroundGate.hold()
    AppState.currentState = 'active'
    listeners.get('change')('active')
    client = fixture(workstation, 'last').client
    const last = view()
    previous.refresh()
    last.refresh()
    pending.resolve({ sessions: [], total: 0 })
    await tick()
    empty(view())
    assert.deepEqual(paths(), [])
    release()
    await tick()
    assert.deepEqual(calls.map(call => call.name), ['last', 'last'])
    assert.deepEqual(paths(), [list, activity])
    assert.equal(view().snapshot.sessions[0].id, 'last')
    assert.equal(view().fresh, true)
    page.dispose()
    assert.equal(listeners.has('change'), false)
  `)
})

test('网络抖动、连续离线和其他错误只保留固定原因，恢复后清空错误', () => {
  phoneScreen(setup + `
    const host = fixture({ ...workstation, auth: 'lan', url: 'http://192.0.2.1' }, 'lan')
    client = host.client
    const { refresh } = view()
    await tick()
    const snapshot = view().snapshot
    const ok = host.replies[list]
    for (const [status, reason] of [[503, 'slow'], [502, 'offline'], [400, 'failed']]) {
      host.replies[list] = Response.json({ message: 'Bearer private-key /private/path mail@fixture.invalid' }, { status })
      refresh()
      await tick()
      const state = view()
      assert.equal(state.snapshot, snapshot)
      assert.equal(state.fresh, false)
      assert.equal(state.failure, reason)
      assert.ok(state.error)
      assert.doesNotMatch(state.error, /Bearer|private|mail@/)
    }
    host.replies[list] = ok
    refresh()
    await tick()
    assert.equal(view().error, '')
    assert.equal(view().failure, null)
    assert.equal(view().fresh, true)
    assert.deepEqual(paths(), [list, activity, list, list, list, list, activity])
    page.dispose()
  `)
})
