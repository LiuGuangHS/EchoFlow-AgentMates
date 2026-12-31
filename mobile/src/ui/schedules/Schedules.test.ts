import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

const setup = `
  const local = route.host === '@phone'
  const host = local
    ? { id: route.host, name: '此手机', auth: 'lan', url: 'http://127.0.0.1:1234' }
    : { id: route.host, name: '书房电脑', auth: 'remote', url: 'https://desk.example.com' }
  const app = {
    registry: { hosts: [host], selectedId: 'other' }, ready: true,
    phoneProject: '/private/project', phoneInstance: 'first',
  }
  const base = '/api/scheduled-tasks'
  const taskId = '18ac92fd'
  const runId = '2fc38a09b46b480f8f51a856'
  const sessionId = 'af489fd0-735a-4022-a9ff-4f949bdba665'
  const taskPath = base + '/' + taskId
  const reads = [], writes = []
  const tasks = [], runs = []
  let replyToCreate, replyToRun, replyToDelete, replyToUpdate
  const responses = {
    [base]: { tasks },
    [base + '/runs?limit=100&summaryOnly=true']: { runs },
    [taskPath + '/runs?limit=20&summaryOnly=true']: { runs },
    [base + '/notification-capabilities']: { channels: { desktop: true, feishu: true } },
    '/api/providers': { activeId: 'mine', providers: [{ id: 'mine', hasApiKey: true }] },
    '/api/models/current': { model: { id: 'chosen-model' } },
    '/api/models': { provider: { id: 'desk-provider' } },
    '/api/sessions/recent-projects?limit=10': { projects: [
      { realPath: '/private/project/笔记', projectName: '笔记' },
      { realPath: '/private/project', projectName: 'project' },
      { realPath: '/private/project/.hidden', projectName: '隐藏项目' },
      { realPath: '/other/dir', projectName: '其他目录' },
    ] },
    '/api/sessions?limit=100': { sessions: [{ id: sessionId, title: '整理记录', workDir: '/private/project/笔记' }] },
  }
  const { ApiClient } = require('./src/core/client')
  const connect = (credential = 'fixture', instance = app.phoneInstance) => new ApiClient(host, credential, {
    localInstanceId: local ? instance : undefined,
    async fetch(input, { method, body }) {
      const url = new URL(input)
      assert.equal(url.origin, host.url)
      const path = url.pathname + url.search
      if (method === 'GET') {
        reads.push(path)
        assert.ok(responses[path], path)
        if (typeof responses[path] === 'function') return responses[path]()
        return Response.json(responses[path])
      }
      writes.push([method, path, body && JSON.parse(body)])
      if (method === 'POST' && url.pathname === base)
        return replyToCreate ? replyToCreate() : Response.json({ task: { id: taskId } }, { status: 201 })
      if (replyToDelete && method === 'DELETE') return replyToDelete()
      if (replyToRun && method === 'POST' && path.endsWith('/run')) return replyToRun()
      if (replyToUpdate && method === 'PUT' && path === taskPath) return replyToUpdate()
      return Response.json({ ok: true })
    },
  })
  let client = connect()
  mock.module('expo-crypto', () => ({ randomUUID: () => crypto.randomUUID(), getRandomValues: bytes => crypto.getRandomValues(bytes) }))
  mock.module('./src/state/AppContext', () => ({
    useApp: () => app,
    useConnection: id => { assert.equal(id, host.id); return { host, client, error: '' } },
  }))
  mock.module('react-native', () => ({
    Platform: { OS: 'android', select: options => options.android }, View: 'View', Pressable: 'Pressable', TextInput: 'TextInput',
    FlatList: 'FlatList', ScrollView: 'ScrollView', RefreshControl: 'RefreshControl',
    useWindowDimensions: () => ({ height: 800 }),
  }))
  mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
  mock.module('./src/ui/kit', () => ({
    ...Object.fromEntries([
      'Input', 'DangerRowButton', 'Group', 'Separator', 'Switch', 'Sheet', 'PageSheet', 'Segmented', 'FieldRow', 'ListRow', 'Mono',
      'Button', 'TextButton', 'IconButton', 'Loading', 'EmptyState', 'ScreenView', 'NavBar', 'LargeTitle',
      'Card', 'SectionHeader', 'Footnote', 'InlineError', 'Chevron', 'SearchField', 'Dot', 'Icon', 'Callout',
    ].map(name => [name, name])),
    useColors: () => ({}), type: {}, goBack: () => navigation.push('back'),
  }))
  stub('./src/ui/KeyboardViewport', 'KeyboardViewport')
  stub('./src/ui/RuntimePicker', 'RuntimeSheet')
  const Schedules = require('./src/app/schedules').default
  const Detail = require('./src/app/schedule/[id]').default
  const { NewScheduleSheet } = require('./src/ui/schedules/NewScheduleSheet')
  const { ScheduleExecutionFields } = require('./src/ui/schedules/ScheduleExecutionFields')
  const { ProjectPickerSheet } = require('./src/ui/schedules/ProjectPickerSheet')
  const { ScheduleFields, ScheduleChoice } = require('./src/ui/schedules/ScheduleFields')
  const entry = Schedules()
  const page = screen(entry.type)
  const list = () => page.render(entry.props)
`

const openForm = `
  list()
  await tick()
  find(list(), 'NavBar').props.right.props.onPress()
  const sheet = screen(NewScheduleSheet)
  const form = () => sheet.render(find(list(), NewScheduleSheet).props)
  assert.equal(form().props.visible, true)
  await tick()
  find(form(), 'TextInput').props.onChangeText('写日报')
  const submit = () => find(form(), 'Button', '创建定时任务').props
  const creationId = ([method, path, body]) => {
    const url = new URL(path, host.url)
    assert.deepEqual([method, url.pathname], ['POST', base])
    assert.deepEqual([...url.searchParams.keys()], ['requestId'])
    assert.ok(!('requestId' in body))
    const id = url.searchParams.get('requestId')
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    return id
  }
  const fields = screen(ScheduleExecutionFields)
  const execution = () => fields.render(find(form(), ScheduleExecutionFields).props)
  const picker = screen(ProjectPickerSheet)
  const project = () => picker.render(find(form(), ProjectPickerSheet).props)
  const dispose = () => { picker.dispose(); fields.dispose(); sheet.dispose(); page.dispose() }
`

test.each(['@phone', 'desk'])('%s 创建未确认时同稿重试复用 ID，提交改稿和重新打开各自独立', hostId => {
  phoneScreen('route.host = ' + JSON.stringify(hostId) + '\n' + setup + openForm + `
    try {
      replyToCreate = () => { throw new Error('lost receipt') }
      submit().onPress()
      await tick()
      assert.equal(form().props.visible, true)
      const first = creationId(writes[0])
      client = null
      assert.equal(submit().disabled, true)
      client = connect()
      form()
      await tick()
      find(form(), 'TextInput').props.onChangeText('  写日报  ')
      replyToCreate = () => Response.json({ task: {} })
      submit().onPress()
      await tick()
      assert.deepEqual(writes[1], writes[0])
      assert.equal(form().props.visible, true)
      assert.match(JSON.stringify(form()), /创建未确认/)

      find(form(), 'TextInput').props.onChangeText('写周报')
      const beforeClose = submit()
      beforeClose.onPress()
      await tick()
      const changed = creationId(writes[2])
      assert.notEqual(changed, first)
      assert.equal(writes[2][2].prompt, '写周报')
      form().props.onClose()
      assert.equal(form().props.visible, false)
      find(list(), 'NavBar').props.right.props.onPress()
      form()
      await tick()
      replyToCreate = undefined
      beforeClose.onPress()
      assert.equal(writes.length, 3)
      submit().onPress()
      await tick()
      assert.notEqual(creationId(writes[3]), changed)
      assert.deepEqual(writes[3][2], writes[2][2])
      assert.equal(form().props.visible, false)
      assert.equal(writes.length, 4)
    } finally { dispose() }
  `)
})

test.each(['@phone', 'desk'])('%s 同名主机更换本机实例或凭据后隔离迟到的创建回执', hostId => {
  phoneScreen('route.host = ' + JSON.stringify(hostId) + '\n' + setup + openForm + `
    const old = Promise.withResolvers()
    const current = Promise.withResolvers()
    try {
      replyToCreate = () => old.promise
      const previous = submit()
      previous.onPress()
      assert.equal(submit().busy, true)
      client = local ? connect('fixture', 'second') : connect('other-credential')
      form()
      await tick()
      assert.equal(submit().busy, false)
      assert.equal(find(form(), 'TextInput').props.value, '')
      previous.onPress()
      assert.equal(writes.length, 1)
      find(form(), 'TextInput').props.onChangeText('写日报')
      replyToCreate = () => current.promise
      submit().onPress()
      assert.notEqual(creationId(writes[1]), creationId(writes[0]))
      assert.deepEqual(writes[1][2], writes[0][2])
      old.resolve(Response.json({ task: { id: 'old' } }))
      await tick()
      assert.equal(form().props.visible, true)
      assert.equal(submit().busy, true)
      current.resolve(Response.json({ task: { id: taskId } }))
      await tick()
      assert.equal(form().props.visible, false)
      assert.equal(writes.length, 2)
    } finally {
      old.resolve(Response.json({}))
      current.resolve(Response.json({}))
      dispose()
    }
  `)
})

test.each(['默认项目', '笔记'])('本机新建定时任务选择%s，连点只提交一次', project => {
  phoneScreen("route.host = '@phone'\n" + setup + openForm + `
    assert.match(find(list(), 'LargeTitle').props.subtitle, /前台.*后台.*可能延迟或暂停.*重新打开.*检查已到期任务/)
    assert.match(find(form(), 'Pressable').props.accessibilityLabel, /默认项目/)
    find(form(), 'Pressable').props.onPress()
    assert.equal(project().props.visible, true)
    assert.equal(form().props.dismissable, false)
    form().props.onClose()
    assert.equal(form().props.visible, true)
    assert.equal(find(project(), 'FieldRow'), undefined)
    assert.equal(find(project(), 'ListRow', '其他目录'), undefined)
    assert.equal(find(project(), 'ListRow', '隐藏项目'), undefined)
    assert.equal(find(project(), 'ListRow', '笔记').props.subtitle, undefined)
    find(project(), 'ListRow', ${JSON.stringify(project)}).props.onPress()
    assert.equal(form().props.dismissable, true)
    assert.match(JSON.stringify(execution()), /chosen-model.*默认权限/)
    assert.doesNotMatch(JSON.stringify([form(), execution()]), /电脑|工作树|通知|RuntimeSheet|前台|已到期/)
    const create = submit()
    assert.equal(create.disabled, false)
    create.onPress()
    create.onPress()
    await tick()
    assert.equal(writes.length, 1)
    creationId(writes[0])
    const body = writes[0][2]
    assert.deepEqual(body.execution, { kind: 'new-session' })
    assert.equal(body.schedule.kind, 'cron')
    assert.equal(body.providerId, 'mine')
    assert.equal(body.model, 'chosen-model')
    assert.equal(body.folderPath, ${project === '默认项目' ? 'undefined' : "'/private/project/笔记'"})
    assert.equal(body.notificationPolicy, 'none')
    for (const key of ['permissionMode', 'notification', 'channels', 'useWorktree']) assert.ok(!(key in body))
    assert.ok(!reads.includes(base + '/notification-capabilities'))
    assert.equal(form().props.visible, false)
    dispose()
  `)
})

