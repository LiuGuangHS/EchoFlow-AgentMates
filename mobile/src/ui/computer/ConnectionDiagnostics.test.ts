import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

const setup = `
  const { ApiClient } = require('./src/core/client')
  const Platform = { OS: 'android' }
  mock.module('react-native', () => ({
    AppState, Platform, Alert: {}, View: 'View', ScrollView: 'ScrollView', Pressable: 'Pressable',
    RefreshControl: 'RefreshControl', Animated: { View: 'AnimatedView', Value: class {} },
    PanResponder: { create: () => ({ panHandlers: {} }) },
  }))
  let locale = 'zh-CN'
  Intl.DateTimeFormat.prototype.resolvedOptions = () => ({ locale })
  const sensitive = 'Bearer private-key body-text mail@fixture.invalid /private/path'
  const hidden = /private-key|body-text|mail@|\\/private|native_|computer-id|pair-id/
  const remote = { id: 'desk', name: '电脑', auth: 'remote', url: 'https://desk.invalid' }
  const lan = { ...remote, id: 'lan', auth: 'lan', url: 'http://192.0.2.1:4321' }
  const phone = { ...lan, id: '@phone', url: 'http://127.0.0.1:5000' }
  const app = { registry: { selectedId: remote.id, hosts: [remote, lan, phone] }, phoneInstance: 'first' }
  const connection = { error: '', credentialIssue: null }
  const calls = []
  let deadline
  const expiresAt = Date.now() + 60_000
  const hello = {
    hostId: 'computer-id', deviceId: 'pair-id', protocol: 1, expiresAt, version: '1.2.3',
    capabilities: { im: true, extensions: true, localRuntimeControl: false },
    directory: sensitive, message: sensitive, token: sensitive,
    diagnostics: { headless: true, systemBrowser: false, chineseFonts: 'available', debug: sensitive },
  }
  const replies = {
    '/api/public-access/session': { authenticated: true, expiresAt },
    '/api/remote-host': hello,
    '/api/h5-access/verify': { ok: true },
    '/api/status': { status: 'ok', version: '2.4.6', instanceId: 'first', path: sensitive, token: sensitive },
    '/api/sessions/live-status': { sessions: [] },
  }
  function connect(host) {
    connection.host = host
    app.registry.selectedId = host.id
    connection.client = new ApiClient(host, host.auth === 'remote' ? 'native_' + 'x'.repeat(43) : 'private-key', {
      localInstanceId: host === phone ? app.phoneInstance : undefined,
      async fetch(url, init) {
        const path = new URL(url).pathname
        calls.push({ path, init })
        const reply = await replies[path]
        if (!reply) throw Error('Unexpected call')
        return reply instanceof Response ? reply : Response.json(reply)
      },
    })
    const client = connection.client
    connection.inspect = signal => client.connectionDiagnostics(signal, undefined, deadline)
  }
  connect(remote)
  let restores = 0
  mock.module('./src/state/AppContext', () => ({
    useConnection: () => { restores++; return connection },
    useApp: () => app,
  }))
  mock.module('./src/state/h5', () => ({ isH5: false }))
  stub('./src/ui/kit', 'Group', 'Footnote', 'ListRow', 'Separator', 'Sheet', 'InlineError')
`

test('实际设备检查丢弃原始错误，同 ID 的新连接不继承上次在线时间或迟到回执', () => {
  phoneScreen(setup + `
    const { useHostCheck } = require('./src/ui/home/useHostCheck')
    const page = screen(() => useHostCheck(connection.host))
    page.render()
    await tick()
    assert.equal(page.render().state, 'online')
    assert.deepEqual(calls.map(c => c.path), ['/api/public-access/session', '/api/sessions/live-status'])
    const delayed = Promise.withResolvers()
    replies['/api/public-access/session'] = delayed.promise
    connect(remote)
    assert.equal(page.render().state, 'checking')
    const old = calls.at(-1)
    replies['/api/public-access/session'] = Response.json({ message: sensitive }, { status: 503 })
    connect(remote)
    page.render()
    await tick()
    assert.ok(old.init.signal.aborted)
    delayed.resolve({ authenticated: true, expiresAt })
    await tick()
    const failed = page.render()
    assert.equal(failed.state, 'offline')
    assert.equal(failed.lastOnlineAt, undefined)
    assert.match(failed.message, /无法连接/)
    assert.doesNotMatch(JSON.stringify(failed), hidden)
    const previous = connection.client
    connection.client = null
    assert.equal(page.render().state, 'checking')
    connection.client = previous
    assert.equal(page.render().state, 'checking')
    connection.client = null
    connection.error = sensitive
    connection.credentialIssue = 'unavailable'
    assert.equal(page.render().state, 'failed')
    assert.doesNotMatch(JSON.stringify(page.render()), hidden)
    connection.error = ''
    for (const result of [{ authenticated: 'true' }, { authenticated: true, expiresAt: 'private-key' },
                          { authenticated: true, expiresAt: Date.now() - 1 }]) {
      replies['/api/public-access/session'] = result
      connect(remote)
      page.render()
      await tick()
      assert.notEqual(page.render().state, 'online')
      assert.doesNotMatch(JSON.stringify(page.render()), hidden)
    }
    assert.ok(!calls.some(c => c.path === '/api/remote-host'))
    page.dispose()
  `)
})

