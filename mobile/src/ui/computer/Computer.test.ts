import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

const setup = `
  const host = { id: route.host, name: '此手机', auth: 'lan', url: 'http://127.0.0.1:1234' }
  const app = { registry: { selectedId: 'other' }, phoneInstance: 'first', phoneProject: '/private/项目/project', ready: true }
  const snapshot = {
    hostId: host.id,
    sessions: [{ id: 's1', title: '整理笔记' }],
    activity: [{ id: 's1', activityState: 'running' }],
  }
  const reads = [], writes = []
  const responses = {
    '/api/providers': { activeId: 'p', providers: [{ id: 'p', hasApiKey: true }] },
    '/api/models/current': { model: { id: 'test', name: '测试模型' } },
    '/api/effort': { level: 'high' },
    '/api/permissions/mode': { mode: 'default' },
    '/api/settings/user': { autoQuestion: { enabled: true, timeoutMinutes: 10 } },
    '/api/scheduled-tasks': { tasks: [] },
    '/api/sessions/s1/background-tasks': { tasks: [{ taskId: 'task', status: 'running' }] },
  }
  const client = {
    host,
    async get(path) {
      reads.push(path)
      if (!responses[path]) throw new Error(path)
      return responses[path]
    },
    async put(path, body) { writes.push([path, body]) },
  }
  const connection = { host, client, error: '' }
  mock.module('./src/state/AppContext', () => ({
    useApp: () => app,
    useConnection: id => { assert.equal(id, host.id); return connection },
  }))
  const dashboard = { snapshot, fresh: true }
  mock.module('./src/state/DashboardContext', () => ({ useDashboard: () => dashboard }))
  mock.module('./src/state/h5', () => ({ isH5: route.h5 === true }))
  mock.module('./src/ui/kit', () => ({
    useColors: () => ({}), type: {}, Button: 'Button', Mono: 'Mono', ListRow: 'ListRow', Spinner: 'Spinner',
    Chevron: 'Chevron', DangerRowButton: 'DangerRowButton', EmptyState: 'EmptyState', Loading: 'Loading',
    Footnote: 'Footnote', Group: 'Group', Icon: 'Icon', InlineError: 'InlineError', NavBar: 'NavBar',
    ScreenView: 'ScreenView', SectionHeader: 'SectionHeader', Separator: 'Separator', Sheet: 'Sheet',
  }))
  stub('./src/ui/compose/glyphs', 'Glyph')
  stub('./src/ui/computer/parts', 'SettingRow', 'GaugeGlyph')
  stub('./src/ui/newtask/ChoiceRow', 'ChoiceRow')
  const { AutoAnswerSheet } = require('./src/ui/settings/AutoAnswerSheet')
  stub('./src/ui/activity/TaskRow', 'TaskRow')
  mock.module('./src/ui/home/parts', () => ({ StatusDot: 'StatusDot', useNow: () => 0, useToneColor: () => () => '' }))
  const checked = []
  mock.module('./src/ui/home/useHostCheck', () => ({
    useHostCheck: device => { checked.push(device.id); return { state: 'online' } },
  }))
  const Computer = require('./src/app/computer').default
  const { PermissionSheet } = require('./src/ui/computer/PermissionSheet')
  const page = screen(() => {
    let node = Computer()
    while (typeof node.type === 'function') node = node.type(node.props)
    return node
  })
  const row = title => find(page.render(), 'SettingRow', title)?.props
`

test('模型和思考强度在当前工作区打开桌面对应的设置分组', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    const tabs = []
    require('expo-router').router.dismissTo = target => navigation.push(target)
    const controls = []
    const release = require('./src/ui/navigation').bindWorkspaceSettings(host.id, (tab, control) => {
      tabs.push(tab)
      controls.push(control)
    })
    row('模型').onPress()
    row('思考强度').onPress()
    assert.deepEqual(tabs, ['providers', 'general'])
    assert.deepEqual(controls, [undefined, 'effort'])
    assert.deepEqual(navigation, ['/', '/'])
    release()
    page.dispose()
  `)
})

test.each(['@phone', 'lan', 'remote'])('同设备权限和代答回通用，定时任务回工作区，后台活动保留整机列表 (%s)', id => {
  phoneScreen('route.host = ' + JSON.stringify(id) + '\n' + setup + `
    if (host.id === 'remote') host.auth = 'remote'
    const tabs = [], targets = []
    require('expo-router').router.dismissTo = target => navigation.push(target)
    const { bindWorkspaceSettings } = require('./src/ui/navigation')
    const controls = []
    const release = bindWorkspaceSettings(host.id, (tab, control) => {
      tabs.push(tab)
      controls.push(control)
    }, {
      drafts: new Map(), open: target => targets.push(target),
    })
    page.render()
    await tick()
    if (host.id !== '@phone') {
      assert.equal(row('运行状态'), undefined)
      assert.ok(!reads.includes('/api/status'))
    }
    for (const title of ['权限', '提问没人回，AI 代答', '定时任务', '后台活动']) {
      assert.ok(!row(title).disabled)
      row(title).onPress()
    }
    assert.deepEqual(tabs, ['general', 'general'])
    assert.deepEqual(controls, ['permission', 'autoQuestion'])
    assert.deepEqual(targets, [{ type: 'scheduled' }])
    assert.deepEqual(navigation, ['/', '/', '/', { pathname: '/activity', params: { host: host.id } }])
    assert.equal(find(page.render(), PermissionSheet)?.props.visible ?? false, false)
    assert.equal(find(page.render(), AutoAnswerSheet)?.props.visible ?? false, false)
    assert.deepEqual(writes, [])
    release()
    page.dispose()
  `)
})

test('另一设备的工作区不接管原生权限、代答和定时任务', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    const release = require('./src/ui/navigation').bindWorkspaceSettings('desk', assert.fail, {
      drafts: new Map(), open: assert.fail,
    })
    page.render()
    await tick()
    row('权限').onPress()
    assert.ok(find(page.render(), PermissionSheet).props.visible)
    row('提问没人回，AI 代答').onPress()
    assert.ok(find(page.render(), AutoAnswerSheet).props.visible)
    row('定时任务').onPress()
    assert.deepEqual(navigation, [{ pathname: '/schedules', params: { host: host.id } }])
    release()
    page.dispose()
  `)
})

