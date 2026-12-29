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
  let replyToCreate, replyToRun, replyToDelete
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
    assert.equal(find(project(), 'FieldRow'), undefined)
    assert.equal(find(project(), 'ListRow', '其他目录'), undefined)
    assert.equal(find(project(), 'ListRow', '隐藏项目'), undefined)
    assert.equal(find(project(), 'ListRow', '笔记').props.subtitle, undefined)
    find(project(), 'ListRow', ${JSON.stringify(project)}).props.onPress()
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
    tasks.push({ ...old, id: 'other', recurring: true }, { ...old, id: taskId })
    const summary = tree => JSON.stringify(ScheduleLine(find(tree, ScheduleLine).props).props.children)
    list()
    await tick()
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
