import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

const setup = `
  const { ApiClient } = require('./src/core/client')
  const host = { id: '@phone', name: '此手机', url: 'http://127.0.0.1:41911', auth: 'lan' }
  const first = {
    id: 'f73da137-f051-44fb-a996-22da99be3679', name: '工作', hasApiKey: true,
    presetId: 'custom', apiFormat: 'openai_chat', baseUrl: 'https://work.invalid/v1',
    models: { main: 'same', haiku: 'fast', sonnet: 'same', opus: 'same', fable: 'deep' },
  }
  const second = { ...first, id: '34a0fa4f-3f52-4fde-a281-e8ae800ff0cb', name: '个人', baseUrl: 'https://own.invalid' }
  let providers = [first, second], activeId = first.id, current = 'same'
  const requests = [], writes = []
  let write = () => Response.json({ ok: true })
  const fetch = async (url, init) => {
    const path = new URL(url).pathname
    requests.push(init.method + ' ' + path)
    if (init.method !== 'GET') {
      const body = init.body && JSON.parse(init.body)
      writes.push([init.method, path, body])
      return write(body)
    }
    if (path === '/api/providers') return Response.json({ providers, activeId })
    if (path === '/api/providers/presets') return Response.json({ presets: [] })
    if (path.startsWith('/api/providers/auth-status')) return Response.json({ hasAuth: false })
    if (path === '/api/effort') return Response.json({ level: 'high' })
    if (path === '/api/models/current') return Response.json({ model: { id: current } })
    if (path === '/api/models') return Response.json({
      provider: providers.find(p => p.id === activeId) ?? null,
      models: [{ id: 'same', name: 'same' }, { id: 'fast', name: 'fast' }],
    })
    throw new Error(path)
  }
  const connection = { host, client: new ApiClient(host, 'fixture', { fetch, localInstanceId: 'fixture' }), error: '' }
  route.host = host.id
  mock.module('./src/state/AppContext', () => ({
    useConnection: id => { assert.equal(id, route.host); return connection },
    useApp: () => ({ ready: true, phoneInstance: 'fixture' }),
  }))
  mock.module('react-native', () => ({
    View: 'View', ScrollView: 'ScrollView',
    FlatList: 'FlatList', useWindowDimensions: () => ({ height: 800 }),
  }))
  mock.module('./src/ui/kit', () => ({
    useColors: () => ({}), BottomBar: 'BottomBar', Button: 'Button', Callout: 'Callout', FieldRow: 'FieldRow',
    Footnote: 'Footnote', Group: 'Group', Loading: 'Loading', NavBar: 'NavBar', ScreenView: 'ScreenView',
    SectionHeader: 'SectionHeader', Segmented: 'Segmented', Separator: 'Separator', Sheet: 'Sheet',
    TextButton: 'TextButton', InlineError: 'InlineError', SearchField: 'SearchField',
  }))
  stub('./src/ui/KeyboardViewport', 'KeyboardViewport')
  stub('./src/ui/newtask/ChoiceRow', 'ChoiceRow')
  stub('./src/ui/computer/EffortTrack', 'EffortTrack')
  stub('./src/ui/computer/parts', 'ModelOption', 'SettingRow', 'ErrorCallout')
  const Models = require('./src/app/models').default
  const { ConfirmSheet } = require('./src/ui/activity/ConfirmSheet')
  const child = tree => tree.props.children.find(item => typeof item?.type === 'function')
  const page = screen(() => {
    const picker = child(Models())
    return picker.type(picker.props)
  })
  const render = () => page.render()
  async function settle() {
    render()
    await tick()
    render()
    await tick()
    return render()
  }
  function form() {
    const fields = child(find(render(), 'ScrollView'))
    const view = screen(fields.type)
    return (type, label) => find(view.render(fields.props), type, label)?.props
  }
  const button = title => find(render(), 'Button', title)?.props
  function confirmDelete() {
    button('删除服务商').onPress()
    const dialog = find(render(), ConfirmSheet)
    const sheet = screen(ConfirmSheet).render(dialog.props)
    assert.equal(sheet.props.visible, true)
    const confirm = find(sheet, 'Button', '删除').props
    assert.equal(confirm.variant, 'destructive')
    return { sheet, confirm: confirm.onPress, cancel: find(sheet, 'Button', '取消').props.onPress }
  }
  async function choose(name) {
    find(render(), 'SettingRow').props.onPress()
    const sheet = find(render(), 'Sheet')
    assert.equal(sheet.props.visible, true)
    find(sheet, 'ChoiceRow', name).props.onPress()
    await settle()
  }
`