test('本机缺少可用模型时提示配置，已有会话仍能按原绑定创建', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    responses['/api/providers'].providers[0].hasApiKey = false
  ` + openForm + `
    assert.equal(submit().disabled, true)
    assert.match(JSON.stringify(form()), /配置模型/)
    assert.ok(!reads.includes('/api/models/current'))
    find(execution(), 'Segmented').props.onChange('session')
    execution()
    await tick()
    find(execution(), 'TextButton', '选择要执行的会话').props.onPress()
    const sessions = find(execution(), 'FlatList').props
    const row = sessions.renderItem({ item: sessions.data[0] })
    assert.equal(row.props.title, '整理记录')
    assert.equal(row.props.detail, '笔记')
    row.props.onPress()
    assert.equal(submit().disabled, false)
    assert.doesNotMatch(JSON.stringify(form()), /配置模型/)
    submit().onPress()
    await tick()
    const body = writes[0][2]
    assert.deepEqual(body.execution, { kind: 'session', targetSessionId: sessionId })
    assert.equal(body.notificationPolicy, 'none')
    for (const key of ['model', 'providerId', 'permissionMode', 'folderPath', 'notification']) assert.ok(!(key in body))
    assert.ok(!reads.includes(base + '/notification-capabilities'))
    dispose()
  `)
})

test.each(['@phone', 'desk'])('忽略不同服务商的默认模型，重新读取后沿用原任务内容（%s）', host => {
  phoneScreen('route.host = ' + JSON.stringify(host) + '\n' + setup + `
    responses['/api/models/current'] = {
      providerId: null, model: { id: 'local:7b', context: '1m' }, selectedModelId: 'local:7b:1m',
    }
  ` + openForm + `
    assert.match(JSON.stringify(form()), /服务商已切换/)
    submit().onPress()
    await tick()
    assert.deepEqual(writes, [])
    responses['/api/models/current'].providerId = local ? 'mine' : 'desk-provider'
    find(form(), 'TextButton', '重新读取默认模型').props.onPress()
    form()
    await tick()
    submit().onPress()
    await tick()
    assert.equal(writes.length, 1)
    assert.equal(writes[0][2].prompt, '写日报')
    assert.equal(writes[0][2].providerId, local ? 'mine' : 'desk-provider')
    assert.equal(writes[0][2].model, 'local:7b:1m')
    dispose()
  `)
})

test('重新打开表单后清掉失效模型，重新读取保留任务内容并采用新配置', () => {
  phoneScreen("route.host = '@phone'\n" + setup + openForm + `
    assert.equal(submit().disabled, false)
    form().props.onClose()
    form()
    responses['/api/models/current'] = { model: null }
    find(list(), 'NavBar').props.right.props.onPress()
    assert.equal(submit().disabled, true)
    await tick()
    assert.match(JSON.stringify(form()), /配置模型/)
    responses['/api/providers'] = { activeId: 'other', providers: [{ id: 'other', hasApiKey: true }] }
    responses['/api/models/current'] = { model: { id: 'new-model' } }
    find(form(), 'TextButton', '重新读取默认模型').props.onPress()
    form()
    await tick()
    assert.equal(submit().disabled, false)
    submit().onPress()
    await tick()
    assert.equal(writes.length, 1)
    const body = writes[0][2]
    assert.equal(body.prompt, '写日报')
    assert.equal(body.providerId, 'other')
    assert.equal(body.model, 'new-model')
    dispose()
  `)
})

test('已有会话提交沿用原绑定，默认模型在点击时返回不吞掉创建', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    let finish
    responses['/api/models/current'] = () => new Promise(resolve => { finish = resolve })
  ` + openForm + `
    find(execution(), 'Segmented').props.onChange('session')
    execution()
    await tick()
    find(execution(), 'TextButton', '选择要执行的会话').props.onPress()
    const sessions = find(execution(), 'FlatList').props
    sessions.renderItem({ item: sessions.data[0] }).props.onPress()
    const create = submit()
    assert.equal(create.disabled, false)
    finish(Response.json({ providerId: 'another', model: { id: 'other' } }))
    await tick()
    create.onPress()
    await tick()
    assert.equal(writes.length, 1)
    assert.deepEqual(writes[0][2].execution, { kind: 'session', targetSessionId: sessionId })
    assert.ok(!('model' in writes[0][2]) && !('providerId' in writes[0][2]))
    dispose()
  `)
})

test('电脑定时任务重开时等本轮模型归属，冲突后重读采用新默认值', () => {
  phoneScreen("route.host = 'desk'\n" + setup + openForm + `
    const oldSubmit = submit().onPress
    form().props.onClose()
    form()
    let resolve
    responses['/api/models/current'] = () => new Promise(done => { resolve = done })
    find(list(), 'NavBar').props.right.props.onPress()
    submit().onPress()
    await tick()
    resolve(Response.json({ model: { id: 'other' }, providerId: 'elsewhere' }))
    await tick()
    oldSubmit()
    submit().onPress()
    await tick()
    assert.deepEqual(writes, [])
    assert.match(JSON.stringify(form()), /服务商已切换/)
    responses['/api/models/current'] = { model: { id: 'updated' }, providerId: 'desk-provider' }
    find(form(), 'TextButton', '重新读取默认模型').props.onPress()
    form()
    await tick()
    submit().onPress()
    await tick()
    assert.equal(writes.length, 1)
    assert.equal(writes[0][2].model, 'updated')
    assert.equal(writes[0][2].prompt, '写日报')
    dispose()
  `)
})

test('电脑定时任务重开保留手选模型，切换账号后旧选择失效', () => {
  phoneScreen("route.host = 'desk'\n" + setup + openForm + `
    find(form(), 'TextButton', '执行设置 · 模型、会话、工作树、通知').props.onPress()
    const choose = find(execution(), 'RuntimeSheet').props.onApply
    choose({ providerId: 'manual', modelId: 'my-model' })
    form().props.onClose()
    form()
    find(list(), 'NavBar').props.right.props.onPress()
    form()
    await tick()
    assert.equal(find(form(), ScheduleExecutionFields).props.value.runtime.modelId, 'my-model')
    const oldSubmit = submit().onPress
    client = connect('fixture-new')
    responses['/api/models/current'] = { model: { id: 'next' }, providerId: 'desk-provider' }
    form()
    choose({ providerId: 'old', modelId: 'late' })
    oldSubmit()
    await tick()
    assert.deepEqual(writes, [])
    assert.equal(find(form(), 'TextInput').props.value, '')
    find(form(), 'TextInput').props.onChangeText('写日报')
    submit().onPress()
    await tick()
    assert.equal(writes.length, 1)
    assert.equal(writes[0][2].model, 'next')
    assert.equal(writes[0][2].providerId, 'desk-provider')
    assert.equal(writes[0][2].prompt, '写日报')
    dispose()
  `)
})

test('远程电脑从列表新建，保留手动路径、模型、工作树和通知', () => {
  phoneScreen("route.host = 'desk'\n" + setup + openForm + `
    assert.match(find(list(), 'LargeTitle').props.subtitle, /书房电脑/)
    find(form(), 'Pressable').props.onPress()
    find(project(), 'FieldRow', '路径').props.onChangeText('/home/other')
    find(project(), 'Button', '使用这个路径').props.onPress()
    find(form(), 'TextButton', '执行设置 · 模型、会话、工作树、通知').props.onPress()
    execution()
    await tick()
    find(execution(), 'Switch', '在新工作树中运行').props.onValueChange(true)
    find(execution(), ScheduleChoice, '仅失败').props.onPress()
    find(execution(), ScheduleChoice, '飞书').props.onPress()
    submit().onPress()
    await tick()
    const body = writes[0][2]
    assert.equal(body.folderPath, '/home/other')
    assert.equal(body.permissionMode, 'bypassPermissions')
    assert.equal(body.providerId, 'desk-provider')
    assert.equal(body.useWorktree, true)
    assert.equal(body.notificationPolicy, 'failed')
    assert.deepEqual(body.notification, { enabled: true, channels: ['desktop', 'feishu'] })
    assert.ok(!reads.includes('/api/providers'))
    dispose()
  `)
})