test('同一设备行沿用已检查的连接，拒绝访问和授权过期的读屏提示相互区分', () => {
  phoneScreen(setup + `
    mock.module('expo-router', () => ({ Redirect: 'Redirect', router: {}, useFocusEffect: fn => effect(fn, [fn]) }))
    mock.module('./src/ui/kit', () => ({
      useColors: () => ({}), Group: 'Group', InlineError: 'InlineError', ScreenView: 'ScreenView', NavBar: 'NavBar',
      Icon: 'Icon', ListRow: 'ListRow', Sheet: 'Sheet', Separator: 'Separator', Footnote: 'Footnote',
      Mono: 'Mono', Spinner: 'Spinner', EmptyState: 'EmptyState',
    }))
    mock.module('./src/ui/home/parts', () => ({ StatusDot: 'StatusDot', useNow: () => 0, useToneColor: () => () => '' }))
    const { ConnectionDiagnostics } = require('./src/ui/computer/ConnectionDiagnostics')
    const list = screen(require('./src/app/hosts').default().type)
    const entry = find(list.render(), 'Group').props.children[0].props.children.at(-1)
    const row = screen(entry.type)
    const render = () => row.render(entry.props)
    render()
    await tick()
    const action = find(render(), ConnectionDiagnostics)
    assert.ok(action)
    const panel = screen(action.type)
    restores = 0
    const check = find(panel.render(action.props), 'ListRow', '检查当前连接')
    assert.equal(restores, 0, 'the diagnostic picker must reuse the checked binding')
    calls.length = 0
    await check.props.onPress()
    assert.deepEqual(calls.map(c => c.path), ['/api/public-access/session', '/api/remote-host'])
    assert.equal(find(panel.render(action.props), 'ListRow', '服务版本').props.value, '1.2.3')
    panel.dispose()
    for (const status of [403, 401]) {
      replies['/api/public-access/session'] = Response.json({ message: sensitive }, { status })
      connect(remote)
      assert.equal(find(render(), ConnectionDiagnostics), undefined)
      await tick()
      const tree = render()
      assert.equal(find(tree, ConnectionDiagnostics), undefined)
      const label = find(find(tree, 'AnimatedView'), 'Pressable').props.accessibilityLabel
      assert.match(label, status === 403 ? /不允许/ : /授权已失效/)
      assert.doesNotMatch(label, status === 403 ? /已失效/ : /不允许/)
      assert.doesNotMatch(JSON.stringify(tree), hidden)
      const detail = screen(() => require('./src/ui/home/useHostCheck').useHostCheck(remote))
      replies['/api/public-access/session'] = Response.json({ message: sensitive }, { status })
      detail.render()
      await tick()
      const summary = require('./src/ui/computer/computerModel').computerStatus(remote, detail.render(), Date.now())
      assert.match(summary.text, status === 403 ? /不允许/ : /授权已失效/)
      assert.doesNotMatch(summary.text, hidden)
      detail.dispose()
    }
    row.dispose()
    list.dispose()
  `)
})