test('此手机复用设备设置，定时任务摘要、跳转和写入都指向本机，跳过电脑连通检查', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    responses['/api/scheduled-tasks'].tasks = [{ enabled: false }]
    page.render()
    await tick()
    assert.deepEqual(checked, [])
    assert.ok(reads.includes('/api/scheduled-tasks'))
    assert.doesNotMatch(JSON.stringify(page.render()), /电脑|移除|公网|局域网|127.0.0.1/)
    assert.equal(find(page.render(), 'Icon').props.name, 'smartphone')
    assert.equal(row('模型').value, '测试模型')
    assert.equal(row('思考强度').value, '高')
    assert.equal(row('后台活动').value, '1 项在跑')
    assert.equal(row('定时任务').value, '全部暂停')
    assert.equal(row('定时任务').subtitle, undefined)
    for (const name of ['模型', '思考强度', '定时任务', '后台活动']) row(name).onPress()
    assert.deepEqual(navigation, ['/models', '/models', '/schedules', '/activity'].map(pathname => ({
      pathname, params: { host: '@phone' },
    })))
    row('权限').onPress()
    const permission = find(page.render(), PermissionSheet)
    assert.equal(permission.props.visible, true)
    const choices = screen(PermissionSheet)
    const options = choices.render(permission.props)
    assert.ok(find(options, 'ChoiceRow', '询问'))
    assert.ok(find(options, 'ChoiceRow', '自动接受编辑'))
    assert.ok(find(options, 'ChoiceRow', '全权限'))
    assert.ok(find(options, 'ChoiceRow', '自动'))
    find(options, 'ChoiceRow', '计划').props.onPress()
    await tick()
    assert.equal(row('权限').value, '计划')
    row('提问没人回，AI 代答').onPress()
    const auto = find(page.render(), AutoAnswerSheet)
    assert.equal(auto.props.visible, true)
    const answer = screen(AutoAnswerSheet)
    const sheet = answer.render(auto.props)
    find(sheet, 'ListRow', '不代答').props.onPress()
    await tick()
    answer.dispose()
    assert.equal(row('提问没人回，AI 代答').value, '不代答')
    assert.deepEqual(writes, [
      ['/api/permissions/mode', { mode: 'plan' }],
      ['/api/settings/user', { autoQuestion: { enabled: false, timeoutMinutes: 10 } }],
    ])
    const previous = Computer().key
    app.phoneInstance = 'second'
    assert.notEqual(Computer().key, previous)
    choices.dispose()
    page.dispose()
  `)
})

const phoneRuntime = "route.host = '@phone'\n" + setup + `
  const { ApiClient } = require('./src/core/client')
  app.registry.selectedId = host.id
  const requests = []
  const receipt = { status: 'ok', instanceId: 'first', version: '1.2.3', uptime: 3921999, rssBytes: 48 * 1024 * 1024 }
  function connect(instanceId, result) {
    connection.client = new ApiClient(host, 'fixture-bearer', {
      localInstanceId: instanceId,
      async fetch(url, init) {
        const path = new URL(url).pathname
        if (path !== '/api/status') return Response.json(await client.get(path))
        requests.push({ url, init })
        const reply = await (typeof result === 'function' ? result(new URL(url)) : result)
        return reply instanceof Response ? reply : Response.json(reply)
      },
    })
  }
`

test('本机核心只读已校验实例的状态快照，按毫秒和字节显示时长与进程内存', () => {
  phoneScreen(phoneRuntime + `
    connect('first', { ...receipt, configDir: '/hidden/config', message: 'private command', token: 'private token' })
    assert.equal(row('运行状态').value, '核实中…')
    await tick()
    assert.equal(row('运行状态').value, '运行中')
    assert.equal(row('核心版本').value, '1.2.3')
    assert.equal(row('已运行').value, '1:05:21')
    assert.equal(row('进程内存（RSS）').value, '48 MB')
    for (const title of ['运行状态', '核心版本', '已运行', '进程内存（RSS）']) {
      assert.equal(row(title).onPress, undefined)
    }
    assert.doesNotMatch(JSON.stringify(page.render()), /hidden|private command|private token|fixture-bearer|first/)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, host.url + '/api/status')
    assert.equal(requests[0].init.method, 'GET')
    assert.equal(requests[0].init.headers.Authorization, 'Bearer fixture-bearer')
    assert.ok(!reads.includes('/api/status/diagnostics'))
    assert.deepEqual(writes, [])
    page.dispose()
  `)
})

test('本机核心兼容旧回执，过滤开发占位、异常版本和无效度量', () => {
  phoneScreen(phoneRuntime + `
    connect('first', { status: 'ok', instanceId: 'first', uptime: 0 })
    page.render()
    await tick()
    assert.equal(row('运行状态').value, '运行中')
    assert.equal(row('已运行').value, '0:00')
    assert.equal(row('进程内存（RSS）').value, '未提供')
    assert.equal(row('核心版本').value, '无法核实')
    for (const version of [
      '999.0.0-local', 'unknown', '0.0.0', '1.02.3', '1.2.3+secret',
      '1.2.3 /hidden', '1'.repeat(100) + '.2.3', ['1.2.3'],
    ]) {
      connect('first', { ...receipt, version, uptime: -1, rssBytes: '1024' })
      page.render()
      await tick()
      assert.equal(row('运行状态').value, '运行中')
      assert.equal(row('核心版本').value, '无法核实')
      assert.equal(row('已运行').value, '未提供')
      assert.equal(row('进程内存（RSS）').value, '未提供')
    }
    page.dispose()
  `)
})

test('本机核心拒绝旧实例、未绑定客户端和失败回执，断开或切换设备立即清除', () => {
  phoneScreen(phoneRuntime + `
    let finish
    connect('first', new Promise(resolve => { finish = resolve }))
    page.render()
    app.phoneInstance = 'second'
    connect('second', { ...receipt, instanceId: 'second', version: '2.0.1' })
    page.render()
    await tick()
    assert.ok(requests[0].init.signal.aborted)
    finish(receipt)
    await tick()
    assert.equal(row('核心版本').value, '2.0.1')
    app.registry.selectedId = 'desk'
    assert.equal(row('运行状态'), undefined)
    assert.equal(requests.length, 2)
    app.registry.selectedId = host.id
    assert.equal(row('运行状态').value, '核实中…')
    await tick()
    assert.equal(row('核心版本').value, '2.0.1')
    connection.client = null
    assert.equal(row('核心版本'), undefined)
    for (const id of ['first', undefined]) {
      connect(id, receipt)
      page.render()
      await tick()
      assert.equal(row('运行状态').value, '无法核实')
      assert.equal(row('核心版本'), undefined)
    }
    assert.equal(requests.length, 3)
    for (const reply of [
      receipt, { ...receipt, instanceId: 'second', status: 'error' },
      Response.json({ message: 'private failure /hidden' }, { status: 401 }),
    ]) {
      connect('second', reply)
      page.render()
      await tick()
      assert.equal(row('运行状态').value, '无法核实')
      assert.equal(row('核心版本'), undefined)
      assert.equal(row('已运行'), undefined)
      assert.equal(row('进程内存（RSS）'), undefined)
      assert.equal(row('模型').value, '测试模型')
      assert.doesNotMatch(JSON.stringify(page.render()), /private failure|hidden/)
    }
    page.dispose()
  `)
})

const phoneStorage = phoneRuntime + `
  const platform = require('react-native').Platform
  platform.OS = 'android'
  let locale = 'zh-CN'
  Intl.DateTimeFormat.prototype.resolvedOptions = () => ({ locale })
  let preview = receipt
  connect('first', url => url.search ? preview : receipt)
  page.render()
  await tick()