test('单次任务显示完整的时区和项目，立即运行前说明原计划将关闭', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    const { ScheduleLine } = require('./src/ui/schedules/parts')
    const { ConfirmSheet } = require('./src/ui/activity/ConfirmSheet')
    route.id = taskId
    tasks.push({
      id: taskId, prompt: '检查', enabled: true, revision: 1,
      folderPath: app.phoneProject + '/笔记', execution: { kind: 'new-session' },
      schedule: { kind: 'once', runAt: '2030-09-01T10:00:00Z', timeZone: 'Asia/Shanghai' },
    })
    const routeDetail = Detail()
    const detail = screen(routeDetail.type)
    const view = () => detail.render(routeDetail.props)
    view()
    await tick()
    const line = ScheduleLine(find(view(), ScheduleLine).props)
    assert.match(JSON.stringify(line), /Asia\\/Shanghai.*笔记/)
    assert.notEqual(line.props.numberOfLines, 1)
    find(view(), 'Button', '现在跑一次').props.onPress()
    assert.match(find(view(), ConfirmSheet).props.detail, /原定时间/)
    detail.dispose()
  `)
})

test('旧计划的列表、详情和编辑说明按同名任务各自的完整快照显示', () => {
  phoneScreen("route.host = 'desk'\n" + setup + `
    const { ScheduleRow } = require('./src/ui/schedules/ScheduleRow')
    const { ScheduleLine } = require('./src/ui/schedules/parts')
    const { EditTimeSheet } = require('./src/ui/schedules/EditTimeSheet')
    const old = { name: '同名检查', prompt: '检查', createdAt: 1, enabled: true, revision: 3, cron: '0 9 * * 1,7' }
    tasks.push({ ...old, id: 'other', recurring: true }, { ...old, id: taskId }, {
      ...old, id: 'zoned', schedule: { kind: 'cron', expression: old.cron, timeZone: 'UTC' }, recurring: true,
    })
    const summary = tree => JSON.stringify(ScheduleLine(find(tree, ScheduleLine).props).props.children)
    list()
    await tick()
    assert.match(find(list(), 'LargeTitle').props.subtitle, /书房电脑.*EchoFlow AgentMates.*旧计划.*电脑本地时间.*指定时区/)
    const first = ScheduleRow(find(list(), ScheduleRow).props)
    assert.match(summary(first), /0 9 \\* \\* 1,7/)
    assert.doesNotMatch(summary(first), /仅一次|每周|周日/)
    route.id = taskId
    const detail = screen(Detail().type)
    const view = () => detail.render(Detail().props)
    view()
    await tick()
    assert.match(summary(view()), /仅一次.*0 9 \\* \\* 1,7/)
    find(view(), 'Button', '改执行时间').props.onPress()
    const editor = screen(EditTimeSheet)
    const edit = () => editor.render(find(view(), EditTimeSheet).props)
    assert.match(JSON.stringify(find(edit(), 'Callout').props.children), /只运行一次/)
    find(edit(), 'Button', '保存').props.onPress()
    await tick()
    assert.deepEqual(writes, [])
    editor.dispose()
    detail.dispose()
    page.dispose()
  `)
})

test('旧计划手动运行只提示已启用的完整单次任务，沿用版本和目标', () => {
  phoneScreen("route.host = 'desk'\n" + setup + `
    const { ConfirmSheet } = require('./src/ui/activity/ConfirmSheet')
    const { EditTimeSheet } = require('./src/ui/schedules/EditTimeSheet')
    const old = { id: taskId, name: '同名检查', cron: '0 9 * * *', prompt: '检查', createdAt: 0 }
    route.id = taskId
    for (const [task, warn, explanation] of [
      [old, true, '只运行一次'],
      [{ ...old, recurring: false, enabled: true, revision: 3 }, true, '只运行一次'],
      [{ ...old, recurring: true }, false, '按原规则重复'],
      [{ ...old, enabled: false }, false, '只运行一次'],
      [{ ...old, scheduleState: 'paused' }, false, '只运行一次'],
      [{ ...old, scheduleState: 'paused', schedule: { kind: 'once', runAt: '2035-10-23T10:00:00Z', timeZone: 'UTC' } }, false],
      [{ ...old, recurring: false, schedule: { kind: 'cron', expression: old.cron, timeZone: 'UTC' } }, false],
      [{ id: taskId, name: old.name, cron: old.cron, promptPreview: old.prompt, revision: 3 }, false],
    ]) {
      tasks.splice(0, tasks.length, { ...old, id: 'other', recurring: !task.recurring }, task)
      const detail = screen(Detail().type)
      const view = () => detail.render(Detail().props)
      view()
      await tick()
      find(view(), 'Button', '改执行时间').props.onPress()
      const editor = screen(EditTimeSheet)
      const edit = editor.render(find(view(), EditTimeSheet).props)
      const hint = JSON.stringify(find(edit, 'Callout')?.props.children ?? '')
      if (explanation) assert.ok(hint.includes(explanation), hint)
      else assert.doesNotMatch(hint, /只运行一次|按原规则重复/)
      edit.props.onClose()
      editor.dispose()
      find(view(), 'Button', '现在跑一次').props.onPress()
      const sheet = find(view(), ConfirmSheet).props
      assert.equal(sheet.visible, true)
      assert.match(sheet.detail, /电脑.*可修改文件和执行命令/)
      assert.equal(sheet.detail.includes('原定时间不会再次执行'), warn)
      assert.deepEqual(writes, [])
      if (warn) {
        find(ConfirmSheet(sheet), 'Button', '立即运行').props.onPress()
        await tick()
        assert.deepEqual(writes.splice(0), [['POST', taskPath + '/run', task.revision ? { expectedRevision: task.revision } : {}]])
      } else sheet.onClose()
      detail.dispose()
    }
    page.dispose()
  `)
})

test.each(['@phone', 'desk'])('%s 从列表进入详情，启停、改时间、运行、查看结果和删除都使用原设备', id => {
  phoneScreen('route.host = ' + JSON.stringify(id) + '\n' + setup + `
    const { ScheduleRow } = require('./src/ui/schedules/ScheduleRow')
    const { ScheduleLine } = require('./src/ui/schedules/parts')
    const { ConfirmSheet } = require('./src/ui/activity/ConfirmSheet')
    const { EditTimeSheet } = require('./src/ui/schedules/EditTimeSheet')
    const { RunResultSheet } = require('./src/ui/schedules/RunResultSheet')
    const { RunRow } = require('./src/ui/schedules/RunRow')
    tasks.push({
      id: taskId, prompt: '检查', enabled: true, revision: 4, cron: '0 9 * * *',
      folderPath: local ? app.phoneProject : '/home/repo',
      schedule: { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' },
      execution: { kind: 'new-session' },
    })
    list()
    await tick()
    const row = ScheduleRow(find(list(), ScheduleRow).props)
    assert.equal(find(row, ScheduleLine).props.extras[0], local ? '默认项目' : 'repo')
    find(row, 'Switch').props.onValueChange(false)
    tasks[0] = { ...tasks[0], enabled: false, revision: 5 }
    await tick()
    assert.deepEqual(writes.shift(), ['PUT', taskPath, { enabled: false, expectedRevision: 4 }])
    assert.equal(find(list(), ScheduleRow).props.enabled, false)
    find(row, 'Pressable').props.onPress()
    const target = navigation.pop()
    assert.deepEqual(target, { pathname: '/schedule/[id]', params: { id: taskId, host: host.id } })
    Object.assign(route, target.params)
    page.dispose()
    const routeDetail = Detail()
    const detail = screen(routeDetail.type)
    const view = () => detail.render(routeDetail.props)
    view()
    await tick()
    if (local) assert.doesNotMatch(JSON.stringify(view()), /电脑|前台|已到期/)
    assert.equal(find(view(), 'Switch').props.value, false)
    find(view(), 'Switch').props.onValueChange(true)
    tasks[0] = { ...tasks[0], enabled: true, revision: 6 }
    await tick()
    assert.deepEqual(writes.shift(), ['PUT', taskPath, { enabled: true, expectedRevision: 5 }])
    find(view(), 'Button', '改执行时间').props.onPress()
    const editor = screen(EditTimeSheet)
    const edit = () => editor.render(find(view(), EditTimeSheet).props)
    const times = screen(ScheduleFields)
    find(times.render(find(edit(), ScheduleFields).props), ScheduleChoice, '12:00').props.onPress()
    find(edit(), 'Button', '保存').props.onPress()
    await tick()
    const [method, path, update] = writes.shift()
    assert.deepEqual([method, path, update.expectedRevision], ['PUT', taskPath, 6])
    assert.deepEqual(update.schedule, { kind: 'cron', expression: '0 12 * * *', timeZone: 'UTC' })
    for (const key of ['enabled', 'execution', 'notification', 'permissionMode']) assert.ok(!(key in update))
    times.dispose()
    editor.dispose()
    find(view(), 'Button', '现在跑一次').props.onPress()
    const confirm = () => ConfirmSheet(find(view(), ConfirmSheet).props)
    assert.match(JSON.stringify(confirm()), local ? /此手机/ : /电脑/)
    assert.doesNotMatch(find(view(), ConfirmSheet).props.detail, /原定时间/)
    const run = find(confirm(), 'Button', '立即运行').props.onPress
    run()
    run()
    runs.push({ id: runId, taskId, status: 'completed', startedAt: new Date().toISOString() })
    await tick()
    assert.deepEqual(writes.splice(0), [['POST', taskPath + '/run', { expectedRevision: 6 }]])
    responses[base + '/runs/' + runId] = { run: { ...runs[0], output: '完成报告' } }
    find(view(), RunRow).props.onPress()
    runs[0] = { ...runs[0], sessionId }
    await tick()
    const result = RunResultSheet(find(view(), RunResultSheet).props)
    assert.equal(find(result, 'Mono').props.children, '完成报告')
    result.props.onClose()
    find(view(), RunRow).props.onPress()
    assert.deepEqual(navigation.pop(), { pathname: '/chat/[id]', params: { id: sessionId, host: host.id } })
    find(view(), 'DangerRowButton', '删除这个定时任务').props.onPress()
    find(confirm(), 'Button', '确认删除').props.onPress()
    await tick()
    assert.deepEqual(writes, [['DELETE', taskPath, { expectedRevision: 6 }]])
    assert.equal(navigation.pop(), 'back')
    detail.dispose()
  `)
})

test.each(['skipped', 'uncertain', 'diverged', 'reviewed', 'legacy'])('配对 Git 审查 %s 在列表、详情和结果页使用同一次运行', outcome => {
  phoneScreen("route.host = 'desk'\n" + setup + `
    const { ScheduleRow } = require('./src/ui/schedules/ScheduleRow')
    const { RunRow } = require('./src/ui/schedules/RunRow')
    const { RunResultSheet } = require('./src/ui/schedules/RunResultSheet')
    const { ConfirmSheet } = require('./src/ui/activity/ConfirmSheet')
    const outcome = '${outcome}'
    const legacy = outcome === 'legacy'
    const blocked = outcome === 'uncertain' || outcome === 'diverged'
    const linked = outcome === 'uncertain' || outcome === 'reviewed'
    const label = {
      skipped: '无新提交，已跳过', uncertain: '审查结果未确认', diverged: '审查基线已偏离分支',
      reviewed: '已审查', legacy: '完成',
    }[outcome]
    tasks.push({
      id: taskId, name: '检查', prompt: '检查', enabled: true, revision: 2, cron: '0 9 * * *',
      scheduleState: blocked ? 'paused' : 'active', execution: { kind: 'new-session' },
      ...(!legacy && { review: outcome === 'reviewed' ? null : { branch: 'current' } }),
      ...(blocked && { reviewState: { blocked: { reason: outcome, runId } } }),
    })
    const summary = {
      id: runId, taskId, startedAt: '2026-10-23T01:00:00Z',
      status: outcome === 'uncertain' ? 'timeout' : outcome === 'diverged' ? 'failed' : 'completed',
      hasOutput: outcome === 'reviewed', hasError: blocked,
      ...(!legacy && { review: { outcome } }), ...(linked && { sessionId }),
    }
    runs.push(summary)
    const path = base + '/runs/' + runId
    const range = {
      branch: 'release/test', base: 'a'.repeat(40), head: (outcome === 'skipped' ? 'a' : 'b').repeat(40),
      count: outcome === 'skipped' ? 0 : 3,
    }
    responses[path] = { run: {
      ...summary, taskName: '检查', prompt: '运行记录内部提示', ...(blocked && { error: '诊断信息' }),
      ...(outcome === 'reviewed' && { output: '审查报告' }),
      ...(!legacy && { review: { outcome, ...(outcome !== 'diverged' && { range }) } }),
    } }
    route.id = taskId
    const detail = screen(Detail().type)
    const view = () => detail.render(Detail().props)
    try {
      list()
      view()
      await tick()
      const row = ScheduleRow(find(list(), ScheduleRow).props)
      const recent = RunRow(find(view(), RunRow).props)
      assert.ok(JSON.stringify(row).includes(label), '列表缺少 ' + label)
      assert.ok(recent.props.accessibilityLabel.includes(label), '运行记录缺少 ' + label)
      const run = find(view(), 'Button', '现在跑一次').props
      assert.equal(run.disabled, blocked)
      if (blocked) {
        assert.match(find(view(), 'Callout').props.children, /暂停.*电脑.*重置/)
        assert.equal(find(row, 'Switch'), undefined)
        assert.equal(find(view(), 'Switch'), undefined)
        run.onPress()
        assert.equal(find(view(), ConfirmSheet).props.visible, false)
      }
      assert.ok(!reads.includes(path))
      recent.props.onPress()
      await tick()
      assert.equal(reads.filter(url => url === path).length, 1)
      const sheet = RunResultSheet(find(view(), RunResultSheet).props)
      const rendered = JSON.stringify(sheet)
      assert.equal(sheet.props.visible, true)
      assert.doesNotMatch(rendered, /运行记录内部提示|current/)
      if (blocked) assert.equal(find(sheet, 'InlineError').props.text, '诊断信息')
      if (outcome === 'reviewed') assert.equal(find(sheet, 'Mono').props.children, '审查报告')
      if (legacy) assert.match(rendered, /暂无输出记录/)
      else {
        assert.ok(rendered.includes(label), '结果页缺少 ' + label)
        assert.doesNotMatch(rendered, /暂无输出记录/)
        if (outcome === 'diverged') assert.doesNotMatch(rendered, /个提交/)
        else {
          assert.ok(rendered.includes('release/test'))
          assert.ok(rendered.includes(range.count + ' 个提交'))
          if (linked) assert.ok(rendered.includes('aaaaaaaaaaaa..bbbbbbbbbbbb'))
        }
      }
      const session = find(sheet, 'Button', '打开关联会话')
      if (linked) {
        session.props.onPress()
        assert.deepEqual(navigation.pop(), { pathname: '/chat/[id]', params: { id: sessionId, host: host.id } })
        recent.props.onPress()
        await tick()
        const previous = RunResultSheet(find(view(), RunResultSheet).props)
        client = connect()
        view()
        await tick()
        assert.equal(find(view(), RunResultSheet).props.run, null)
        find(previous, 'Button', '打开关联会话').props.onPress()
        assert.deepEqual(navigation, [])
      } else assert.equal(session, undefined)
      assert.deepEqual(writes, [])
    } finally { detail.dispose(); page.dispose() }
  `)
})

test('配对 Git 审查阻塞会撤销同修订的旧确认和开关，按阻塞记录核对，电脑重置后恢复', () => {
  manualRun('desk', `
    const { ScheduleRow } = require('./src/ui/schedules/ScheduleRow')
    const { RunResultSheet } = require('./src/ui/schedules/RunResultSheet')
    const oldConfirm = submit().onPress
    const oldToggle = find(view(), 'Switch').props.onValueChange
    const range = { branch: 'main', head: 'c'.repeat(40), count: 1 }
    tasks[0].review = { branch: 'main' }
    tasks[0].reviewState = { pending: { occurrenceId: 'pending', runId, range } }
    await refresh()
    assert.equal(run().disabled, true)
    assert.match(find(view(), 'Callout').props.children, /等待审查回执.*main.*cccccccccccc/)
    assert.equal(sheet().visible, false)
    oldConfirm()
    assert.deepEqual(writes, [])

    const detailPoll = poll
    const row = () => ScheduleRow(find(list(), ScheduleRow).props)
    list()
    await tick()
    const oldListToggle = find(row(), 'Switch').props.onValueChange
    tasks[0].reviewState = { blocked: { reason: 'uncertain', runId } }
    tasks[0].scheduleState = 'paused'
    runs.push({ id: '222222222222', taskId, status: 'completed', startedAt: '2026-10-24T01:00:00Z' })
    find(list(), 'ScrollView').props.refreshControl.props.onRefresh()
    detailPoll()
    await tick()
    assert.match(find(row(), 'Pressable').props.accessibilityLabel, /未确认/)
    assert.equal(run().disabled, true)
    oldListToggle(true)
    oldToggle(true)
    assert.deepEqual(writes, [])
    const path = base + '/runs/' + runId
    const record = { id: runId, taskId, startedAt: '2026-10-23T01:00:00Z', status: 'failed', review: { outcome: 'uncertain', range } }
    responses[path] = { run: { ...record, taskId: 'deadbeef', sessionId } }
    const check = () => find(view(), 'TextButton', '核对运行记录').props.onPress()
    check()
    await tick()
    assert.equal(reads.filter(url => url === path).length, 1)
    assert.equal(find(view(), RunResultSheet).props.run, null)
    assert.deepEqual(navigation, [])
    responses[path] = { run: { ...record, id: '222222222222', sessionId } }
    check()
    await tick()
    assert.match(find(view(), 'InlineError').props.text, /不匹配/)
    assert.equal(find(view(), RunResultSheet).props.run, null)
    responses[path] = { run: record }
    check()
    await tick()
    const result = find(view(), RunResultSheet).props
    assert.equal(result.run.id, runId)
    assert.match(JSON.stringify(RunResultSheet(result)), /cccccccccccc/)
    result.onClose()
    tasks[0].reviewState = {}
    tasks[0].scheduleState = 'active'
    runs[0] = record
    detailPoll()
    await tick()
    assert.equal(run().disabled, false)
    assert.equal(find(view(), 'TextButton', '核对运行记录'), undefined)
    assert.deepEqual(writes, [])
  `)
})

test('配对 Git 审查两次读取间出现阻塞时立即核对任务，历史分叉不阻止重置后运行', () => {
  manualRun('desk', `
    const stale = submit().onPress
    tasks[0].review = { branch: 'main' }
    const path = taskPath + '/runs?limit=20&summaryOnly=true'
    runs.push({ id: runId, taskId, startedAt: '2026-10-23T01:00:00Z', status: 'failed', review: { outcome: 'diverged' } })
    responses[path] = () => {
      tasks[0].reviewState = { blocked: { reason: 'diverged', runId } }
      tasks[0].scheduleState = 'paused'
      return Response.json({ runs })
    }
    await refresh()
    assert.equal(run().disabled, true)
    assert.match(find(view(), 'Callout').props.children, /第一父链/)
    stale()
    assert.deepEqual(writes, [])
    responses[path] = { runs }
    tasks[0].reviewState = {}
    tasks[0].scheduleState = 'active'
    tasks[0].revision++
    await refresh()
    assert.equal(run().disabled, false)
    const before = reads.length
    await refresh()
    assert.deepEqual(reads.slice(before), [base, path])
  `)
})

test('配对设备定时任务的运行记录打开工作区原会话', () => {
  phoneScreen("route.host = 'desk'\n" + setup + `
    const { RunRow } = require('./src/ui/schedules/RunRow')
    route.id = taskId
    tasks.push({
      id: taskId, prompt: '检查', enabled: true, revision: 1, execution: { kind: 'new-session' },
      schedule: { kind: 'once', runAt: '2035-10-23T10:00:00Z', timeZone: 'UTC' },
    })
    runs.push({ id: runId, taskId, sessionId, status: 'completed', startedAt: new Date().toISOString() })
    const targets = []
    require('expo-router').router.dismissTo = target => navigation.push(target)
    const release = require('./src/ui/navigation').bindWorkspaceSettings(host.id, assert.fail, {
      drafts: new Map(), open: target => targets.push(target),
    })
    const detail = screen(Detail().type)
    const view = () => detail.render(Detail().props)
    view()
    await tick()
    find(view(), RunRow).props.onPress()
    assert.deepEqual(targets, [{ type: 'session', sessionId }])
    assert.deepEqual(navigation, ['/'])
    assert.deepEqual(writes, [])
    release()
    detail.dispose()
    page.dispose()
  `)
})

test.each(['@phone', 'desk'])('%s 单次任务已认领就撤下下次时间，完成后列表和详情的旧开关也失效', host => {
  phoneScreen('route.host = ' + JSON.stringify(host) + '\n' + setup + `
    const { ScheduleRow } = require('./src/ui/schedules/ScheduleRow')
    const { DotLine, ScheduleLine } = require('./src/ui/schedules/parts')
    const schedule = { kind: 'once', runAt: '2099-01-01T01:00:00Z', timeZone: 'Asia/Shanghai' }
    tasks.push({ id: taskId, prompt: '检查', cron: '', schedule })
    runs.push({ id: runId, taskId, status: 'completed', startedAt: new Date().toISOString() })
    route.id = taskId
    const detail = screen(Detail().type)
    const view = () => detail.render(Detail().props)
    const row = () => ScheduleRow(find(list(), ScheduleRow).props)
    const polls = []
    const original = globalThis.setInterval
    globalThis.setInterval = (callback, ms, ...args) => {
      if (ms === 5000) polls.push(callback)
      return original(callback, ms, ...args)
    }
    const refresh = async patch => {
      tasks[0] = { ...tasks[0], ...patch }
      for (const poll of polls) poll()
      await tick()
    }
    try {
      list()
      view()
      await tick()
      assert.match(find(row(), DotLine).props.text, /下次.*09:00/)
      assert.match(find(view(), ScheduleLine).props.extras[1], /下次.*09:00/)
      await refresh({ revision: 1, scheduleState: 'active', lastFiredAt: runs[0].startedAt })
      assert.doesNotMatch(find(row(), DotLine).props.text, /下次/)
      assert.doesNotMatch(find(view(), ScheduleLine).props.extras[1], /下次/)
      await refresh({ revision: 2, scheduleState: 'paused' })
      assert.equal(find(row(), 'Switch').props.value, false)
      assert.equal(find(view(), 'Switch').props.value, false)
      await refresh({ revision: 2, scheduleState: 'paused', enabled: false })
      const listToggle = find(row(), 'Switch').props.onValueChange
      const detailToggle = find(view(), 'Switch').props.onValueChange
      await refresh({ revision: 3, scheduleState: 'completed' })
      assert.equal(find(row(), ScheduleLine).props.extras[1], '已完成')
      assert.equal(find(view(), ScheduleLine).props.extras[1], '已完成')
      listToggle(true)
      detailToggle(true)
      await tick()
      assert.deepEqual(writes, [])
      assert.equal(find(row(), 'Switch'), undefined)
      assert.equal(find(view(), 'Switch'), undefined)
      find(row(), 'Pressable').props.onPress()
      assert.deepEqual(navigation.pop().params, { id: taskId, host: host.id })
      assert.equal(find(view(), 'Button', '现在跑一次').props.disabled, false)
    } finally {
      globalThis.setInterval = original
      detail.dispose()
      page.dispose()
    }
  `)
})

function legacyEditor(task: object, scenario: string) {
  phoneScreen("route.host = 'desk'\n" + setup + `
    const { setSystemTime } = require('bun:test')
    const { EditTimeSheet } = require('./src/ui/schedules/EditTimeSheet')
    const { TimeField } = require('./src/ui/schedules/parts')
    setSystemTime(new Date('2036-02-20T04:00:00Z'))
    route.id = taskId
    tasks.push({ id: taskId, prompt: '检查', cron: '0 9 * * *', createdAt: 1, enabled: true, ...${JSON.stringify({ revision: 4, ...task })} })
    const detail = screen(Detail().type)
    const view = () => detail.render(Detail().props)
    const editor = screen(EditTimeSheet)
    const fields = screen(ScheduleFields)
    let latest
    const edit = () => {
      const props = find(view(), EditTimeSheet).props
      return editor.render({ ...props, task: latest || props.task })
    }
    const form = () => fields.render(find(edit(), ScheduleFields).props)
    const choice = name => find(form(), ScheduleChoice, name).props.onPress()
    const button = name => find(edit(), 'Button', name)?.props
    const save = () => button('保存').onPress()
    const confirm = () => button('确认转换')
    const flat = node => node?.props ? [node, ...[node.props.children].flat(Infinity).flatMap(flat)] : []
    const zone = () => flat(form()).find(node => node.props.accessibilityLabel === '时区').props
    const openZone = () => find(form(), 'TextButton', '时区 · 电脑本地时间').props.onPress()
    const preview = () => flat(form()).find(node => node.props.accessibilityLiveRegion === 'polite').props.children
    const clock = time => find(form(), TimeField).props.onChangeText(time)
    try {
      view()
      await tick()
      find(view(), 'Button', '改执行时间').props.onPress()
      ${scenario}
    } finally {
      fields.dispose()
      editor.dispose()
      detail.dispose()
      page.dispose()
      setSystemTime()
    }
  `)
}

const markedCron = {
  cronRunsOnce: true,
  cron: '0 1 * * *',
  schedule: { kind: 'cron', expression: '00 09 * * *', timeZone: 'Asia/Kathmandu' },
}

test('一次性 Cron 在列表、详情与编辑预览沿用指定时区，时间往返零写入', () => {
  legacyEditor(markedCron, `
    const { ScheduleRow } = require('./src/ui/schedules/ScheduleRow')
    const { ScheduleLine } = require('./src/ui/schedules/parts')
    list()
    await tick()
    for (const tree of [ScheduleRow(find(list(), ScheduleRow).props), view()]) {
      const line = JSON.stringify(ScheduleLine(find(tree, ScheduleLine).props).props.children)
      assert.match(line, /仅一次.*09:00/)
      assert.ok(line.includes(tasks[0].schedule.timeZone))
      assert.doesNotMatch(line, /每天|电脑本地时间|01:00/)
    }
    const initial = preview()
    assert.match(initial, /仅一次.*09:00/)
    assert.ok(initial.includes(tasks[0].schedule.timeZone))
    clock('11:15')
    assert.match(preview(), /循环.*11:15/)
    clock('09:00')
    assert.equal(preview(), initial)
    save()
    await tick()
    assert.deepEqual(writes, [])
    assert.equal(find(view(), EditTimeSheet).props.visible, false)
  `)
})

test('一次性 Cron 仅改时区也要对照原新规则，拒绝后必须重新确认', () => {
  const expression = '00 09 */2 */3 0,5-7/2'
  legacyEditor({ ...markedCron, recurring: false, schedule: { ...markedCron.schedule, expression } }, `
    find(form(), 'TextButton', '时区 · Asia/Kathmandu').props.onPress()
    choice('UTC')
    save()
    await tick()
    assert.deepEqual(writes, [])
    const comparison = find(edit(), 'Callout').props.children
    const cron = tasks[0].schedule.expression
    assert.ok(comparison.includes('原规则 · Asia/Kathmandu · 仅一次'))
    assert.ok(comparison.includes('新规则 · UTC · 循环'))
    assert.equal(comparison.split(cron).length, 3)
    assert.doesNotMatch(comparison, /电脑本地时间|星期 7 不匹配|从 N 起算|0 1 /)
    const update = ['PUT', taskPath, {
      schedule: { kind: 'cron', expression: cron, timeZone: 'UTC' }, cron, recurring: true, expectedRevision: 4,
    }]
    replyToUpdate = () => Response.json({ message: '暂时无法保存' }, { status: 503 })
    const first = confirm().onPress
    first()
    first()
    await tick()
    assert.equal(find(edit(), 'InlineError').props.text, '暂时无法保存')
    assert.equal(confirm(), undefined)
    replyToUpdate = undefined
    save()
    first()
    assert.deepEqual(writes, [update])
    confirm().onPress()
    await tick()
    assert.deepEqual(writes, [update, update])
    assert.equal(find(view(), EditTimeSheet).props.visible, false)
  `)
})

test('一次性 Cron 改时间扩为循环须确认，继续编辑和改稿撤销授权', () => {
  legacyEditor(markedCron, `
    clock('11:15')
    save()
    assert.deepEqual(writes, [])
    const canceled = confirm().onPress
    button('继续编辑').onPress()
    canceled()
    save()
    const stale = confirm().onPress
    clock('12:30')
    stale()
    assert.equal(confirm(), undefined)
    save()
    const comparison = find(edit(), 'Callout').props.children
    assert.ok(comparison.includes('原规则 · Asia/Kathmandu · 仅一次'))
    assert.ok(comparison.includes(tasks[0].schedule.expression))
    assert.ok(comparison.includes('新规则 · Asia/Kathmandu · 循环'))
    const cron = '30 12 * * *'
    assert.ok(comparison.includes(cron))
    assert.deepEqual(writes, [])
    confirm().onPress()
    await tick()
    assert.deepEqual(writes, [['PUT', taskPath, {
      schedule: { ...tasks[0].schedule, expression: cron }, cron, recurring: true, expectedRevision: 4,
    }]])
  `)
})

test('一次性 Cron 标记在编辑时才由轮询补齐，旧草稿不能直接写成循环', () => {
  legacyEditor({ schedule: markedCron.schedule }, `
    clock('11:15')
    const stale = button('保存').onPress
    latest = { ...tasks[0], cronRunsOnce: true }
    edit()
    stale()
    save()
    await tick()
    assert.deepEqual(writes, [])
    assert.equal(find(view(), EditTimeSheet).props.visible, true)
    assert.ok(confirm() || button('保存')?.disabled)
  `)
})

test('一次性 Cron 同修订撤回标记时，已打开的循环确认失效', () => {
  legacyEditor(markedCron, `
    clock('11:15')
    save()
    const stale = confirm().onPress
    latest = { ...tasks[0], cronRunsOnce: undefined }
    edit()
    stale()
    await tick()
    assert.deepEqual(writes, [])
    assert.equal(confirm(), undefined)
    assert.equal(button('保存').disabled, true)
    assert.match(find(edit(), 'InlineError').props.text, /重新打开/)
  `)
})

test('一次性 Cron 显式改为单次绝对时刻沿用原提交协议', () => {
  legacyEditor(markedCron, `
    choice('30 分钟后')
    save()
    await tick()
    assert.deepEqual(writes, [['PUT', taskPath, {
      schedule: { kind: 'once', runAt: '2036-02-20T04:30:00.000Z', timeZone: 'Asia/Kathmandu' },
      recurring: false, expectedRevision: 4,
    }]])
  `)
})

test.each(['仅一次', '30 分钟后', '明早 9 点', '工作日 9 点', '输入时区', '点选时区', '快捷与时区'])('旧单次从%s往返后同值关闭，不写入手机时区', entry => {
  legacyEditor({ cron: '00 11 * * *' }, `
    const entry = ${JSON.stringify(entry)}
    if (entry === '快捷与时区') {
      choice('工作日 9 点')
      find(form(), 'TextButton', '时区 · ' + Intl.DateTimeFormat().resolvedOptions().timeZone).props.onPress()
      const initial = zone().value
      choice(initial === 'UTC' ? 'Asia/Shanghai' : 'UTC')
      choice('每天')
      choice(initial)
    } else if (entry.endsWith('时区')) {
      openZone()
      const initial = zone().value
      if (entry === '输入时区') {
        zone().onChangeText('No/Such')
        zone().onChangeText(initial)
      } else {
        choice(initial === 'UTC' ? 'Asia/Shanghai' : 'UTC')
        choice(initial)
      }
    } else {
      choice(entry)
      choice('每天')
    }
    save()
    await tick()
    assert.deepEqual(writes, [])
    assert.equal(find(view(), EditTimeSheet).props.visible, false)
  `)
})

test.each([{}, { recurring: false }, { recurring: true }])('旧计划 %j 普通编辑沿用电脑时钟和次数，撤销快捷转换保留先前改稿', task => {
  legacyEditor(task, `
    assert.equal(preview(), (tasks[0].recurring ? '每天' : '仅一次') + ' 09:00 · 电脑本地时间')
    clock('11:15')
    choice('工作日 9 点')
    find(edit(), 'TextButton', '恢复电脑本地时间').props.onPress()
    assert.equal(find(form(), TimeField).props.value, '11:15')
    save()
    await tick()
    assert.deepEqual(writes, [['PUT', taskPath, { cron: '15 11 * * *', expectedRevision: 4 }]])
  `)
})

test.each(['仅一次', '30 分钟后', '明早 9 点', '工作日 9 点', '指定时区', '同区快捷键'])('旧计划通过%s转换前先审阅，确认只发送一次', entry => {
  legacyEditor({ recurring: false }, `
    const entry = ${JSON.stringify(entry)}
    const phone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const timeZone = entry === '指定时区' ? 'Asia/Kathmandu' : phone
    if (entry === '指定时区' || entry === '同区快捷键') {
      openZone()
      if (entry === '指定时区') zone().onChangeText(timeZone)
      else choice(phone)
    } else choice(entry)
    save()
    await tick()
    assert.deepEqual(writes, [])
    const comparison = find(edit(), 'Callout').props.children
    assert.ok(comparison.includes('原规则') && comparison.includes('电脑本地时间') && comparison.includes('0 9 * * *'))
    assert.ok(comparison.includes('新规则') && comparison.includes(timeZone))
    const single = ['仅一次', '30 分钟后', '明早 9 点'].includes(entry)
    assert.ok(comparison.includes(single ? '仅一次' : '循环'))
    assert.doesNotMatch(comparison, /下次/)
    const commit = confirm().onPress
    commit()
    commit()
    await tick()
    const expression = entry === '工作日 9 点' ? '0 9 * * 1-5' : '0 9 * * *'
    const tomorrow = new Date()
    tomorrow.setDate(tomorrow.getDate() + 1)
    tomorrow.setHours(9, 0, 0, 0)
    const runAt = entry === '明早 9 点' ? tomorrow.toISOString() : '2036-02-20T04:30:00.000Z'
    const expected = single
      ? { schedule: { kind: 'once', runAt, timeZone }, recurring: false }
      : { schedule: { kind: 'cron', expression, timeZone }, recurring: true, cron: expression }
    assert.deepEqual(writes, [['PUT', taskPath, { ...expected, expectedRevision: 4 }]])
  `)
})

test('继续编辑、改稿、切换目标和轮询改版后旧转换按钮失效，重新确认沿用打开版本', () => {
  legacyEditor({ recurring: true }, `
    openZone()
    zone().onChangeText('Asia/Kathmandu')
    save()
    assert.deepEqual(writes, [])
    const canceled = confirm().onPress
    button('继续编辑').onPress()
    canceled()
    assert.equal(confirm(), undefined)
    save()
    const edited = confirm().onPress
    clock('12:30')
    edited()
    assert.equal(confirm(), undefined)
    save()
    const switched = confirm().onPress
    latest = { ...tasks[0], id: 'different' }
    edit()
    switched()
    assert.equal(confirm(), undefined)
    latest = { ...tasks[0] }
    edit()
    save()
    const outdated = confirm().onPress
    latest = { ...tasks[0], revision: 5 }
    edit()
    outdated()
    assert.equal(confirm(), undefined)
    assert.deepEqual(writes, [])
    save()
    latest = { ...latest }
    edit()
    confirm().onPress()
    await tick()
    const cron = '30 12 * * *'
    assert.deepEqual(writes, [['PUT', taskPath, {
      schedule: { kind: 'cron', expression: cron, timeZone: 'Asia/Kathmandu' },
      cron, recurring: true, expectedRevision: 4,
    }]])
  `)
})

test('轮询改版当帧撤销确认，返回原版本后保留两份草稿并要求重新确认', () => {
  legacyEditor({ recurring: true }, `
    clock('11:15')
    choice('工作日 9 点')
    clock('12:30')
    save()
    const stale = confirm().onPress
    latest = { ...tasks[0], revision: 5 }
    assert.equal(find(edit(), 'Button', '确认转换'), undefined)
    latest = { ...tasks[0] }
    assert.equal(confirm(), undefined)
    assert.equal(find(form(), TimeField).props.value, '12:30')
    save()
    stale()
    assert.deepEqual(writes, [])
    assert.ok(confirm())
    button('继续编辑').onPress()
    find(edit(), 'TextButton', '恢复电脑本地时间').props.onPress()
    assert.equal(find(form(), TimeField).props.value, '11:15')
  `)
})

test('无修订旧规则转换展示两种匹配方式，保留原表达式且不补版本', () => {
  const cron = '00 09 */2 */3 0,5-7/2'
  legacyEditor({ cron, revision: undefined }, `
    openZone()
    choice('UTC')
    save()
    assert.deepEqual(writes, [])
    const review = find(edit(), 'Callout').props.children
    for (const label of ['电脑本地时间', 'UTC', '仅一次', '循环', '星期 7', '从 N 起算', '从 1 起算', '必须同时满足'])
      assert.ok(review.includes(label), label)
    confirm().onPress()
    await tick()
    const cron = tasks[0].cron
    assert.deepEqual(writes, [['PUT', taskPath, { schedule: { kind: 'cron', expression: cron, timeZone: 'UTC' }, cron, recurring: true }]])
  `)
})

test('关闭编辑页或旧服务轮询到另一条规则会撤销原先的确认', () => {
  legacyEditor({ revision: undefined }, `
    choice('明早 9 点')
    save()
    const previous = confirm().onPress
    latest = { ...tasks[0], cron: '0 8 * * *' }
    edit()
    previous()
    assert.equal(confirm(), undefined)
    assert.equal(button('保存').disabled, true)
    latest = { ...tasks[0] }
    edit()
    save()
    const closed = confirm().onPress
    edit().props.onClose()
    closed()
    await tick()
    assert.deepEqual(writes, [])
  `)
})

test('确认转换时重新校验单次时刻，过期后不提交', () => {
  legacyEditor({ recurring: true }, `
    choice('30 分钟后')
    save()
    assert.deepEqual(writes, [])
    setSystemTime(new Date('2036-02-20T04:31:00Z'))
    confirm().onPress()
    assert.equal(confirm(), undefined)
    assert.match(find(edit(), 'InlineError').props.text, /未来/)
    assert.deepEqual(writes, [])
  `)
})

test.each(['缺时区', '无效时区', '无效日期'])('结构化单次计划%s时先纠正再保存，原始有效时刻保留精度', issue => {
  phoneScreen("route.host = 'desk'\n" + setup + `
    const { setSystemTime } = require('bun:test')
    const { EditTimeSheet } = require('./src/ui/schedules/EditTimeSheet')
    const { ScheduleLine, TimeField } = require('./src/ui/schedules/parts')
    const issue = ${JSON.stringify(issue)}
    const runAt = '2036-02-29T09:30:27.123+05:30'
    const schedule = { kind: 'once', runAt }
    if (issue === '无效时区') schedule.timeZone = 'No/Such'
    if (issue === '无效日期') Object.assign(schedule, { timeZone: 'UTC', runAt: 'bad-date' })
    setSystemTime(new Date('2036-01-31T22:30:00Z'))
    route.id = taskId
    tasks.push({ id: taskId, prompt: '检查', cron: '', enabled: true, revision: 4, schedule, nextRunAt: Date.parse(runAt) })
    const detail = screen(Detail().type)
    const view = () => detail.render(Detail().props)
    const editor = screen(EditTimeSheet)
    const edit = () => editor.render(find(view(), EditTimeSheet).props)
    const fields = screen(ScheduleFields)
    const form = () => fields.render(find(edit(), ScheduleFields).props)
    const choose = label => find(form(), ScheduleChoice, label).props.onPress()
    const save = () => find(edit(), 'Button', '保存').props.onPress()
    try {
      view()
      await tick()
      assert.doesNotMatch(JSON.stringify(find(view(), ScheduleLine).props.extras), /下次/)
      find(view(), 'Button', '改执行时间').props.onPress()
      const feedback = () => find(form(), 'InlineError').props.text
      const message = feedback()
      assert.match(message, /时区|日期/)
      save()
      await tick()
      assert.deepEqual(writes, [])
      assert.equal(find(edit(), 'InlineError').props.text, message)
      assert.equal(feedback(), '')
      choose('选择日期')
      if (issue === '无效日期') {
        find(form(), 'TextButton', '下个月').props.onPress()
        assert.ok(find(form(), ScheduleChoice, '29'))
        assert.equal(find(form(), ScheduleChoice, '30'), undefined)
        choose('29')
        save()
        assert.deepEqual(writes, [])
        find(form(), TimeField).props.onChangeText('04:00')
      } else {
        assert.equal(find(form(), 'TextButton', '下个月'), undefined)
        if (issue === '无效时区') {
          choose('UTC')
          assert.equal(find(form(), TimeField).props.value, '04:00')
          assert.ok(find(form(), ScheduleChoice, '2036-02-29'))
        } else {
          for (const text of ['Etc/GMT', 'Etc/GMT+', 'Etc/GMT+5']) find(form(), 'Input').props.onChangeText(text)
          assert.equal(find(form(), TimeField).props.value, '23:00')
          assert.ok(find(form(), ScheduleChoice, '2036-02-28'))
        }
      }
      assert.equal(feedback(), '')
      assert.equal(find(edit(), 'InlineError').props.text, '')
      save()
      await tick()
      const expected = {
        kind: 'once', runAt: issue === '无效日期' ? '2036-02-29T04:00:00.000Z' : runAt,
        timeZone: issue === '缺时区' ? 'Etc/GMT+5' : 'UTC',
      }
      assert.deepEqual(writes, [['PUT', taskPath, { schedule: expected, recurring: false, expectedRevision: 4 }]])
    } finally {
      fields.dispose()
      editor.dispose()
      detail.dispose()
      page.dispose()
      setSystemTime()
    }
  `)
})

test('编辑时保留后端错误，只有相同的实时报错会收起', () => {
  phoneScreen("route.host = 'desk'\n" + setup + `
    const { EditTimeSheet } = require('./src/ui/schedules/EditTimeSheet')
    const task = { id: taskId, cron: '0 9 * * *', schedule: { kind: 'cron', timeZone: '', expression: '0 9 * * *' } }
    const editor = screen(EditTimeSheet)
    const fields = screen(ScheduleFields)
    const errors = error => {
      const sheet = editor.render({ visible: true, task, busy: false, error })
      const form = fields.render(find(sheet, ScheduleFields).props)
      return [find(form, 'InlineError').props.text, find(sheet, 'InlineError').props.text].filter(Boolean)
    }
    try {
      const [message] = errors('')
      assert.match(message, /时区/)
      assert.deepEqual(errors('任务版本冲突'), [message, '任务版本冲突'])
      assert.deepEqual(errors(message), [message])
    } finally {
      fields.dispose()
      editor.dispose()
      page.dispose()
    }
  `)
})

test.each(['@phone', 'desk'])('%s 完成单次换时区仍是原时刻时不改期，换到新时刻后按新版本恢复', host => {
  phoneScreen('route.host = ' + JSON.stringify(host) + '\n' + setup + `
    const { EditTimeSheet } = require('./src/ui/schedules/EditTimeSheet')
    const { ScheduleLine, TimeField } = require('./src/ui/schedules/parts')
    route.id = taskId
    tasks.push({
      id: taskId, prompt: '检查', cron: '', revision: 2, enabled: false,
      scheduleState: 'completed', lastFiredAt: new Date().toISOString(),
      schedule: { kind: 'once', runAt: '2099-01-01T09:00:00+08:00', timeZone: 'Asia/Shanghai' },
    })
    const detail = screen(Detail().type)
    const view = () => detail.render(Detail().props)
    const editor = screen(EditTimeSheet)
    const edit = () => editor.render(find(view(), EditTimeSheet).props)
    const fields = screen(ScheduleFields)
    const form = () => fields.render(find(edit(), ScheduleFields).props)
    try {
      view()
      await tick()
      find(view(), 'Button', '改执行时间').props.onPress()
      find(form(), 'TextButton', '时区 · Asia/Shanghai').props.onPress()
      find(form(), ScheduleChoice, 'UTC').props.onPress()
      find(form(), TimeField).props.onChangeText('01:00')
      find(edit(), 'Button', '保存').props.onPress()
      await tick()
      assert.deepEqual(writes, [])
      assert.match(find(edit(), 'InlineError').props.text, /已完成/)
      find(form(), TimeField).props.onChangeText('02:00')
      find(edit(), 'Button', '保存').props.onPress()
      const schedule = { kind: 'once', runAt: '2099-01-01T02:00:00.000Z', timeZone: 'UTC' }
      tasks[0] = { ...tasks[0], schedule, revision: 3, scheduleState: 'paused' }
      await tick()
      assert.deepEqual(writes.shift(), ['PUT', taskPath, { schedule, recurring: false, expectedRevision: 2 }])
      assert.equal(find(view(), EditTimeSheet).props.visible, false)
      const resume = find(view(), 'Switch').props
      assert.equal(resume.value, false)
      resume.onValueChange(true)
      tasks[0] = { ...tasks[0], revision: 4, scheduleState: 'active', enabled: true, nextRunAt: Date.parse(schedule.runAt) }
      await tick()
      assert.deepEqual(writes, [['PUT', taskPath, { enabled: true, expectedRevision: 3 }]])
      assert.match(find(view(), ScheduleLine).props.extras[1], /下次.*02:00/)
    } finally {
      fields.dispose()
      editor.dispose()
      detail.dispose()
    }
  `)
})

function manualRun(host: string, scenario: string) {
  phoneScreen('route.host = ' + JSON.stringify(host) + '\n' + setup + `
    const { ConfirmSheet } = require('./src/ui/activity/ConfirmSheet')
    const { RunRow } = require('./src/ui/schedules/RunRow')
    route.id = taskId
    tasks.push({
      id: taskId, prompt: '检查', enabled: true, revision: 1, execution: { kind: 'new-session' },
      schedule: { kind: 'once', runAt: '2035-10-23T10:00:00Z', timeZone: 'UTC' },
    })
    const detail = screen(Detail().type)
    const view = () => detail.render(Detail().props)
    const run = () => find(view(), 'Button', '现在跑一次').props
    const sheet = () => find(view(), ConfirmSheet).props
    const submit = () => find(ConfirmSheet(sheet()), 'Button', '立即运行').props
    const remove = () => find(view(), 'DangerRowButton', '删除这个定时任务').props
    const confirmDelete = () => find(ConfirmSheet(sheet()), 'Button', '确认删除').props
    const review = () => find(view(), 'SectionHeader', '最近运行').props.action
    let poll
    const refresh = async () => { poll(); await tick() }
    const original = globalThis.setInterval
    globalThis.setInterval = (callback, ms, ...args) => {
      if (ms === 5000) poll = callback
      return original(callback, ms, ...args)
    }
    try {
      view()
      await tick()
      run().onPress()
      assert.equal(sheet().visible, true)
      assert.match(sheet().detail, local ? /原定时间不会再次执行/ : /电脑/)
      ${scenario}
    } finally {
      globalThis.setInterval = original
      detail.dispose()
      page.dispose()
    }
  `)
}

test.each(['desk', '@phone'])('%s 一次性 Cron 到达同修订标记后须重审提前运行的后果', host => {
  manualRun(host, `
    const { cronRunsOnce, ...unmarked } = ${JSON.stringify(markedCron)}
    tasks[0] = { ...tasks[0], ...unmarked, revision: 2, recurring: false }
    await refresh()
    view()
    run().onPress()
    assert.doesNotMatch(sheet().detail, /原定时间/)
    const stale = submit().onPress
    tasks[0] = { ...tasks[0], cronRunsOnce }
    await refresh()
    view()
    stale()
    assert.deepEqual(writes, [])
    assert.equal(sheet().visible, false)
    run().onPress()
    assert.match(sheet().detail, local ? /此手机.*原定时间不会再次执行/ : /电脑.*启动后.*原定时间不会再次执行/)
    submit().onPress()
    await tick()
    assert.deepEqual(writes, [['POST', taskPath + '/run', { expectedRevision: 2 }]])
    tasks[0] = { ...tasks[0], enabled: false, scheduleState: 'paused', revision: 3 }
    await refresh()
    view()
    run().onPress()
    assert.equal(sheet().visible, true)
    assert.doesNotMatch(sheet().detail, /原定时间/)
    sheet().onClose()
  `)
})

test('配对电脑的单次任务在启动后用掉原计划，执行失败时按最新快照显示', () => {
  manualRun('desk', `
    assert.match(sheet().detail, /电脑.*可修改文件和执行命令.*启动后.*无论成败.*原定时间不会再次执行/)
    assert.deepEqual(writes, [])
    replyToRun = () => {
      runs.push({ id: runId, taskId, status: 'running', startedAt: new Date().toISOString() })
      return Response.json({ ok: true })
    }
    submit().onPress()
    await tick()
    assert.equal(sheet().visible, false)
    assert.equal(run().disabled, true)
    runs[0].status = 'failed'
    tasks[0] = { ...tasks[0], enabled: false, revision: 2, scheduleState: 'completed' }
    await refresh()
    assert.equal(find(view(), RunRow).props.run.status, 'failed')
    assert.equal(find(view(), 'Switch'), undefined)
    run().onPress()
    assert.equal(sheet().visible, true)
    assert.doesNotMatch(sheet().detail, /原定时间/)
    sheet().onClose()
    assert.deepEqual(writes, [['POST', taskPath + '/run', { expectedRevision: 1 }]])
  `)
})

test.each(['@phone', 'desk'])('%s 轮询发现同一任务已修改，运行和删除都要重新确认', host => {
  manualRun(host, `
    const oldRun = submit().onPress
    await refresh()
    assert.equal(sheet().visible, true)
    tasks[0] = { ...tasks[0], revision: 2, prompt: '检查最新记录' }
    await refresh()
    view()
    assert.equal(sheet().visible, false)
    oldRun()

    remove().onPress()
    const oldDelete = confirmDelete().onPress
    const oldClose = sheet().onClose
    await refresh()
    assert.equal(sheet().visible, true)
    tasks[0] = { ...tasks[0], revision: 3, prompt: '生成报告' }
    await refresh()
    view()
    assert.equal(sheet().visible, false)
    remove().onPress()
    oldDelete()
    oldClose()
    assert.equal(sheet().visible, true)
    assert.deepEqual(writes, [])
    const current = confirmDelete().onPress
    current()
    current()
    await tick()
    assert.deepEqual(writes, [['DELETE', taskPath, { expectedRevision: 3 }]])
    assert.deepEqual(navigation, ['back'])
  `)
})

test.each(['@phone', 'desk'])('%s 运行和删除版本冲突立即刷新，旧操作在刷新失败或重试后都失效', host => {
  manualRun(host, `
    const conflict = () => Response.json({ error: 'CONFLICT', message: 'Task changed' }, { status: 409 })
    for (const deleting of [false, true]) {
      const open = deleting ? remove : run
      const submitAction = deleting ? confirmDelete : submit
      if (deleting) open().onPress()
      const old = submitAction().onPress
      const oldOpen = open().onPress
      const previous = tasks[0].revision
      const changed = { ...tasks[0], revision: previous + 1, prompt: '跨端修改 ' + previous }
      const nextRead = Promise.withResolvers()
      responses[base] = () => nextRead.promise
      if (deleting) replyToDelete = conflict
      else replyToRun = conflict
      const count = reads.filter(path => path === base).length
      old()
      old()
      await tick()
      assert.equal(reads.filter(path => path === base).length, count + 1)
      assert.ok(!find(view(), ConfirmSheet)?.props.visible)
      assert.equal(find(view(), 'Callout'), undefined)
      assert.deepEqual(navigation, [])
      old()
      nextRead.reject(new Error('断线'))
      await tick()
      assert.ok(find(view(), 'InlineError').props.text)
      assert.equal(find(view(), 'Button', '现在跑一次'), undefined)
      assert.equal(find(view(), 'DangerRowButton'), undefined)
      old()
      assert.equal(writes.length, 1)

      tasks[0] = changed
      responses[base] = { tasks }
      await refresh()
      assert.match(JSON.stringify(view()), /跨端修改/)
      assert.match(find(view(), 'InlineError').props.text, /任务.*重新确认/)
      assert.equal(find(view(), 'Callout'), undefined)
      assert.equal(sheet().visible, false)
      assert.equal(open().disabled, false)
      open().onPress()
      oldOpen()
      old()
      assert.equal(sheet().visible, true)
      assert.equal(writes.length, 1)
      replyToRun = replyToDelete = undefined
      submitAction().onPress()
      await tick()
      const path = deleting ? taskPath : taskPath + '/run'
      const method = deleting ? 'DELETE' : 'POST'
      assert.deepEqual(writes.splice(0), [
        [method, path, { expectedRevision: previous }],
        [method, path, { expectedRevision: previous + 1 }],
      ])
      assert.deepEqual(navigation, deleting ? ['back'] : [])
    }
  `)
})

test('旧服务未返回任务版本时，已观察到的修改也撤销确认，运行和删除沿用原请求体', () => {
  manualRun('desk', `
    delete tasks[0].revision
    await refresh()
    view()
    assert.equal(sheet().visible, false)
    for (const edit of [{ enabled: false }, { prompt: '在电脑上修改了任务' }]) {
      run().onPress()
      const stale = submit().onPress
      await refresh()
      view()
      assert.equal(sheet().visible, true)
      tasks[0] = { ...tasks[0], ...edit }
      await refresh()
      view()
      assert.equal(sheet().visible, false)
      stale()
    }
    run().onPress()
    submit().onPress()
    await tick()
    remove().onPress()
    confirmDelete().onPress()
    await tick()
    assert.deepEqual(writes, [['POST', taskPath + '/run', {}], ['DELETE', taskPath, undefined]])
    assert.deepEqual(navigation, ['back'])
  `)
})

test.each(['@phone', 'desk'])('%s 立即运行丢失回执，轮询到完成后旧确认也不能再执行', host => {
  manualRun(host, `
    replyToRun = () => {
      runs.push({ id: runId, taskId, status: 'running', startedAt: new Date().toISOString() })
      throw new Error('启动后掉线')
    }
    const first = submit().onPress
    first()
    first()
    await tick()
    await refresh()
    assert.equal(run().disabled, true)
    const visibleWhileRunning = sheet().visible
    assert.equal(find(view(), RunRow).props.run.status, 'running')
    runs[0].status = 'completed'
    tasks[0] = { ...tasks[0], enabled: false, revision: 2, scheduleState: 'completed' }
    await refresh()
    first()
    await tick()
    assert.deepEqual(writes, [['POST', taskPath + '/run', { expectedRevision: 1 }]])
    assert.equal(visibleWhileRunning, false)
    assert.equal(sheet().visible, false)
    assert.equal(find(view(), RunRow).props.run.status, 'completed')
    assert.match(find(view(), 'Callout').props.children, /未确认.*核对.*最近运行/)
    assert.equal(run().disabled, true)
    assert.match(review().label, /已核对/)
    review().onPress()
    assert.equal(run().disabled, false)
    run().onPress()
    assert.doesNotMatch(sheet().detail, /原定时间/)
    first()
    assert.equal(writes.length, 1)
    replyToRun = undefined
    const next = submit().onPress
    next()
    await tick()
    next()
    await tick()
    assert.equal(writes.length, 2)
    assert.equal(sheet().visible, false)
  `)
})

test.each(['@phone', 'desk'])('%s 立即运行明确拒绝后保留提示，允许用户重新确认', host => {
  manualRun(host, `
    for (const [status, error, message] of [
      [409, 'SCHEDULED_SESSION_BUSY', '目标会话忙'],
      [503, 'SCHEDULED_TASK_UNAVAILABLE', '调度器不可用'],
      [503, 'MIGRATION_IN_PROGRESS', '正在迁移数据'],
      [400, 'BAD_REQUEST', '请检查任务配置'],
      [404, 'NOT_FOUND', '找不到任务'],
    ]) {
      replyToRun = () => Response.json({ error, message }, { status })
      const previous = submit().onPress
      previous()
      previous()
      await tick()
      await refresh()
      assert.equal(sheet().visible, true)
      assert.equal(sheet().error, message)
      assert.match(sheet().detail, /原定时间不会再次执行/)
      assert.equal(sheet().busy, false)
      assert.ok(!submit().disabled)
      previous()
      await tick()
      assert.deepEqual(writes.splice(0), [['POST', taskPath + '/run', { expectedRevision: 1 }]])
    }
    replyToRun = undefined
    submit().onPress()
    await tick()
    assert.deepEqual(writes, [['POST', taskPath + '/run', { expectedRevision: 1 }]])
    assert.equal(sheet().visible, false)
    assert.equal(find(view(), 'Callout'), undefined)
  `)
})

test('无效成功响应及状态码不符的拒绝都要先核对，读取失败不解锁', () => {
  manualRun('@phone', `
    const path = taskPath + '/runs?limit=20&summaryOnly=true'
    for (const reply of [
      new Response(null), Response.json({ ok: false }), new Response('invalid JSON'),
      Response.json({ error: 'SCHEDULED_SESSION_BUSY' }, { status: 503 }),
      Response.json({ error: 'CONFLICT' }, { status: 503 }),
    ]) {
      replyToRun = () => reply
      responses[path] = () => { throw new Error('读取运行记录时断线') }
      submit().onPress()
      await tick()
      await refresh()
      assert.equal(sheet().visible, false)
      assert.equal(run().disabled, true)
      assert.ok(!review())
      responses[path] = { runs }
      await refresh()
      assert.equal(run().disabled, true)
      review().onPress()
      assert.equal(run().disabled, false)
      run().onPress()
    }
    assert.equal(writes.length, 5)
  `)
})

test('提交前发出的轮询不能提前开放核对入口', () => {
  manualRun('desk', `
    const pending = Promise.withResolvers()
    const fresh = Promise.withResolvers()
    replyToRun = () => pending.promise
    const first = submit().onPress
    poll()
    first()
    await tick()
    responses[taskPath + '/runs?limit=20&summaryOnly=true'] = () => fresh.promise
    pending.reject(new Error('回执丢失'))
    await tick()
    const early = review()
    fresh.resolve(Response.json({ runs }))
    await tick()
    assert.ok(!early)
    assert.ok(review())
    assert.equal(run().disabled, true)
    assert.equal(writes.length, 1)
  `)
})

test('任务运行中拒绝后保留提示，轮询发现已启动时旧确认失效', () => {
  manualRun('desk', `
    replyToRun = () => Response.json({ error: 'SCHEDULED_TASK_RUNNING', message: '任务运行中' }, { status: 409 })
    runs.push({ id: runId, taskId, status: 'running', startedAt: new Date().toISOString() })
    submit().onPress()
    await tick()
    assert.equal(sheet().visible, true)
    assert.equal(sheet().error, '任务运行中')
    assert.deepEqual(writes.splice(0), [['POST', taskPath + '/run', { expectedRevision: 1 }]])
    const first = submit().onPress
    await refresh()
    assert.equal(run().disabled, true)
    first()
    runs[0].status = 'completed'
    await refresh()
    assert.equal(sheet().visible, false)
    first()
    assert.deepEqual(writes, [])
    replyToRun = undefined
    run().onPress()
    submit().onPress()
    await tick()
    assert.deepEqual(writes, [['POST', taskPath + '/run', { expectedRevision: 1 }]])
  `)
})

test('切换任务后旧确认和迟到的响应都不能影响新任务', () => {
  manualRun('desk', `
    const pending = Promise.withResolvers()
    replyToRun = () => pending.promise
    const closeFirst = sheet().onClose
    const first = submit().onPress
    first()
    first()
    assert.equal(sheet().busy, true)
    const other = '5f1bb4af'
    tasks.push({ ...tasks[0], id: other, name: '另一任务' })
    responses[base + '/' + other + '/runs?limit=20&summaryOnly=true'] = { runs: [] }
    route.id = other
    view()
    await tick()
    assert.equal(sheet().visible, false)
    assert.equal(run().disabled, false)
    run().onPress()
    first()
    closeFirst()
    pending.reject(new Error('上一任务断线'))
    await tick()
    assert.equal(sheet().subject, '另一任务')
    assert.equal(sheet().visible, true)
    assert.equal(sheet().error, '')
    assert.equal(find(view(), 'Callout'), undefined)
    replyToRun = undefined
    submit().onPress()
    await tick()
    assert.deepEqual(writes, [
      ['POST', taskPath + '/run', { expectedRevision: 1 }],
      ['POST', base + '/' + other + '/run', { expectedRevision: 1 }],
    ])
  `)
})

test('schedule deferral: paired list refresh and detail show the original occurrence across clock ticks', () => {
  phoneScreen("route.host = 'desk'\n" + setup + `
    const { ScheduleRow } = require('./src/ui/schedules/ScheduleRow')
    const originalNow = Date.now
    const row = () => find(ScheduleRow(find(list(), ScheduleRow).props), 'Pressable')
    const refresh = async () => {
      find(list(), 'ScrollView').props.refreshControl.props.onRefresh()
      await tick()
    }
    let detail
    try {
      const due = Date.parse('2026-10-23T00:35:00Z')
      let now = due - 1
      Date.now = () => now
      tasks.push({
        id: taskId, prompt: '检查', enabled: true, revision: 2, cron: '*/5 * * * *',
        execution: { kind: 'session', targetSessionId: sessionId },
        schedule: { kind: 'cron', expression: '*/5 * * * *', timeZone: 'Asia/Shanghai' },
        nextRunAt: due,
      })
      list()
      await tick()
      assert.doesNotMatch(row().props.accessibilityLabel, /等待调度|顺延/)
      now = due
      await refresh()
      assert.match(row().props.accessibilityLabel, /等待调度/)
      now = Date.parse('2026-10-23T01:00:00Z')
      tasks[0].deferredReason = 'session_busy'
      await refresh()
      const busy = /会话.*忙.*顺延.*原定.*08:35/
      const button = row()
      assert.match(button.props.accessibilityLabel, busy)
      assert.match(JSON.stringify(button.props.children), busy)
      button.props.onPress()
      Object.assign(route, navigation.pop().params)
      const entry = Detail()
      detail = screen(entry.type)
      const view = () => detail.render(entry.props)
      view()
      await tick()
      assert.match(JSON.stringify(view()), busy)
      tasks[0].lastFiredAt = new Date(now).toISOString()
      await refresh()
      assert.doesNotMatch(row().props.accessibilityLabel, /等待调度|顺延/)
      assert.deepEqual(writes, [])
    } finally {
      detail?.dispose()
      page.dispose()
      Date.now = originalNow
    }
  `)
})

test('详情轮询在两次时钟更新间跨过到期点，同版确认在重连后失效', () => {
  manualRun('desk', `
    const { ScheduleLine } = require('./src/ui/schedules/parts')
    const due = Date.parse(tasks[0].schedule.runAt)
    const path = taskPath + '/runs?limit=20&summaryOnly=true'
    const pending = Promise.withResolvers()
    const originalNow = Date.now
    let now = due - 1
    try {
      Date.now = () => now
      tasks[0].nextRunAt = due
      await refresh()
      assert.match(find(view(), ScheduleLine).props.extras[1], /下次.*10:00/)
      const stale = submit().onPress
      responses[path] = () => pending.promise
      poll()
      await tick()
      now = due
      pending.resolve(Response.json({ runs }))
      await tick()
      assert.match(JSON.stringify(view()), /等待调度/)
      assert.equal(sheet().visible, true)
      responses[path] = { runs }
      client = connect()
      view()
      await tick()
      assert.match(JSON.stringify(view()), /等待调度/)
      assert.equal(sheet().visible, false)
      stale()
      assert.deepEqual(writes, [])
    } finally {
      Date.now = originalNow
    }
  `)
})

test('本机服务重启时隔离旧列表和详情，断开后提供重连入口', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    route.id = taskId
    const first = Detail()
    app.phoneInstance = 'second'
    assert.notEqual(Schedules().key, entry.key)
    assert.notEqual(Detail().key, first.key)
    app.phoneError = '服务已停止'
    let retried = 0
    app.startPhone = () => { retried++ }
    for (const node of [Schedules(), Detail()]) {
      const state = find(node.type(node.props), 'EmptyState')
      assert.equal(state.props.detail, app.phoneError)
      state.props.action.props.onPress()
    }
    assert.equal(retried, 2)
    assert.deepEqual(writes, [])
    page.dispose()
  `)
})