const diagnosticPage = setup + `
  const { ConnectionDiagnostics, PhoneConnectionDiagnostics } = require('./src/ui/computer/ConnectionDiagnostics')
  const panel = screen(ConnectionDiagnostics)
  const localEntry = screen(PhoneConnectionDiagnostics)
  const page = {
    render() {
      const props = connection.host === phone ? localEntry.render()?.props : {
        hostId: connection.host.id, inspect: connection.inspect, expiresAt: deadline,
      }
      return panel.render(props)
    },
    dispose() { panel.dispose(); localEntry.dispose() },
  }
  const read = (title = '检查当前连接') => find(page.render(), 'ListRow', title)?.props
  const sheet = () => find(page.render(), 'Sheet')
  const paths = () => calls.splice(0).map(c => c.path)
`

test('当前设备精简诊断只按点击核验本机、局域网和公网，结果与读屏不含敏感字段', () => {
  phoneScreen(diagnosticPage + `
    assert.match(JSON.stringify(page.render()), /登记此手机/)
    assert.deepEqual(paths(), [])
    const start = read().onPress
    start()
    start()
    await tick()
    assert.deepEqual(paths(), ['/api/public-access/session', '/api/remote-host'])
    assert.equal(read('服务版本').value, '1.2.3')
    assert.equal(read('无头环境').value, '是')
    assert.equal(read('系统浏览器').value, '未检测到')
    assert.equal(read('中文字体').value, '可用')
    assert.doesNotMatch(JSON.stringify(page.render()), hidden)
    sheet().props.onClose()
    assert.equal(read('服务版本'), undefined)
    connect(lan)
    read().onPress()
    await tick()
    assert.deepEqual(paths(), ['/api/h5-access/verify', '/api/status'])
    assert.equal(read('服务版本').value, '2.4.6')
    assert.equal(read('无头环境'), undefined)
    connect(phone)
    assert.equal(read('服务版本'), undefined)
    read().onPress()
    await tick()
    assert.deepEqual(paths(), ['/api/status'])
    assert.equal(read('服务版本').value, '2.4.6')
    assert.doesNotMatch(JSON.stringify(page.render()), hidden)
    app.phoneInstance = 'other'
    assert.equal(read('服务版本'), undefined)
    read().onPress()
    await tick()
    assert.match(JSON.stringify(sheet()), /已变更/)
    assert.deepEqual(paths(), [])
    page.dispose()
  `)
})

test('局域网同 ID 换址、切回本机和退出页面时，旧请求不能追加读取或替换新版本', () => {
  phoneScreen(diagnosticPage + `
    connect(lan)
    const verify = Promise.withResolvers()
    replies['/api/h5-access/verify'] = verify.promise
    const first = read().onPress()
    const previous = calls.at(-1)
    const moved = { ...lan, url: 'http://192.0.2.2:4400' }
    app.registry.hosts = [remote, moved, phone]
    connect(moved)
    replies['/api/h5-access/verify'] = { ok: true }
    const status = Promise.withResolvers()
    replies['/api/status'] = status.promise
    const second = read().onPress()
    assert.ok(previous.init.signal.aborted)
    verify.resolve({ ok: true })
    await first
    await tick()
    const late = calls.at(-1)
    assert.deepEqual(paths(), ['/api/h5-access/verify', '/api/h5-access/verify', '/api/status'])
    connect(phone)
    replies['/api/status'] = { status: 'ok', instanceId: 'first', version: '5.0.0' }
    await read().onPress()
    assert.ok(late.init.signal.aborted)
    status.resolve({ status: 'ok', version: '1.1.1' })
    await second
    assert.equal(read('服务版本').value, '5.0.0')
    sheet().props.onClose()
    const pending = Promise.withResolvers()
    replies['/api/status'] = pending.promise
    const press = read().onPress
    const last = press()
    const request = calls.at(-1)
    page.dispose()
    assert.ok(request.init.signal.aborted)
    pending.resolve({ status: 'ok', instanceId: 'first', version: '1.1.1' })
    await last
    await press()
    assert.deepEqual(paths(), ['/api/status', '/api/status'])
  `)
})