`

test('Android 本机存储按需预览，兼容旧核心，只展示受管目录和五语只读反馈', () => {
  phoneScreen(phoneStorage + `
    assert.equal(requests.length, 1)
    assert.equal(row('数据与配置'), undefined)
    row('预览占用').onPress()
    await tick()
    assert.match(JSON.stringify(page.render()), /当前核心未提供存储预览/)
    assert.equal(row('数据与配置'), undefined)
    preview = { ...receipt, storagePreview: { project: 0, config: 2048, path: '/hidden' } }
    row('预览占用').onPress()
    await tick()
    assert.equal(requests.at(-1).url, host.url + '/api/status?storagePreview=first')
    assert.equal(row('项目文件').value, '0 B')
    assert.equal(row('数据与配置').value, '2 KB')
    assert.equal(row('数据与配置').onPress, undefined)
    const rendered = JSON.stringify(page.render())
    assert.ok(rendered.includes('/private/项目/project'))
    assert.ok(rendered.includes('/private/项目/.claude'))
    assert.doesNotMatch(rendered, /hidden|fixture-bearer|storagePreview=first/)
    preview = { ...receipt, storagePreview: { project: 'limit', config: 'unavailable' } }
    row('预览占用').onPress()
    await tick()
    assert.equal(row('项目文件').value, '超出扫描上限')
    assert.equal(row('数据与配置').value, '无法读取')
    for (const [language, action, note] of [
      ['zh-CN', '预览占用', '不会删除文件'],
      ['zh-TW', '預覽用量', '不會刪除檔案'],
      ['en-US', 'Preview usage', 'No files are deleted'],
      ['ja-JP', '使用量を確認', 'ファイルは削除されません'],
      ['ko-KR', '사용량 미리 보기', '파일을 삭제하지 않습니다'],
    ]) {
      locale = language
      assert.ok(row(action))
      assert.ok(JSON.stringify(page.render()).includes(note))
    }
    assert.ok(requests.every(({init}) => init.method === 'GET' && init.body === undefined))
    assert.deepEqual(writes, [])
    page.dispose()
  `)
})

test('存储预览挡住重复点击，切换设备或启动实例后丢弃旧回执，失败可重试', () => {
  phoneScreen(phoneStorage + `
    let finish
    preview = new Promise(resolve => { finish = resolve })
    const read = row('预览占用').onPress
    read()
    read()
    assert.equal(requests.length, 2)
    assert.equal(row('统计中…').disabled, true)
    const pending = requests.at(-1)
    app.registry.selectedId = 'desk'
    assert.equal(row('统计中…'), undefined)
    assert.ok(pending.init.signal.aborted)
    app.registry.selectedId = host.id
    app.phoneInstance = 'second'
    const current = { ...receipt, instanceId: 'second' }
    preview = Response.json({ error: 'private /hidden' }, { status: 503 })
    connect('second', url => url.search ? preview : current)
    page.render()
    await tick()
    row('预览占用').onPress()
    await tick()
    assert.match(JSON.stringify(page.render()), /无法读取存储用量/)
    assert.doesNotMatch(JSON.stringify(page.render()), /hidden/)
    preview = { ...current, storagePreview: { project: 123, config: 456 } }
    row('预览占用').onPress()
    await tick()
    finish({ ...receipt, storagePreview: { project: 999, config: 999 } })
    await tick()
    assert.equal(row('项目文件').value, '123 B')
    assert.equal(row('数据与配置').value, '456 B')
    app.registry.selectedId = 'desk'
    assert.equal(row('数据与配置'), undefined)
    assert.equal(row('预览占用'), undefined)
    app.registry.selectedId = host.id
    page.render()
    await tick()
    assert.equal(row('数据与配置'), undefined)
    platform.OS = 'ios'
    assert.equal(row('预览占用'), undefined)
    assert.deepEqual(writes, [])
    page.dispose()
  `)
})

test('本机自动和全权限只在确认后写入，服务端拒绝保存时保留原选择', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    page.render()
    await tick()
    const choices = screen(PermissionSheet)
    const options = () => choices.render(find(page.render(), PermissionSheet).props)
    for (const [title, mode] of [['自动', 'auto'], ['全权限', 'bypassPermissions']]) {
      row('权限').onPress()
      const choice = find(options(), 'ChoiceRow', title)
      assert.doesNotMatch(choice.props.detail, /电脑/)
      const count = writes.length
      choice.props.onPress()
      assert.equal(writes.length, count)
      const [heading, message, buttons] = alerts.pop()
      assert.match(heading, new RegExp(title))
      assert.doesNotMatch(message, /电脑/)
      buttons.find(button => button.style !== 'cancel').onPress()
      await tick()
      assert.deepEqual(writes[count], ['/api/permissions/mode', { mode }])
      assert.equal(row('权限').value, title)
    }
    client.put = async () => { throw new Error('写入失败') }
    row('权限').onPress()
    find(options(), 'ChoiceRow', '询问').props.onPress()
    await tick()
    assert.equal(row('权限').value, '全权限')
    assert.equal(options().props.visible, true)
    assert.equal(find(options(), 'InlineError').props.text, '写入失败')
    choices.dispose()
    page.dispose()
  `)
})