test('本机首次配置直接填写服务商名，按明确选择保存并启用', () => {
  phoneScreen(setup + `
    providers = []
    activeId = null
    await settle()
    assert.ok(!requests.includes('GET /api/models/current'))
    assert.ok(!requests.includes('GET /api/models'))
    const field = form()
    assert.equal(button('删除服务商'), undefined)
    field('FieldRow', '服务商名').onChangeText('  个人  ')
    field('FieldRow', '服务地址').onChangeText(second.baseUrl)
    field('FieldRow', '模型 ID').onChangeText('same')
    field('FieldRow', 'API 密钥').onChangeText('fixture-key')
    write = () => {
      providers = [second]
      return Response.json({ provider: second })
    }
    field('Button', '保存并使用').onPress()
    await tick()
    assert.equal(writes[0][2].name, '个人')
    assert.equal(writes[0][2].models.main, 'same')
    assert.deepEqual(writes.map(([method, path]) => method + ' ' + path), [
      'POST /api/providers', 'POST /api/providers/' + second.id + '/activate', 'PUT /api/models/current',
    ])
    page.dispose()
  `)
})

test('同型号服务商按名称区分，单独改名只更新选中项，不切换默认模型', () => {
  phoneScreen(setup + `
    current = 'fast'
    await settle()
    assert.equal(find(render(), 'ChoiceRow', '工作').props.trailingText, '默认')
    await choose('个人')
    button('编辑服务商').onPress()
    const field = form()
    assert.equal(field('FieldRow', '服务商名').value, '个人')
    assert.equal(field('FieldRow', 'API 密钥').value, '')
    field('FieldRow', '服务商名').onChangeText('  私人  ')
    write = body => {
      providers = [first, { ...second, name: body.name }]
      return Response.json({ provider: providers[1] })
    }
    field('Button', '保存名称').onPress()
    await tick()
    await settle()
    assert.deepEqual(writes, [['PUT', '/api/providers/' + second.id, { name: '私人' }]])
    assert.ok(find(render(), 'ChoiceRow', '私人'))
    assert.ok(find(render(), 'SettingRow', '工作'))
    assert.equal(find(render(), 'ModelOption', 'fast').props.selected, true)
    page.dispose()
  `)
})

test('本机服务商编辑版本随单独改名提交，旧记录仍只发送名称', () => {
  phoneScreen(setup + `
    first.editRevision = 'revision-one'
    await settle()
    write = () => Response.json({ ok: true })
    for (const provider of [first, second]) {
      await choose(provider.name)
      button('编辑服务商').onPress()
      const field = form()
      field('FieldRow', '服务商名').onChangeText('新名称')
      field('Button', '保存名称').onPress()
      await settle()
    }
    assert.deepEqual(writes, [
      ['PUT', '/api/providers/' + first.id, { name: '新名称', expectedRevision: 'revision-one' }],
      ['PUT', '/api/providers/' + second.id, { name: '新名称' }],
    ])
    page.dispose()
  `)
})

