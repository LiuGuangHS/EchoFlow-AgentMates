import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

const setup = `
  const { ApiClient } = require('./src/core/client')
  const { redirectSystemPath } = require('./src/app/+native-intent')
  let locale = 'zh-CN'
  Intl.DateTimeFormat.prototype.resolvedOptions = () => ({ locale })
  const react = require('react')
  const localeChanges = []
  mock.module('react', () => ({ ...react, useSyncExternalStore(subscribe, read) {
    effect(() => subscribe(() => localeChanges.push(read())), [subscribe])
    return read()
  } }))
  const privateText = 'Bearer private-key transcript mail@fixture.invalid /internal/file'
  const hidden = /private-key|transcript|mail@|internal|fake-pair|fake-claim|fake-token/
  const lan = 'http://192.0.2.1:3456'
  const remote = 'https://fixture.invalid/remote#pair=fake-pair'
  const pair = { id: 'request', claimSecret: 'fake-claim' }
  const grant = { status: 'approved', token: 'native_fake-token', tokenType: 'Bearer', deviceId: 'paired', expiresAt: Date.now() + 60000 }
  const calls = [], replies = [], added = []
  let clipboard = async () => { throw Error(privateText) }
  let save = async () => {}
  const app = {
    registry: { hosts: [] },
    async add(host, credential, signal) {
      added.push({ host, credential, signal })
      await save()
    },
  }
  mock.module('./src/state/AppContext', () => ({ useApp: () => app }))
  mock.module('./src/state/api', () => ({
    createApiClient: (host, credential) => new ApiClient(host, credential, {
      async fetch(url, init) {
        calls.push({ path: new URL(url).pathname, init })
        const next = await replies.shift()
        if (!next) throw Error('unexpected call')
        return next instanceof Response ? next : Response.json(next)
      }
    })
  }))
  mock.module('./src/state/h5', () => ({ isH5: false }))
  mock.module('expo-clipboard', () => ({ getStringAsync: () => clipboard() }))
  mock.module('expo-crypto', () => ({ randomUUID: () => 'new-device' }))
  mock.module('expo-status-bar', () => ({ StatusBar: 'StatusBar' }))
  let focus, blur
  mock.module('expo-router', () => ({
    Redirect: 'Redirect', router: { canGoBack: () => true, dismissTo: path => navigation.push(path) },
    useLocalSearchParams: () => route,
    useFocusEffect: fn => effect(() => { focus = fn; blur = fn(); return blur }, [fn]),
  }))
  mock.module('./src/ui/theme', () => ({ errorText: error => error.message, useTheme: () => ({ dark: true }) }))
  mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 16, bottom: 12 }) }))
  mock.module('./src/ui/webChrome', () => ({ simulatedPhoneChrome: false }))
  stub('./src/ui/connect/motion', 'PulseRing')
  stub('./src/ui/connect/Scanner', 'Scanner')
  stub('./src/ui/connect/ManualSheet', 'ManualSheet')
  const { PairingView } = require('./src/ui/connect/PairingView')
  const page = screen(require('./src/app/connect').default().type)
  const scanner = () => find(page.render(), 'Scanner')?.props
  const form = () => find(page.render(), 'ManualSheet').props
  const pairing = () => find(page.render(), PairingView)?.props
  function approvalMessage() {
    const props = pairing()
    assert.equal(props.state.phase, 'failed')
    const view = PairingView(props)
    assert.doesNotMatch(JSON.stringify(view), hidden)
    assert.ok(find(view, 'Button', '重新扫码'))
    return find(view, 'InlineError').props.text
  }
  const failed = status => Response.json({ code: privateText, message: privateText }, { status })
  async function submit(...responses) {
    replies.push(...responses)
    form().onConnect()
    await tick()
  }
  page.render()
`