test('本机代答写入失败后可重新选择，成功后才更新摘要', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    page.render()
    await tick()
    const title = '提问没人回，AI 代答'
    row(title).onPress()
    const answer = screen(AutoAnswerSheet)
    const sheet = () => answer.render(find(page.render(), AutoAnswerSheet).props)
    const put = client.put
    client.put = async () => { throw new Error('保存失败') }
    find(sheet(), 'ListRow', '5 分').props.onPress()
    await tick()
    assert.equal(find(sheet(), 'InlineError').props.text, '保存失败')
    assert.equal(row(title).value, '等 10 分钟')
    client.put = put
    find(sheet(), 'ListRow', '1 分').props.onPress()
    await tick()
    assert.equal(row(title).value, '等 1 分钟')
    assert.equal(sheet().props.visible, false)
    assert.deepEqual(writes, [
      ['/api/settings/user', { autoQuestion: { enabled: true, timeoutMinutes: 1 } }],
    ])
    answer.dispose()
    page.dispose()
  `)
})

test('本机显示可复制的项目根目录，重连期间停用旧设置，断开时能原地重试', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    const path = find(page.render(), 'Mono')
    assert.equal(path.props.children, app.phoneProject)
    assert.equal(path.props.selectable, true)
    page.dispose()
    let retried = 0
    app.startPhone = async () => { retried++ }
    app.phoneBusy = true
    assert.ok(find(page.render(), 'Loading'))
    app.phoneBusy = false
    app.phoneError = '服务已停止'
    const disconnected = page.render()
    assert.equal(find(disconnected, 'SettingRow'), undefined)
    const empty = find(disconnected, 'EmptyState')
    assert.equal(empty.props.detail, app.phoneError)
    empty.props.action.props.onPress()
    assert.equal(retried, 1)
  `)
})