test('本机服务商编辑版本冲突时保留密钥和模型草稿，只提交一次', () => {
  phoneScreen(setup + `
    first.editRevision = 'revision-one'
    await settle()
    button('编辑服务商').onPress()
    const field = form()
    field('FieldRow', 'API 密钥').onChangeText('fixture-new-key')
    field('FieldRow', '模型 ID').onChangeText('new-model')
    write = () => Response.json({ code: 'CONFLICT', message: 'Provider changed' }, { status: 409 })
    const before = requests.length
    field('Button', '保存并使用').onPress()
    await settle()
    assert.deepEqual(requests.slice(before), ['PUT /api/providers/' + first.id])
    assert.equal(writes[0][2].expectedRevision, 'revision-one')
    assert.equal(writes[0][2].activateOnSave, true)
    assert.equal(writes[0][2].apiKey, 'fixture-new-key')
    assert.ok(button('取消'))
    assert.match(find(render(), 'ErrorCallout').props.text, /冲突|已变更/)
    assert.equal(field('FieldRow', 'API 密钥').value, 'fixture-new-key')
    assert.equal(field('FieldRow', '模型 ID').value, 'new-model')
    page.dispose()
  `)
})

test.each(['服务商', '模型', '模型（1M 主槽）'])('本机改主模型回执迟到时保留另一端切换的%s', change => {
  phoneScreen(setup + `
    const marked = ${change === '模型（1M 主槽）'}
    if (marked) first.model1mSupport = { main: true }
    await settle()
    button('编辑服务商').onPress()
    const field = form()
    field('FieldRow', '模型 ID').onChangeText(marked ? 'new' : 'new:1m')
    const later = ${change === '服务商' ? 'second' : 'first'}
    write = body => {
      if (body.models) {
        const provider = { ...first, models: body.models }
        providers = [provider, second]
        // Another selection lands after the atomic edit but before its response.
        activeId = later.id
        current = 'fast'
        return Response.json({ provider, modelSelectionCommitted: true, committedModelId: marked ? 'new[1m]' : 'new:1m' })
      }
      if (body.modelId) current = body.modelId
      else activeId = first.id
      return Response.json({ ok: true })
    }
    const before = requests.length
    field('Button', '保存并使用').onPress()
    await tick()
    assert.deepEqual([activeId, current], [later.id, 'fast'])
    assert.deepEqual(requests.slice(before), ['PUT /api/providers/' + first.id])
    await settle()
    assert.ok(find(render(), 'SettingRow', later.name))
    assert.equal(find(render(), 'ModelOption', 'fast').props.selected, true)
    page.dispose()
  `)
})

test.each(['same[1m]', 'same'])('激活 1M 主槽的迟到回执只确认精确选择，保留手选同名槽位 %s', modelId => {
  phoneScreen(setup + `
    second.model1mSupport = { main: true, sonnet: false }
    await settle()
    await choose('个人')
    find(render(), 'ModelOption', ${JSON.stringify(modelId)}).props.onPress()
    write = body => {
      if (writes.length === 1) {
        activeId = second.id
        current = 'fast'
        return Response.json({ ok: true, modelSelectionCommitted: true, committedModelId: 'same[1m]' })
      }
      if (body.modelId) current = body.modelId
      return Response.json({ ok: true })
    }
    button('保存').onPress()
    await tick()
    const expected = [['POST', '/api/providers/' + second.id + '/activate', {}]]
    if (${modelId === 'same'}) expected.push(['PUT', '/api/models/current', { modelId: 'same', expectedProviderId: second.id }])
    assert.deepEqual(writes.filter(([, path]) => path !== '/api/effort'), expected)
    assert.equal(current, ${modelId === 'same' ? "'same'" : "'fast'"})
    page.dispose()
  `)
})