test('手动连接展示地址、令牌、验证和写入原因，剪贴板和底层失败正文不进入页面', () => {
  phoneScreen(setup + `
    scanner().onPaste()
    await tick()
    assert.match(scanner().notice, /剪贴板/)
    assert.doesNotMatch(scanner().notice, hidden)
    clipboard = async () => ''
    scanner().onPaste()
    await tick()
    assert.match(scanner().notice, /没有连接链接/)
    scanner().onScanned(privateText)
    assert.match(scanner().notice, /连接地址/)
    assert.doesNotMatch(scanner().notice, hidden)
    scanner().onManual()
    form().onAddressChange(lan)
    clipboard = async () => { throw Error(privateText) }
    form().onPasteToken()
    await tick()
    assert.match(form().error, /剪贴板/)
    assert.doesNotMatch(form().error, hidden)
    await submit()
    assert.match(form().error, /访问令牌/)
    form().onAddressChange('http://user:pass@192.0.2.1:3456/')
    await submit()
    assert.match(form().error, /用户名或密码/)
    form().onAddressChange(lan + '/private/path')
    await submit()
    assert.match(form().error, /主机名和端口/)
    assert.doesNotMatch(form().error, hidden)
    form().onAddressChange('https://fixture.invalid')
    await submit()
    assert.match(form().error, /完整配对链接/)
    assert.equal(calls.length, 0)
    form().onAddressChange(lan)
    form().onTokenChange('fake-token with whitespace')
    await submit()
    assert.match(form().error, /令牌无效/)
    assert.doesNotMatch(form().error, hidden)
    assert.equal(calls.length, 0)
    form().onTokenChange('fake-token')
    for (const [status, reason] of [[401, /访问令牌/], [403, /不允许/], [502, /无法连接/], [400, /连接未完成/]]) {
      await submit(failed(status))
      assert.doesNotMatch(form().error, hidden)
      assert.match(form().error, reason)
      assert.equal(form().busy, false)
      assert.equal(form().token, 'fake-token')
    }
    assert.equal(added.length, 0)
    save = async () => { throw Error(privateText) }
    await submit({ ok: true })
    assert.equal(added.length, 1)
    assert.match(form().error, /写入失败/)
    assert.doesNotMatch(form().error, hidden)
    assert.deepEqual(navigation, [])
    save = async () => { throw Error('主机列表来自更新的 App 版本，请先升级') }
    await submit({ ok: true })
    assert.match(form().error, /请先升级/)
    assert.deepEqual(navigation, [])
    save = async () => {}
    await submit({ ok: true })
    assert.deepEqual(navigation, ['/'])
    assert.equal(form().address, '')
    assert.equal(form().token, '')
    assert.ok(calls.every(call => call.path === '/api/h5-access/verify'))
    page.dispose()
  `)
})

test('配对请求和批准后的错误各在原入口显示，保留过期、拒绝、限流、升级和重扫提示', () => {
  phoneScreen(setup + `
    scanner().onScanned(remote)
    for (const [reply, reason] of [
      [failed(401), /过期/], [failed(429), /稍后/], [failed(403), /不允许/],
      [Response.json({ error: 'Pairing code expired or invalid' }, { status: 400 }), /过期/],
      [Response.json({ message: 'expired ' + privateText }, { status: 403 }), /不允许/],
      [Response.json({ message: 'expired ' + privateText }, { status: 502 }), /无法连接/],
      [failed(500), /无法连接/], [{ id: 'request' }, /升级/],
    ]) {
      await submit(reply)
      assert.equal(pairing(), undefined)
      assert.match(form().error, reason)
      assert.doesNotMatch(form().error, hidden)
    }
    for (const [reply, reason] of [
      [failed(401), /过期/], [failed(429), /稍后/], [failed(503), /无法连接/],
      [{ status: 'rejected' }, /拒绝/], [{ status: 'approved', token: privateText }, /升级/],
      [{ status: privateText }, /确认.*授权/],
    ]) {
      await submit(pair, reply)
      assert.match(approvalMessage(), reason)
      pairing().onRescan()
      assert.equal(form().address, '')
      scanner().onScanned(remote)
    }
    assert.equal(added.length, 0)
    save = async () => { throw Error(privateText) }
    await submit(pair, grant)
    assert.match(approvalMessage(), /写入失败/)
    assert.equal(added.length, 1)
    assert.equal(added[0].credential, grant.token)
    assert.deepEqual(navigation, [])
    pairing().onRescan()
    scanner().onScanned(remote)
    save = async () => {}
    await submit(pair, grant)
    assert.equal(added.length, 2)
    assert.equal(added[1].host.url, 'https://fixture.invalid')
    assert.equal(added[1].credential, grant.token)
    assert.deepEqual(navigation, ['/'])
    page.dispose()
  `)
})

test('连接页五语隐藏任意错误体，连接取消后的旧回执不会替换新提示', () => {
  phoneScreen(setup + `
    scanner().onScanned(remote)
    const pending = Promise.withResolvers()
    await submit(pair, pending.promise)
    assert.equal(pairing().state.phase, 'waiting')
    const old = calls.at(-1)
    pairing().onCancel()
    assert.ok(old.init.signal.aborted)
    scanner().onScanned(remote)
    for (const [language, hint] of [
      ['zh-CN', '过期'], ['zh-TW', '過期'], ['en-GB', 'expired'], ['ja-JP', '期限'], ['ko-KR', '만료'],
    ]) {
      locale = language
      await submit(failed(401))
      assert.ok(form().error.includes(hint), language)
      assert.doesNotMatch(form().error, hidden)
    }
    const latest = form().error
    pending.resolve(grant)
    await tick()
    assert.equal(form().error, latest)
    assert.equal(pairing(), undefined)
    locale = 'en-GB'
    const requests = calls.length
    form().onModeChange('lan')
    await submit()
    assert.match(form().error, /remote pairing link/)
    form().onModeChange('remote')
    form().onAddressChange(lan)
    await submit()
    assert.match(form().error, /LAN address/)
    assert.equal(calls.length, requests)
    assert.deepEqual(added, [])
    assert.deepEqual(navigation, [])
    page.dispose()
  `)
})