test('本机恢复和设备检查屏蔽未经筛选的错误，更换同 ID 连接立即清空失败状态', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    const sensitive = 'Bearer raw-key user@fixture.invalid /internal/file prompt-text'
    const hidden = /raw-key|user@|internal|prompt-text/
    const get = client.get
    client.get = async path => {
      if (path === '/api/permissions/mode') throw new Error(sensitive)
      return get(path)
    }
    page.render()
    await tick()
    assert.ok(find(page.render(), 'InlineError').props.text)
    assert.doesNotMatch(JSON.stringify(page.render()), hidden)
    connection.client = { ...client, get }
    assert.ok(!find(page.render(), 'InlineError').props.text)
    connection.error = sensitive
    connection.credentialIssue = 'unavailable'
    assert.doesNotMatch(JSON.stringify(page.render()), hidden)
    app.phoneError = sensitive
    assert.doesNotMatch(JSON.stringify(page.render()), hidden)
    assert.ok(find(page.render(), 'EmptyState').props.detail)
    page.dispose()
  `)
})

test('首页与设备设置共用模型状态，传递超时和取消信号，未配置的本机不读兜底模型', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    const { currentModelName } = require('./src/ui/computer/useComputerValues')
    const { signal } = new AbortController()
    const timeouts = []
    const get = client.get
    client.get = (path, options) => {
      assert.equal(options.signal, signal)
      timeouts.push(options.timeoutMs)
      return get(path)
    }
    assert.equal(await currentModelName(client, signal), '测试模型')
    responses['/api/providers'].providers[0].hasApiKey = false
    assert.equal(await currentModelName(client, signal, 6000), '未配置')
    host.id = 'desk'
    assert.equal(await currentModelName(client, signal, 2000), '测试模型')
    assert.deepEqual(timeouts, [6000, 6000, 6000, 2000])
    assert.deepEqual(reads, ['/api/providers', '/api/models/current', '/api/providers', '/api/models/current'])
  `)
})

test('本机首次配置保留模型入口，读取权限失败和本机断开时不误导用户', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    responses['/api/providers'] = { activeId: null, providers: [] }
    delete responses['/api/permissions/mode']
    page.render()
    await tick()
    assert.equal(row('模型').value, '未配置')
    assert.ok(!reads.includes('/api/models/current'))
    row('模型').onPress()
    assert.deepEqual(navigation, [{ pathname: '/models', params: { host: '@phone' } }])
    assert.equal(row('权限').disabled, true)
    assert.equal(row('权限').value, '读取失败')
    assert.equal(row('思考强度').value, '高')
    page.dispose()
    connection.host = undefined
    connection.client = null
    assert.equal(find(page.render(), 'EmptyState').props.icon, 'smartphone')
    assert.doesNotMatch(JSON.stringify(page.render()), /电脑|配对/)
  `)
})

test('重新读取失败时清掉旧模型、权限和代答状态，避免在过期的设置上写入', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    page.render()
    await tick()
    assert.equal(row('模型').value, '测试模型')
    delete responses['/api/providers']
    delete responses['/api/permissions/mode']
    delete responses['/api/settings/user']
    connection.client = { ...client }
    page.render()
    await tick()
    assert.equal(row('模型').value, '读取失败')
    assert.equal(row('权限').disabled, true)
    assert.match(row('权限').label, /读取失败/)
    assert.equal(row('提问没人回，AI 代答').disabled, true)
    page.dispose()
  `)
})

test('后台活动的会话标题和任务都能回到同设备工作区', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    const targets = []
    require('expo-router').router.dismissTo = target => navigation.push(target)
    const release = require('./src/ui/navigation').bindWorkspaceSettings(host.id, assert.fail, {
      drafts: new Map(), open: target => targets.push(target),
    })
    const entry = require('./src/app/activity').default()
    const activity = screen(entry.type)
    activity.render(entry.props)
    await tick()
    const tree = activity.render(entry.props)
    find(tree, 'Pressable').props.onPress()
    find(find(tree, 'Group'), 'Pressable').props.onPress()
    const target = { type: 'session', sessionId: 's1', title: '整理笔记' }
    assert.deepEqual(targets, [target, target])
    assert.deepEqual(navigation, ['/', '/'])
    assert.deepEqual(writes, [])
    release()
    activity.dispose()
  `)
})

test('本机后台活动按会话读取，打开原会话，重启后读取失败时不显示空闲或电脑提示', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    page.render()
    await tick()
    row('后台活动').onPress()
    const { pathname, params } = navigation.pop()
    assert.equal(pathname, '/activity')
    Object.assign(route, params)
    page.dispose()
    const Activity = require('./src/app/activity').default
    const first = Activity()
    const activity = screen(first.type)
    activity.render(first.props)
    await tick()
    const tree = activity.render(first.props)
    assert.equal(find(tree, 'NavBar').props.subtitle, '此手机')
    assert.equal(find(tree, 'TaskRow').props.task.taskId, 'task')
    const target = { pathname: '/chat/[id]', params: { id: 's1', host: '@phone' } }
    find(tree, 'Pressable').props.onPress()
    assert.deepEqual(navigation.pop(), target)
    find(find(tree, 'Group'), 'Pressable').props.onPress()
    assert.deepEqual(navigation.pop(), target)
    activity.dispose()

    app.phoneInstance = 'second'
    delete responses['/api/sessions/s1/background-tasks']
    const next = Activity()
    assert.notEqual(next.key, first.key)
    const restarted = screen(next.type)
    restarted.render(next.props)
    await tick()
    const failed = restarted.render(next.props)
    assert.match(find(failed, 'InlineError').props.text, /本机/)
    assert.equal(find(failed, 'EmptyState'), undefined)
    assert.equal(find(failed, 'TaskRow'), undefined)
    restarted.dispose()
  `)
})