test.each([
  { modelSelectionCommitted: true },
  { committedModelId: 'new:1m' },
  { modelSelectionCommitted: true, committedModelId: 'new' },
])('本机改主模型回执未确认所选模型时仍启用并选择对应档位 %j', receipt => {
  phoneScreen(setup + `
    await settle()
    await choose('个人')
    button('编辑服务商').onPress()
    const field = form()
    field('FieldRow', '模型 ID').onChangeText('new:1m')
    write = body => {
      if (!body.models) return Response.json({ ok: true })
      const provider = { ...second, models: body.models }
      providers = [first, provider]
      return Response.json({ provider, ...${JSON.stringify(receipt)} })
    }
    field('Button', '保存并使用').onPress()
    await tick()
    assert.deepEqual(writes.slice(1), [
      ['POST', '/api/providers/' + second.id + '/activate', {}],
      ['PUT', '/api/models/current', { modelId: 'new:1m', expectedProviderId: second.id }],
    ])
    page.dispose()
  `)
})

test('同时改名和换模型时保留独立槽位，沿用原密钥，换地址时要求重新填写', () => {
  phoneScreen(setup + `
    await settle()
    button('编辑服务商').onPress()
    const field = form()
    field('FieldRow', '服务商名').onChangeText('  项目  ')
    field('FieldRow', '模型 ID').onChangeText('new')
    field('FieldRow', '服务地址').onChangeText(second.baseUrl)
    field('Button', '保存并使用').onPress()
    await tick()
    assert.match(find(render(), 'ErrorCallout').props.text, /密钥/)
    assert.deepEqual(writes, [])
    field('FieldRow', '服务地址').onChangeText(first.baseUrl)
    write = body => Response.json({ provider: { ...first, ...body } })
    field('Button', '保存并使用').onPress()
    await tick()
    const [method, path, input] = writes[0]
    assert.equal(method, 'PUT')
    assert.equal(path, '/api/providers/' + first.id)
    assert.equal(input.name, '项目')
    assert.equal(input.apiKey, '')
    assert.deepEqual(input.models, { main: 'new', haiku: 'fast', sonnet: 'new', opus: 'new', fable: 'deep' })
    assert.deepEqual(writes.slice(1), [['PUT', '/api/models/current', { modelId: 'new', expectedProviderId: first.id }]])
    page.dispose()
  `)
})

test('删除本机服务商需确认，取消不写入，重复确认只删一次，按服务端默认项刷新', () => {
  phoneScreen(setup + `
    await settle()
    await choose('个人')
    button('编辑服务商').onPress()
    const { sheet, cancel } = confirmDelete()
    assert.match(JSON.stringify(sheet), /个人/)
    cancel()
    assert.equal(find(render(), ConfirmSheet), undefined)
    assert.deepEqual(writes, [])
    const { confirm } = confirmDelete()
    write = () => { providers = [first]; return Response.json({ ok: true }) }
    confirm()
    confirm()
    await tick()
    await settle()
    assert.deepEqual(writes, [['DELETE', '/api/providers/' + second.id, undefined]])
    assert.ok(find(render(), 'SettingRow', '工作'))
    assert.equal(find(render(), 'ChoiceRow', '个人'), undefined)
    assert.match(JSON.stringify(render()), /已删除/)
    page.dispose()
  `)
})

test('默认服务商必须先切换，唯一默认项提示添加', () => {
  phoneScreen(setup + `
    await settle()
    button('编辑服务商').onPress()
    assert.equal(button('删除服务商').disabled, true)
    assert.match(JSON.stringify(render()), /默认服务商.*选择.*保存/)
    button('取消').onPress()
    await choose('个人')
    find(render(), 'ModelOption', 'same').props.onPress()
    write = () => { activeId = second.id; return Response.json({ ok: true }) }
    button('保存').onPress()
    await tick()
    assert.equal(writes[0][1], '/api/providers/' + second.id + '/activate')
    providers = [second]
    await settle()
    button('编辑服务商').onPress()
    assert.equal(button('删除服务商').disabled, true)
    assert.match(JSON.stringify(render()), /先添加/)
    assert.equal(find(render(), ConfirmSheet), undefined)
    page.dispose()
  `)
})