test('失焦取消等待，重新进入可以重试，旧剪贴板回执不覆盖用户刚填的令牌', () => {
  phoneScreen(setup + `
    scanner().onManual()
    form().onAddressChange(lan)
    const paste = Promise.withResolvers()
    clipboard = () => paste.promise
    form().onPasteToken()
    form().onTokenChange('fresh-token')
    paste.resolve('old-token')
    await tick()
    assert.equal(form().token, 'fresh-token')
    const pending = Promise.withResolvers()
    await submit(pending.promise)
    assert.equal(form().busy, true)
    blur()
    assert.ok(calls.at(-1).init.signal.aborted)
    pending.resolve({ ok: true })
    await tick()
    assert.equal(form().busy, false)
    assert.equal(form().status, '')
    assert.deepEqual(added, [])
    assert.deepEqual(navigation, [])
    blur = focus()
    await submit({ ok: true })
    assert.equal(added.length, 1)
    assert.equal(added[0].credential, 'fresh-token')
    assert.deepEqual(navigation, ['/'])
    page.dispose()
  `)
})

test('新链接仅替换待确认表单，旧授权迟到不能保存或影响新设备验证', () => {
  phoneScreen(setup + `
    scanner().onScanned(remote)
    const old = Promise.withResolvers()
    await submit(pair, old.promise)
    assert.equal(pairing().state.phase, 'waiting')
    const claim = calls.at(-1)
    const path = 'codemobile://connect?' + new URLSearchParams({ serverUrl: lan, h5Token: 'next-token' })
    const link = redirectSystemPath({ path, initial: false })
    route.incoming = new URL(link, 'https://app.invalid').searchParams.get('incoming')
    assert.doesNotMatch(link, /next-token/)
    page.render()
    assert.equal(pairing(), undefined)
    assert.equal(form().mode, 'lan')
    assert.equal(form().busy, false)
    assert.ok(claim.init.signal.aborted)
    assert.equal(calls.length, 2)
    const current = Promise.withResolvers()
    await submit(current.promise)
    old.resolve(grant)
    await tick()
    assert.equal(form().busy, true)
    assert.equal(form().error, '')
    assert.deepEqual(added, [])
    assert.deepEqual(navigation, [])
    current.resolve({ ok: true })
    await tick()
    assert.equal(added.length, 1)
    assert.equal(added[0].host.url, lan)
    assert.equal(added[0].credential, 'next-token')
    assert.deepEqual(navigation, ['/'])
    page.dispose()
  `)
})

test('切换系统语言重新显示剪贴板、输入、验证和保存状态，不重发请求或替换用户输入', () => {
  phoneScreen(setup + `
    const language = value => {
      locale = value
      listeners.get('change')?.('active')
    }
    scanner().onPaste()
    await tick()
    assert.match(scanner().notice, /剪贴板/)
    language('en-GB')
    assert.deepEqual(localeChanges, ['en'])
    assert.match(scanner().notice, /clipboard/)
    assert.doesNotMatch(scanner().notice, hidden)
    scanner().onManual()
    assert.equal(form().name, 'My computer')
    language('zh-Hant-HK')
    assert.equal(form().name, '我的電腦')
    form().onNameChange('My computer')
    form().onAddressChange(lan)
    clipboard = async () => ''
    form().onPasteToken()
    await tick()
    assert.match(form().error, /剪貼簿/)
    language('ja-JP')
    assert.match(form().error, /クリップボード/)
    assert.equal(form().name, 'My computer')
    form().onTokenChange('fake-token')
    const verify = Promise.withResolvers()
    const saved = Promise.withResolvers()
    save = () => saved.promise
    await submit(verify.promise)
    assert.match(form().status, /確認/)
    language('ko-KR')
    assert.match(form().status, /확인/)
    assert.equal(form().token, 'fake-token')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].init.signal.aborted, false)
    verify.resolve({ ok: true })
    await tick()
    assert.match(form().status, /저장/)
    language('en-US')
    assert.match(form().status, /saving/i)
    saved.reject(Error('写入失败'))
    await tick()
    assert.match(form().error, /save/i)
    language('zh-Hans-TW')
    assert.match(form().error, /写入失败/)
    assert.equal(added.length, 1)
    assert.equal(added[0].host.name, 'My computer')
    assert.deepEqual(navigation, [])
    page.dispose()
    assert.equal(listeners.has('change'), false)
  `)
})