test('本机快照过期时重新读取活动，部分读取失败时不宣称空闲，断开后停止展示', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    dashboard.fresh = false
    responses['/api/sessions/mobile-status'] = {
      sessions: [{ id: 'a', activityState: 'waiting' }, { id: 'b', activityState: 'running' }],
    }
    responses['/api/sessions/a/background-tasks'] = { tasks: [] }
    page.render()
    await tick()
    assert.equal(row('后台活动').value, '暂时读不到')
    assert.ok(!reads.includes('/api/sessions/s1/background-tasks'))
    page.dispose()
    const Activity = require('./src/app/activity').default
    const entry = Activity()
    const activity = screen(entry.type)
    activity.render(entry.props)
    await tick()
    const partial = activity.render(entry.props)
    assert.ok(find(partial, 'Footnote'))
    assert.equal(find(partial, 'EmptyState'), undefined)
    assert.equal(find(partial, 'TaskRow'), undefined)
    activity.dispose()
    app.phoneError = '服务已停止'
    const stopped = Activity()
    assert.equal(find(stopped.type(stopped.props), 'EmptyState').props.detail, app.phoneError)
  `)
})

test('公网电脑保留连接信息、定时任务和只读权限', () => {
  phoneScreen("route.host = 'desk'\n" + setup + `
    Object.assign(host, { name: '书房电脑', auth: 'remote', url: 'https://desk.example.com' })
    page.render()
    await tick()
    assert.ok(checked.includes('desk'))
    assert.ok(reads.includes('/api/scheduled-tasks'))
    assert.ok(!reads.includes('/api/providers'))
    assert.doesNotMatch(JSON.stringify(page.render()), /private/)
    const remove = find(page.render(), 'DangerRowButton', '从这台手机移除')
    assert.equal(remove.props.accessibilityLabel, '从这台手机移除 书房电脑')
    assert.equal(row('方式').value, '公网访问')
    assert.equal(row('地址').value, 'desk.example.com')
    assert.equal(row('权限').onPress, undefined)
    assert.equal(row('定时任务').value, '未设置')
    assert.equal(row('定时任务').subtitle, undefined)
    row('定时任务').onPress()
    assert.deepEqual(navigation, [{ pathname: '/schedules', params: { host: 'desk' } }])
    page.dispose()
  `)
})

const remoteSettings = "route.host = 'desk'\n" + setup + `
  Object.assign(host, { name: '书房', auth: 'remote', url: 'https://desk.invalid' })
  const otherHost = { ...host, id: 'other', url: 'https://other.invalid' }
  app.registry = { selectedId: host.id, hosts: [host, otherHost] }
  const requests = []
  const expiresAt = Date.now() + 60000
  const capabilities = { im: true, extensions: false, localRuntimeControl: false }
  const hello = { hostId: 'computer', deviceId: 'mobile', protocol: 1, expiresAt, capabilities, directory: '/private' }
  let im = { running: ['telegram', 'feishu'], configured: ['wecom'], account: 'sensitive' }
  const { ApiClient } = require('./src/core/client')
  const connect = () => new ApiClient(host, 'native_' + 'x'.repeat(43), {
    fetch: async (url, init) => {
      const path = new URL(url).pathname
      if (!['/api/public-access/session', '/api/remote-host', '/api/remote-host/im'].includes(path))
        return Response.json(await client.get(path))
      requests.push([url, init.method])
      if (path === '/api/public-access/session') return Response.json({ authenticated: true, expiresAt })
      if (path === '/api/remote-host') return Response.json(hello)
      return Response.json(im)
    },
  })
  connection.client = connect()
`

test('当前公网原生电脑明确点击才登记手机，只显示授权可用性和运行中的渠道', () => {
  phoneScreen(remoteSettings + `
    const first = page.render()
    assert.match(JSON.stringify(first), /登记此手机/)
    await tick()
    assert.deepEqual(requests, [])
    assert.equal(row('IM'), undefined)
    row('查看授权状态').onPress()
    await tick()
    assert.deepEqual(requests.splice(0), ['/api/public-access/session', '/api/remote-host', '/api/remote-host/im']
      .map(path => [host.url + path, 'GET']))
    assert.equal(row('IM').value, '可用')
    assert.equal(row('IM').onPress, undefined)
    assert.equal(row('扩展同步').value, '当前不可用')
    assert.equal(row('扩展同步').onPress, undefined)
    assert.match(JSON.stringify(page.render()), /Telegram、飞书/)
    assert.doesNotMatch(JSON.stringify(page.render()), /sensitive|private|企业微信|native_/)
    im = { running: [] }
    row('刷新授权状态').onPress()
    assert.equal(row('IM'), undefined)
    await tick()
    assert.match(JSON.stringify(page.render()), /暂无运行中的渠道/)
    requests.length = 0
    Object.assign(capabilities, { im: false, extensions: true })
    row('刷新授权状态').onPress()
    await tick()
    assert.equal(row('IM').value, '当前不可用')
    assert.equal(row('扩展同步').value, '可用')
    assert.doesNotMatch(JSON.stringify(page.render()), /未授权|运行中的渠道|Telegram/)
    assert.deepEqual(requests, [[host.url + '/api/public-access/session', 'GET'], [host.url + '/api/remote-host', 'GET']])
    assert.deepEqual(writes, [])
    page.dispose()
  `)
})

test('同名电脑切换、换址和重新连接均清空结果，旧按钮和未选中设备不能发起登记', () => {
  phoneScreen(remoteSettings + `
    const view = () => row('查看授权状态')
    const original = connection.client
    view().onPress()
    await tick()
    const stale = row('刷新授权状态').onPress
    requests.length = 0
    app.registry.selectedId = otherHost.id
    assert.equal(view(), undefined)
    assert.equal(row('IM'), undefined)
    app.registry.selectedId = host.id
    assert.ok(view())
    stale()
    await tick()
    assert.deepEqual(requests, [])
    view().onPress()
    await tick()
    assert.equal(row('IM').value, '可用')
    connection.client = connect()
    assert.equal(row('IM'), undefined)
    assert.ok(view())
    app.addressRecovery = new Map([[host.id, { status: 'checking' }]])
    assert.equal(view(), undefined)
    app.addressRecovery.get(host.id).status = 'repair'
    assert.equal(view(), undefined)
    app.addressRecovery.clear()
    host.url = 'https://moved.invalid'
    connection.client = original
    assert.equal(view(), undefined)
    connection.client = connect()
    assert.ok(view())
    requests.length = 0
    connection.error = '连接失效'
    assert.equal(view(), undefined)
    connection.error = ''
    app.registry.hosts = [otherHost]
    assert.equal(view(), undefined)
    app.registry.hosts = [host]
    require('react-native').Platform.OS = 'web'
    assert.equal(view(), undefined)
    await tick()
    assert.deepEqual(requests, [])
    page.dispose()
  `)
})

const hostsSetup = `
  mock.module('react-native', () => ({
    AppState, Alert: { alert: (...args) => alerts.push(args) }, Platform: { OS: 'android' },
    View: 'View', ScrollView: 'ScrollView', Pressable: 'Pressable', RefreshControl: 'RefreshControl',
    Animated: { View: 'AnimatedView', Value: class { setValue() {} }, spring: () => ({ start() {} }) },
    PanResponder: { create: events => ({ panHandlers: events }) },
  }))
  mock.module('expo-router', () => ({
    Redirect: 'Redirect', useLocalSearchParams: () => route, useFocusEffect: fn => effect(fn, [fn]),
    router: { dismissTo: target => navigation.push(target) },
  }))
`

const paired = "route.host = 'lab'\n" + setup + `
  const domain = 'long-computer-name.in-a-shared-office.example.com'
  const desk = { id: 'desk', name: '书房', auth: 'remote', url: 'https://' + domain + ':8443' }
  const lab = { ...desk, id: 'lab', url: 'https://' + domain + ':8444' }
  const third = { ...desk, id: 'other', url: 'https://other.example.com' }
  app.registry = { hosts: [desk, lab, third], selectedId: desk.id }
  const removed = [], selected = []
  app.select = async id => selected.push(id)
  app.remove = async id => {
    removed.push(id)
    if (removed.length === 1) throw new Error('写入失败')
  }
  require('expo-router').router.dismissTo = target => navigation.push(target)
  function dialog(device) {
    const [title, message, buttons] = alerts.pop()
    assert.equal(title, '移除「书房」？')
    assert.ok(message.includes(new URL(device.url).host))
    assert.ok(message.includes('电脑上的会话会保留'))
    assert.ok(buttons.some(button => button.style === 'cancel'))
    return buttons
  }
`

test('同名电脑设置按路由区分端口，取消保留配对，失败可重试，成功才回首页', () => {
  phoneScreen(paired + `
    const button = () => find(page.render(), 'DangerRowButton').props
    for (const device of [desk, lab]) {
      route.host = device.id
      Object.assign(host, device)
      const address = new URL(device.url).host
      assert.equal(button().accessibilityLabel, '从这台手机移除 书房，' + address)
      const value = row('地址').value.props
      assert.equal(value.accessibilityLabel, address)
      assert.deepEqual(value.children.map(part => part.props.children), [domain, address.slice(domain.length)])
      button().onPress()
      dialog(device).find(b => b.style === 'cancel').onPress?.()
    }
    assert.deepEqual(removed, [])
    for (const attempt of [1, 2]) {
      button().onPress()
      const confirm = dialog(lab).find(b => b.style === 'destructive').onPress
      confirm()
      confirm()
      assert.equal(button().disabled, true)
      await tick()
      assert.equal(removed.length, attempt)
      if (attempt === 1) {
        assert.match(JSON.stringify(page.render()), /写入失败/)
        assert.equal(button().disabled, false)
        assert.deepEqual(navigation, [])
      }
    }
    assert.deepEqual(removed, ['lab', 'lab'])
    assert.deepEqual(navigation, ['/'])
    page.dispose()
  `)
})

test('设备切换页仅给当前设备提供连接诊断，操作失败与启动错误不回显原文', () => {
  phoneScreen(hostsSetup + paired + `
    const { ConnectionDiagnostics, PhoneConnectionDiagnostics } = require('./src/ui/computer/ConnectionDiagnostics')
    const list = screen(require('./src/app/hosts').default().type)
    const entries = () => find(list.render(), 'Group').props.children
    const privateText = 'Bearer fake-token user@fixture.invalid /private/data transcript'
    app.phoneError = privateText
    assert.ok(find(list.render(), 'InlineError').props.text)
    assert.doesNotMatch(JSON.stringify(list.render()), /fake-token|user@|private|transcript/)
    app.phoneError = ''
    app.select = async () => { throw new Error(privateText) }
    for (const entry of entries()) {
      const node = entry.props.children.at(-1)
      const item = screen(node.type)
      const tree = item.render(node.props)
      const action = find(tree, ConnectionDiagnostics)
      assert.equal(action?.props.hostId, entry.key === 'desk' ? 'desk' : undefined)
      item.dispose()
    }
    await entries()[1].props.children.at(-1).props.onSelect()
    assert.ok(find(list.render(), 'InlineError').props.text)
    assert.doesNotMatch(JSON.stringify(list.render()), /fake-token|user@|private|transcript/)
    app.startPhone = async () => false
    app.registry.selectedId = '@phone'
    app.phoneError = privateText
    assert.doesNotMatch(JSON.stringify(list.render()), /fake-token|user@|private|transcript/)
    app.phoneError = ''
    assert.ok(find(list.render(), PhoneConnectionDiagnostics))
    app.phoneBusy = true
    assert.equal(find(list.render(), PhoneConnectionDiagnostics), undefined)
    list.dispose()
  `)
})

test('同名电脑列表按端口选择，长按、左滑和读屏操作只移除确认的配对', () => {
  phoneScreen(hostsSetup + paired + `
    const HostsRoute = require('./src/app/hosts').default
    const list = screen(HostsRoute().type)
    const group = () => find(list.render(), 'Group').props.children
    assert.equal(group().length, 3)
    for (const device of [desk, lab]) {
      const entry = group().find(item => item.key === device.id).props.children.at(-1)
      const item = screen(entry.type)
      const tree = item.render(entry.props)
      const swipe = find(tree, 'AnimatedView')
      const select = find(swipe, 'Pressable').props
      const trash = find(tree, 'Pressable').props
      const address = new URL(device.url).host
      const parts = find(swipe, 'Mono').props
      assert.equal(parts.children, address)
      assert.equal(parts.ellipsizeMode, 'head')
      assert.equal(parts.numberOfLines, 1)
      assert.ok(JSON.stringify(swipe).includes(address.slice(domain.length)))
      assert.ok(select.accessibilityLabel.includes('书房，' + address))
      assert.equal(select.accessibilityLabel.includes('当前电脑'), device === desk)
      assert.ok(select.accessibilityActions.find(a => a.name === 'delete').label.includes(address))
      assert.equal(trash.accessibilityLabel, '移除 书房，' + address)
      select.onLongPress()
      dialog(device).find(b => b.style === 'cancel').onPress?.()
      select.onAccessibilityAction({ nativeEvent: { actionName: 'delete' } })
      dialog(device).find(b => b.style === 'cancel').onPress?.()
      assert.deepEqual(removed, [])
      swipe.props.onPanResponderRelease(null, { dx: -64 })
      trash.onPress()
      const buttons = dialog(device)
      if (device === desk) buttons.find(b => b.style === 'cancel').onPress?.()
      else {
        buttons.find(b => b.style === 'destructive').onPress()
        await tick()
        const failure = find(list.render(), 'InlineError').props.text
        assert.match(failure, /写入失败/)
        assert.ok(failure.includes(address))
        assert.deepEqual(navigation, [])
        select.onAccessibilityAction({ nativeEvent: { actionName: 'delete' } })
        dialog(lab).find(b => b.style === 'destructive').onPress()
        await tick()
        assert.ok(!find(list.render(), 'InlineError').props.text)
        assert.deepEqual(removed, ['lab', 'lab'])
      }
      item.dispose()
    }
    const other = group().find(item => item.key === 'other').props.children.at(-1)
    const rowScreen = screen(other.type)
    find(find(rowScreen.render(other.props), 'AnimatedView'), 'Pressable').props.onPress()
    await tick()
    assert.deepEqual(selected, ['other'])
    assert.deepEqual(navigation, ['/'])
    rowScreen.dispose()
    list.dispose()
  `)
})

test('H5 的电脑列表回首页，设备设置保留地址且隐藏切换和移除', () => {
  phoneScreen(hostsSetup + "route.host = 'desk'; route.h5 = true\n" + setup + `
    const HostsRoute = require('./src/app/hosts').default
    assert.equal(HostsRoute().props.href, '/')
    assert.ok(row('地址'))
    assert.equal(find(page.render(), 'DangerRowButton'), undefined)
    assert.doesNotMatch(JSON.stringify(page.render()), /切换电脑|从这台手机移除/)
    assert.equal(row('运行状态'), undefined)
    assert.ok(!reads.includes('/api/status'))
    assert.match(JSON.stringify(page.render()), /在浏览器中点「模型」，可从电脑已配置的服务商中选择。要添加、编辑服务商或更换 API Key，请在电脑上操作。/)
    require('expo-router').router.push = target => navigation.push(target)
    row('模型').onPress()
    assert.deepEqual(navigation, [{ pathname: '/models', params: { host: 'desk' } }])
    page.dispose()
  `)
})

test('切换设备期间忽略重复选择、移除和启动本机，结束后才恢复操作', () => {
  phoneScreen(hostsSetup + paired + `
    let started = 0
    app.startPhone = async () => { started++; return true }
    const list = screen(require('./src/app/hosts').default().type)
    const root = list.render()
    const entries = find(root, 'ScrollView').props.children.find(node =>
      node?.props?.children?.[0]?.type === 'Group'
    ).props.children[0].props.children
    const [a, b] = entries.map(item => item.props.children.at(-1).props)
    const phone = find(root, 'ListRow', '此手机').props
    a.onSelect()
    b.onSelect()
    b.onRemove()
    phone.onPress()
    await tick()
    assert.deepEqual(selected, ['desk'])
    assert.equal(started, 0)
    assert.equal(alerts.length, 0)
    phone.onPress()
    a.onSelect()
    await tick()
    assert.deepEqual(selected, ['desk'])
    assert.equal(started, 1)
    assert.deepEqual(navigation, ['/', '/'])
    list.dispose()
  `)
})