test('公网诊断在登记前核对授权期限，关闭和过期均使在途读取失效', () => {
  phoneScreen(diagnosticPage + `
    deadline = expiresAt + 1
    await read().onPress()
    assert.deepEqual(paths(), ['/api/public-access/session'])
    assert.match(JSON.stringify(sheet()), /已变更/)
    sheet().props.onClose()
    connect(remote)
    deadline = expiresAt
    const session = Promise.withResolvers()
    replies['/api/public-access/session'] = session.promise
    const cancelled = read().onPress()
    const started = calls.at(-1)
    sheet().props.onClose()
    assert.ok(started.init.signal.aborted)
    session.resolve({ authenticated: true, expiresAt })
    await cancelled
    assert.equal(sheet(), undefined)
    assert.deepEqual(paths(), ['/api/public-access/session'])
    let now = Date.now()
    Date.now = () => now
    const timers = new Map()
    globalThis.setTimeout = (fn, ms) => { timers.set(fn, ms); return fn }
    globalThis.clearTimeout = fn => timers.delete(fn)
    await read().onPress()
    assert.equal(read('服务版本').value, '1.2.3')
    sheet().props.onClose()
    assert.equal(timers.size, 0)
    const pending = Promise.withResolvers()
    replies['/api/remote-host'] = pending.promise
    const finished = read().onPress()
    await tick()
    const late = calls.at(-1)
    const expire = [...timers].find(([fn, delay]) => delay === expiresAt - now)[0]
    now = expiresAt
    expire()
    assert.ok(late.init.signal.aborted)
    pending.resolve(hello)
    await finished
    assert.equal(read('服务版本'), undefined)
    assert.match(JSON.stringify(sheet()), /授权已失效/)
    page.dispose()
  `)
})

test('切换、退后台、关闭、换址或撤权后清空诊断，旧按钮和迟到回复失效，错误只取五语枚举', () => {
  phoneScreen(diagnosticPage + `
    const { brandCopy, deviceRecoveryError, deviceWriteError, credentialErrorText } = require('./src/ui/brandCopy')
    const pending = Promise.withResolvers()
    replies['/api/remote-host'] = pending.promise
    const stale = read().onPress
    stale()
    await tick()
    const old = calls.at(-1)
    listeners.get('change')('active')
    assert.equal(old.init.signal.aborted, false)
    connect(remote)
    assert.equal(read('服务版本'), undefined)
    assert.ok(old.init.signal.aborted)
    paths()
    stale()
    await tick()
    assert.deepEqual(paths(), [])
    replies['/api/remote-host'] = { ...hello, version: '3.0.1' }
    read().onPress()
    await tick()
    pending.resolve(hello)
    await tick()
    assert.equal(read('服务版本').value, '3.0.1')
    paths()
    listeners.get('change')('background')
    assert.equal(read('服务版本'), undefined)
    listeners.get('change')('active')
    await tick()
    assert.deepEqual(paths(), [])
    for (const [language, title, reason] of [
      ['zh-CN', '检查当前连接', '不允许'], ['zh-TW', '檢查目前連線', '不允許'],
      ['en-US', 'Check current connection', 'denied'], ['ja-JP', '現在の接続を確認', '拒否'],
      ['ko-KR', '현재 연결 확인', '거부'],
    ]) {
      locale = language
      const copy = brandCopy().diagnostics
      assert.equal(deviceRecoveryError(sensitive), copy.storage)
      assert.equal(deviceRecoveryError('主机列表来自更新的 App 版本，请先升级'), copy.upgrade)
      assert.equal(deviceRecoveryError('', '手机运行环境启动失败，请重试或切换设备。'), copy.startFailed)
      assert.equal(deviceRecoveryError('', sensitive), copy.stopped)
      assert.equal(deviceWriteError(Error(sensitive)), copy.save)
      assert.equal(deviceWriteError(Error('切换电脑失败，请重试。')), copy.switchFailed)
      assert.equal(credentialErrorText('unavailable'), copy.locked)
      assert.equal(credentialErrorText('missing'), copy.noKey)
      assert.ok(Object.values(copy).every(text => typeof text === 'string' && text.length > 0))
      replies['/api/remote-host'] = Response.json({ message: sensitive, code: sensitive }, { status: 403 })
      read(title).onPress()
      await tick()
      assert.ok(JSON.stringify(sheet()).includes(reason), language)
      assert.doesNotMatch(JSON.stringify(page.render()), hidden)
      sheet().props.onClose()
    }
    locale = 'zh-CN'
    const staleRead = read().onPress
    app.addressRecovery = new Map([[remote.id, { status: 'repair' }]])
    assert.equal(read(), undefined)
    paths()
    staleRead()
    app.addressRecovery.clear()
    app.registry.selectedId = lan.id
    assert.equal(read(), undefined)
    app.registry.selectedId = remote.id
    Platform.OS = 'web'
    assert.equal(read(), undefined)
    await tick()
    assert.deepEqual(paths(), [])
    page.dispose()
  `)
})