test('配对等待、拒绝和重新扫码随语言切换，长主机名不截断，只有公开域名进入批准页', () => {
  phoneScreen(setup + `
    const domain = 'long-computer-name.in-a-shared-office.fixture.invalid'
    const request = Promise.withResolvers()
    const claim = Promise.withResolvers()
    locale = 'en-US'
    scanner().onScanned(remote.replace('fixture.invalid', domain))
    await submit(request.promise, claim.promise)
    assert.match(form().status, /request/i)
    request.resolve(pair)
    await tick()
    const view = () => PairingView(pairing())
    const prompts = [
      ['zh-CN', '远程', '批准', '拒绝', '重新扫码'],
      ['zh-TW', '遠端', '核准', '拒絕', '重新掃碼'],
      ['en-US', 'Remote', 'Approve', 'declined', 'Scan again'],
      ['ja-JP', 'リモート', '承認', '拒否', '再スキャン'],
      ['ko-KR', '원격', '승인', '거부', '다시 스캔'],
    ]
    for (const [language, label, approve] of prompts) {
      locale = language
      listeners.get('change')?.('active')
      const tree = view()
      const text = JSON.stringify(tree)
      assert.ok(text.includes(approve), language)
      assert.ok(text.includes('EchoFlow AgentMates'), language)
      assert.doesNotMatch(text, hidden)
      assert.ok(find(tree, 'ScrollView'))
      const badge = find(tree, 'Mono').props
      assert.equal(badge.children, label + ' · ' + domain)
      assert.equal(badge.numberOfLines, undefined)
    }
    assert.equal(calls.length, 2)
    assert.ok(!calls.at(-1).init.signal.aborted)
    claim.resolve({ status: 'rejected', message: privateText })
    await tick()
    for (const [language, , , decline, retry] of prompts) {
      locale = language
      listeners.get('change')?.('active')
      const tree = view()
      assert.ok(find(tree, 'InlineError').props.text.includes(decline), language)
      assert.ok(find(tree, 'Button', retry), language)
      assert.doesNotMatch(JSON.stringify(tree), hidden)
    }
    find(view(), 'Button', '다시 스캔').props.onPress()
    assert.equal(form().name, '내 컴퓨터')
    assert.equal(form().address, '')
    assert.equal(calls.length, 2)
    assert.deepEqual(added, [])
    page.dispose()
  `)
})

test('已保存的配对仅指引切换设备，恢复提示和无效链接按同一系统语言回退', () => {
  phoneScreen(setup + `
    const { deviceRecoveryError, brandCopy } = require('./src/ui/brandCopy')
    const partial = '电脑配对已保存，切换失败。请点首页顶部的设备名，在“切换设备”中重试。'
    route.invalidLink = '1'
    for (const [language, saved, invalid] of [
      ['zh-Hans-HK', '已保存', '链接无效'], ['zh_Hant_MO', '已儲存', '連結無效'],
      ['en-GB', 'saved', 'Invalid link'], ['ja-JP', '保存', '無効'], ['ko-KR', '저장', '유효'],
      ['fr-FR', '已保存', '链接无效'],
    ]) {
      locale = language
      const message = deviceRecoveryError('', partial)
      assert.ok(message.includes(saved), language)
      assert.ok(message.includes(brandCopy().devices), language)
      assert.equal(deviceRecoveryError('', privateText), brandCopy().diagnostics.stopped)
      assert.ok(scanner().notice.includes(invalid), language)
      assert.doesNotMatch(message, hidden)
    }
    assert.deepEqual(calls, [])
    page.dispose()
  `)
})

test('批准后切换语言仍显示已确认的主机与保存进度，迟到表单事件不改变这次配对', () => {
  phoneScreen(setup + `
    locale = 'en-US'
    scanner().onScanned(remote)
    const oldForm = form()
    const saved = Promise.withResolvers()
    save = () => saved.promise
    await submit(pair, grant)
    oldForm.onAddressChange('https://other.invalid/remote#pair=fake-pair')
    const pending = () => PairingView(pairing())
    assert.equal(find(pending(), 'Mono').props.children, 'Remote · fixture.invalid')
    assert.match(JSON.stringify(pending()), /Pairing approved/)
    assert.doesNotMatch(JSON.stringify(pending()), /Approve this phone|other.invalid|fake-pair/)
    locale = 'ja-JP'
    listeners.get('change')('active')
    assert.equal(find(pending(), 'Mono').props.children, 'リモート · fixture.invalid')
    assert.match(JSON.stringify(pending()), /保存/)
    saved.reject(Error(privateText))
    await tick()
    const failedView = pending()
    assert.match(find(failedView, 'InlineError').props.text, /保存/)
    assert.doesNotMatch(JSON.stringify(failedView), hidden)
    assert.equal(added.length, 1)
    assert.equal(added[0].host.url, 'https://fixture.invalid')
    assert.equal(calls.length, 2)
    page.dispose()
  `)
})