test('本机默认项已失效时不代选，允许确认删除最后一个未启用的服务商', () => {
  phoneScreen(setup + `
    providers = [second]
    activeId = null
    await settle()
    assert.doesNotMatch(JSON.stringify(render()), /电脑/)
    assert.equal(button('保存').disabled, true)
    await choose('个人')
    button('编辑服务商').onPress()
    const { sheet, confirm } = confirmDelete()
    assert.match(JSON.stringify(sheet), /最后/)
    write = () => { providers = []; return Response.json({ ok: true }) }
    confirm()
    await tick()
    await settle()
    assert.deepEqual(writes, [['DELETE', '/api/providers/' + second.id, undefined]])
    assert.ok(form()('SectionHeader', '添加服务商'))
    page.dispose()
  `)
})

test('本机缺少密钥时可编辑，保存前失效的服务商不会被激活', () => {
  phoneScreen(setup + `
    first.hasApiKey = false
    await settle()
    assert.doesNotMatch(JSON.stringify(render()), /电脑|尚未登录/)
    assert.match(JSON.stringify(render()), /编辑服务商.*密钥/)
    assert.equal(find(render(), 'ModelOption'), undefined)
    assert.equal(button('保存').disabled, true)
    await choose('个人')
    find(render(), 'ModelOption', 'same').props.onPress()
    second.hasApiKey = false
    button('保存').onPress()
    await tick()
    await settle()
    assert.deepEqual(writes, [])
    assert.match(find(render(), 'ErrorCallout').props.text, /密钥/)
    page.dispose()
  `)
})

test('确认期间服务商成为默认时处理 409，重读目录，不改用其他服务', () => {
  phoneScreen(setup + `
    await settle()
    await choose('个人')
    button('编辑服务商').onPress()
    const { confirm } = confirmDelete()
    write = () => {
      activeId = second.id
      return Response.json({ message: 'Cannot delete the active provider' }, { status: 409 })
    }
    confirm()
    await tick()
    await settle()
    assert.deepEqual(writes, [['DELETE', '/api/providers/' + second.id, undefined]])
    assert.ok(find(render(), 'SettingRow', '个人'))
    assert.match(find(render(), 'ErrorCallout').props.text, /默认服务商/)
    assert.doesNotMatch(JSON.stringify(render()), /已删除/)
    page.dispose()
  `)
})

test('删除响应丢失后重新读取实际列表，不重放删除或切换服务商', () => {
  phoneScreen(setup + `
    await settle()
    await choose('个人')
    button('编辑服务商').onPress()
    write = () => {
      providers = [first]
      throw new Error('response lost')
    }
    confirmDelete().confirm()
    await tick()
    await settle()
    assert.deepEqual(writes, [['DELETE', '/api/providers/' + second.id, undefined]])
    assert.equal(find(render(), 'ChoiceRow', '个人'), undefined)
    assert.ok(find(render(), 'SettingRow', '工作'))
    assert.match(find(render(), 'ErrorCallout').props.text, /核对服务商列表/)
    page.dispose()
  `)
})

test('本机连接失效指向本机，电脑端保留登录提示和原有选择流程', () => {
  phoneScreen(setup + `
    connection.client = null
    connection.error = '未找到这台电脑的连接凭据'
    assert.match(find(Models(), 'ErrorCallout').props.text, /本机|此手机/)
    assert.doesNotMatch(JSON.stringify(Models()), /电脑/)
    route.host = 'desk'
    connection.host = { ...host, id: 'desk', name: '电脑' }
    connection.client = new ApiClient(connection.host, 'fixture', { fetch })
    connection.error = ''
    activeId = null
    await settle()
    assert.match(JSON.stringify(render()), /请先在电脑上登录/)
    assert.equal(button('编辑服务商'), undefined)
    assert.equal(button('添加服务商'), undefined)
    assert.equal(button('删除服务商'), undefined)
    assert.deepEqual(writes, [])
    page.dispose()
  `)
})
