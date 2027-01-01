import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

const pairedModels = `
    stub('./src/ui/KeyboardViewport', 'KeyboardViewport')
    stub('./src/ui/newtask/ChoiceRow', 'ChoiceRow')
    stub('./src/ui/computer/EffortTrack', 'EffortTrack')
    stub('./src/ui/computer/parts', 'ModelOption', 'SettingRow', 'ErrorCallout')
    mock.module('react-native', () => ({
      View: 'View', ScrollView: 'ScrollView', FlatList: 'FlatList', useWindowDimensions: () => ({ height: 800 }),
    }))
    mock.module('./src/ui/kit', () => ({
      useColors: () => ({}), SectionHeader: 'SectionHeader', BottomBar: 'BottomBar', NavBar: 'NavBar',
      FieldRow: 'FieldRow', Group: 'Group', Sheet: 'Sheet', Button: 'Button', TextButton: 'TextButton',
      InlineError: 'InlineError', Callout: 'Callout', Footnote: 'Footnote', Segmented: 'Segmented',
      ScreenView: 'ScreenView', Loading: 'Loading', Separator: 'Separator', SearchField: 'SearchField',
    }))
    const host = { id: 'paired', name: 'Desk' }
    const account = { id: 'account', name: 'Account', hasModelCatalog: true, models: { main: 'old' } }
    const other = { ...account, id: 'other', name: 'Other' }
    let signedIn = false
    const writes = []
    let catalogReads = 0
    const client = { host, post: path => writes.push(path), put: path => writes.push(path), async get(path) {
      if (path === '/api/providers') return { providers: [account, other], activeId: account.id }
      if (path === '/api/providers/presets') return { presets: [] }
      if (path === '/api/models/current') return { model: { id: 'extra' } }
      if (path === '/api/effort') return { level: 'low' }
      if (path === '/api/models') return {
        provider: { id: account.id, name: account.name }, hasAuth: signedIn,
        models: signedIn ? [{ id: 'extra', name: 'Extra', supportedReasoningEfforts: ['low', 'high'] }] : [],
      }
      if (path === '/api/models/catalog?provider=other') return {
        hasAuth: signedIn, models: signedIn ? [{ id: 'other-model', name: 'Other Model' }] : [],
      }
      if (path === '/api/providers/auth-status?providerId=openai-official') return { hasAuth: true }
      if (path === '/api/models/catalog?provider=openai-official') {
        catalogReads++
        if (catalogReads === 1) throw new Error('catalog offline')
        return { models: [{ id: 'recovered', name: 'Recovered' }] }
      }
      if (path.startsWith('/api/providers/auth-status?')) return { hasAuth: false }
      throw new Error(path)
    } }
    const connection = { host, client }
    mock.module('./src/state/AppContext', () => ({
      useConnection: () => connection, useApp: () => ({ ready: true }),
    }))
    const Models = require('./src/app/models').default
    const page = screen(Models().props.children[1].type)
    async function render() {
      const picker = Models().props.children[1]
      page.render(picker.props)
      await tick()
      page.render(picker.props)
      await tick()
      return page.render(picker.props)
    }
`

test('the paired model page retries the selected official catalog without switching to the default or writing settings', () => {
  phoneScreen(`${pairedModels}
    signedIn = true
    let tree = await render()
    find(tree, 'SettingRow', 'Account').props.onPress()
    tree = await render()
    find(tree, 'ChoiceRow', 'ChatGPT 官方').props.onPress()
    tree = await render()
    const banner = find(tree, 'ScrollView').props.children[0]
    const error = banner.props.children.find(child => child?.props?.onRetry)
    assert.equal(error.props.text, 'catalog offline')
    assert.equal(find(tree, 'Button', '保存').props.disabled, true)
    error.props.onRetry()
    tree = await render()
    assert.ok(find(tree, 'SettingRow', 'ChatGPT 官方'))
    assert.equal(catalogReads, 2)
    assert.equal(find(tree, 'ModelOption', 'Extra'), undefined)
    assert.equal(find(tree, 'Button', '保存').props.disabled, true)
    find(tree, 'ModelOption', 'Recovered').props.onPress()
    assert.equal(find(await render(), 'Button', '保存').props.disabled, false)
    assert.deepEqual(writes, [])
    page.dispose()
  `)
})

test('the paired model page can recheck a signed-out provider and removes its choices after logout', () => {
  phoneScreen(`${pairedModels}
    let tree = await render()
    assert.equal(find(tree, 'Button', '保存').props.disabled, true)
    assert.match(find(tree, 'Callout').props.children, /登录/)
    signedIn = true
    find(tree, 'SectionHeader', '服务商').props.action.onPress()
    tree = await render()
    assert.equal(find(tree, 'ModelOption', 'Extra').props.selected, true)
    assert.equal(find(tree, 'Button', '保存').props.disabled, true)
    assert.deepEqual(writes, [])
    find(tree, 'EffortTrack').props.onChange('high')
    tree = await render()
    assert.equal(find(tree, 'Button', '保存').props.disabled, false)
    signedIn = false
    find(tree, 'SectionHeader', '服务商').props.action.onPress()
    tree = await render()
    assert.equal(find(tree, 'ModelOption'), undefined)
    assert.equal(find(tree, 'Button', '保存').props.disabled, true)
    find(tree, 'SettingRow', 'Account').props.onPress()
    tree = await render()
    find(tree, 'ChoiceRow', 'Other').props.onPress()
    tree = await render()
    assert.equal(find(tree, 'Button', '保存').props.disabled, true)
    signedIn = true
    find(tree, 'SectionHeader', '服务商').props.action.onPress()
    tree = await render()
    assert.ok(find(tree, 'SettingRow', 'Other'))
    assert.equal(find(tree, 'Button', '保存').props.disabled, true)
    find(tree, 'ModelOption', 'Other Model').props.onPress()
    assert.equal(find(await render(), 'Button', '保存').props.disabled, false)
    page.dispose()
  `)
})

const changedDefaults = pairedModels + `
    signedIn = true
    Object.assign(account, { accountRoute: 'main-free', editRevision: 'account-1' })
    Object.assign(other, {
      accountRoute: 'dedicated-key', editRevision: 'key-1', hasModelCatalog: false, hasApiKey: true,
      models: { main: 'personal' },
    })
    const models = ['extra', 'next'].map(id => ({ id, name: id, supportedReasoningEfforts: ['low', 'high'] }))
    const fallback = client.get
    let afterRead = () => {}
    let afterWrite = () => {}
    let activeId = account.id
    let selectModelOnActivation = true
    function useLegacyKey() {
      host.auth = 'lan'
      selectModelOnActivation = false
      delete other.editRevision
      delete other.accountRoute
      delete other.hasModelCatalog
      delete other.hasApiKey
      other.apiKey = 'fixture-only'
      other.credentialSource = { kind: 'echoflow-token', endpoint: 'dedicated', personal: true }
    }
    client.get = async path => {
      let result
      if (path === '/api/providers') result = { ...await fallback(path), activeId, selectModelOnActivation }
      else if (path === '/api/models' && activeId === other.id)
        result = { provider: { id: activeId }, models: [{ id: 'personal', name: 'personal' }] }
      else if (path === '/api/models/current' && activeId === other.id)
        result = { providerId: activeId, model: { id: 'personal' } }
      else if (path === '/api/models' || path === '/api/models/catalog?provider=account')
        result = { provider: { id: account.id }, hasAuth: true, models }
      else if (path === '/api/providers/auth-status?providerId=other') result = { hasAuth: true }
      else result = await fallback(path)
      const reply = structuredClone(result)
      afterRead(path)
      return reply
    }
    client.put = client.post = async (path, body) => {
      writes.push([path, body])
      if (path === '/api/providers/other/activate') activeId = other.id
      afterWrite(path)
      return { modelSelectionCommitted: true, committedModelId: body.selectModelId }
    }
    const save = tree => find(tree, 'Button', '保存').props
    async function pickOther() {
      let tree = await render()
      find(tree, 'SettingRow', 'Account').props.onPress()
      find(await render(), 'ChoiceRow', 'Other').props.onPress()
      tree = await render()
      assert.equal(save(tree).disabled, true)
      find(tree, 'ModelOption', 'personal').props.onPress()
      tree = await render()
      assert.equal(save(tree).disabled, false)
      return tree
    }
`

test('rereading untouched defaults follows the desktop model, effort and provider without writing', () => {
  phoneScreen(changedDefaults + `
    const initial = await render()
    const get = client.get
    client.get = path => {
      if (path === '/api/models/current' && activeId === account.id)
        return { providerId: activeId, model: { id: 'next' } }
      if (path === '/api/effort') return { level: 'high' }
      return get(path)
    }
    find(initial, 'SectionHeader', '服务商').props.action.onPress()
    const updated = await render()
    assert.equal(find(updated, 'ModelOption', 'next').props.selected, true)
    assert.equal(find(updated, 'EffortTrack').props.value, 'high')
    assert.equal(save(updated).disabled, true)

    activeId = other.id
    find(updated, 'SectionHeader', '服务商').props.action.onPress()
    const switched = await render()
    assert.equal(find(switched, 'SettingRow').props.title, 'Other')
    assert.equal(find(switched, 'ModelOption', 'personal').props.selected, true)
    assert.equal(save(switched).disabled, true)
    assert.deepEqual(writes, [])
    page.dispose()
  `)
})

test('rereading an effort edit keeps the draft and never revives an invalid version', () => {
  phoneScreen(changedDefaults + `
    find(await render(), 'EffortTrack').props.onChange('high')
    const refresh = async () => {
      find(await render(), 'SectionHeader', '服务商').props.action.onPress()
      return render()
    }
    const edited = await refresh()
    assert.equal(find(edited, 'EffortTrack').props.value, 'high')
    assert.equal(save(edited).disabled, false)
    account.editRevision = 'account-2'
    assert.equal(save(await refresh()).disabled, true)
    const invalid = await refresh()
    assert.equal(find(invalid, 'ModelOption', 'extra').props.selected, false)
    find(invalid, 'ModelOption', 'extra').props.onPress()
    assert.equal(find(await render(), 'EffortTrack').props.value, 'high')
    assert.deepEqual(writes, [])
    page.dispose()
  `)
})

test.each(['initial', 'matched'])('an effort-only edit needs reselection after a desktop switch and reread (%s default)', start => {
  phoneScreen(changedDefaults + `
    const matched = ${start === 'matched'}
    const get = client.get
    client.get = async path => {
      const result = await get(path)
      if (path === '/api/models' && activeId === other.id)
        result.models[0].supportedReasoningEfforts = ['low', 'high']
      return result
    }
    if (matched) {
      const pending = await pickOther()
      activeId = other.id
      find(pending, 'SectionHeader', '服务商').props.action.onPress()
    }
    const current = await render()
    const model = matched ? 'personal' : 'extra'
    assert.equal(find(current, 'ModelOption', model).props.selected, true)
    assert.equal(save(current).disabled, true)
    find(current, 'EffortTrack').props.onChange('high')
    const edited = await render()
    assert.equal(save(edited).disabled, false)

    activeId = matched ? account.id : other.id
    find(edited, 'SectionHeader', '服务商').props.action.onPress()
    const refreshed = await render()
    if (!save(refreshed).disabled) save(refreshed).onPress()
    await tick()
    assert.deepEqual(writes, [])
    assert.equal(save(refreshed).disabled, true)
    const banner = find(refreshed, 'ScrollView').props.children[0]
    assert.match(JSON.stringify(banner), /重新选择模型/)
    const row = find(refreshed, 'ModelOption', model)
    assert.equal(row.props.selected, false)
    row.props.onPress()
    assert.equal(find(await render(), 'EffortTrack').props.value, 'high')
    page.dispose()
  `)
})

test('settings reads and selection do not write, effort alone changes only effort', () => {
  phoneScreen(changedDefaults + `
    let tree = await render()
    assert.deepEqual(writes, [])
    assert.equal(save(tree).disabled, true)
    find(tree, 'SectionHeader', '服务商').props.action.onPress()
    tree = await render()
    assert.deepEqual(writes, [])
    find(tree, 'EffortTrack').props.onChange('high')
    tree = await render()
    assert.equal(save(tree).disabled, false)
    assert.deepEqual(writes, [])
    save(tree).onPress()
    await tick()
    assert.deepEqual(writes, [['/api/effort', { level: 'high', expectedProviderId: 'account', expectedRevision: 'account-1' }]])
    page.dispose()
  `)
})

test('settings explicitly activate the picked inactive personal key without a default effort write', () => {
  phoneScreen(changedDefaults + `
    const tree = await pickOther()
    assert.deepEqual(writes, [])
    save(tree).onPress()
    await tick()
    assert.deepEqual(writes, [['/api/providers/other/activate', { selectModelId: 'personal', expectedRevision: 'key-1' }]])
    assert.equal(find(await render(), 'ModelOption', 'personal').props.selected, true)
    page.dispose()
  `)
})

test('a write conflict on the selected provider keeps the source visible for reselection', () => {
  phoneScreen(changedDefaults + `
    const { ApiError } = require('./src/core/client')
    const tree = await pickOther()
    client.post = async (path, body) => {
      writes.push([path, body])
      other.editRevision = 'key-2'
      throw new ApiError('Settings changed', 409, 'CONFLICT')
    }
    save(tree).onPress()
    await tick()
    const refreshed = await render()
    assert.equal(find(refreshed, 'SettingRow').props.title, 'Other')
    assert.equal(find(refreshed, 'ModelOption', 'personal').props.selected, false)
    assert.equal(save(refreshed).disabled, true)
    assert.deepEqual(writes, [['/api/providers/other/activate', { selectModelId: 'personal', expectedRevision: 'key-1' }]])
    page.dispose()
  `)
})

test('settings keep an inactive selection for reselection after a revision conflict', () => {
  phoneScreen(changedDefaults + `
    const tree = await pickOther()
    other.editRevision = 'key-2'
    save(tree).onPress()
    await tick()
    const refreshed = await render()
    assert.deepEqual(writes, [])
    assert.equal(find(refreshed, 'SettingRow').props.title, 'Other')
    assert.equal(find(refreshed, 'ModelOption', 'personal').props.selected, false)
    assert.equal(save(refreshed).disabled, true)
    page.dispose()
  `)
})

test('settings reject an inactive personal key changed during the authorization read', () => {
  phoneScreen(changedDefaults + `
    const tree = await pickOther()
    afterRead = path => {
      if (path === '/api/providers/auth-status?providerId=other') other.editRevision = 'key-2'
    }
    save(tree).onPress()
    await tick()
    assert.equal(other.editRevision, 'key-2')
    assert.deepEqual(writes, [])
    page.dispose()
  `)
})

test('settings reject an effort-only edit if the account changes during catalog validation', () => {
  phoneScreen(changedDefaults + `
    find(await render(), 'EffortTrack').props.onChange('high')
    afterRead = path => {
      if (path === '/api/models/catalog?provider=account') account.editRevision = 'account-2'
    }
    save(await render()).onPress()
    await tick()
    assert.equal(account.editRevision, 'account-2')
    assert.deepEqual(writes, [])
    page.dispose()
  `)
})

test('settings stop after an accepted model change if the account rotates before the effort write', () => {
  phoneScreen(changedDefaults + `
    find(await render(), 'ModelOption', 'next').props.onPress()
    find(await render(), 'EffortTrack').props.onChange('high')
    afterWrite = path => {
      if (path === '/api/models/current') account.editRevision = 'account-2'
    }
    save(await render()).onPress()
    await tick()
    assert.equal(account.editRevision, 'account-2')
    assert.deepEqual(writes, [['/api/models/current', { modelId: 'next', expectedProviderId: 'account', expectedRevision: 'account-1' }]])
    page.dispose()
  `)
})

const legacyPairedKey = changedDefaults + `
    host.auth = 'remote'
    selectModelOnActivation = false
    delete other.accountRoute
    delete other.hasModelCatalog
    delete other.editRevision
    other.baseUrl = 'https://custom.example.org'
`

const activeLegacyKey = legacyPairedKey + `
    delete account.accountRoute
    delete account.hasModelCatalog
    delete account.editRevision
    account.hasApiKey = true
    account.baseUrl = 'https://custom.example.org'
    account.models = { main: 'extra' }
`

test.each(['effort', 'model'])('settings recheck the current legacy paired source before writing %s', field => {
  phoneScreen(activeLegacyKey + `
    const initial = await render()
    if (${field === 'effort'}) find(initial, 'EffortTrack').props.onChange('high')
    else find(initial, 'ModelOption', 'next').props.onPress()
    const edit = save(await render())
    assert.equal(edit.disabled, false)
    afterRead = path => {
      if (path === '/api/providers') account.baseUrl = 'https://api.echoflowai.cc'
    }
    edit.onPress()
    await tick()
    const blocked = await render()
    assert.equal(account.baseUrl, 'https://api.echoflowai.cc')
    assert.deepEqual(writes, [])
    assert.match(find(blocked, 'Callout').props.children, /升级电脑端/)
    assert.equal(find(blocked, 'ModelOption'), undefined)
    assert.equal(save(blocked).disabled, true)

    afterRead = () => {}
    account.baseUrl = 'https://replacement.example.org'
    find(blocked, 'SectionHeader', '服务商').props.action.onPress()
    const refreshed = await render()
    const row = find(refreshed, 'ModelOption', ${field === 'effort' ? "'extra'" : "'next'"})
    assert.equal(row.props.selected, false)
    assert.equal(save(refreshed).disabled, true)
    edit.onPress()
    await tick()
    assert.deepEqual(writes, [])
    row.props.onPress()
    const retry = save(await render())
    assert.equal(retry.disabled, false)
    retry.onPress()
    await tick()
    assert.deepEqual(writes, ${field === 'effort'}
      ? [['/api/effort', { level: 'high', expectedProviderId: 'account' }]]
      : [['/api/models/current', { modelId: 'next', expectedProviderId: 'account' }]])
    page.dispose()
  `)
})

test('settings explain why a v0.7.7 paired SiHub source cannot become the default', () => {
  phoneScreen(legacyPairedKey + `
    other.baseUrl = 'https://api.echoflowai.cc'
    find(await render(), 'SettingRow', 'Account').props.onPress()
    find(await render(), 'ChoiceRow', 'Other').props.onPress()
    const tree = await render()
    assert.equal(find(tree, 'ModelOption'), undefined)
    assert.match(find(tree, 'Callout').props.children, /升级电脑端/)
    assert.equal(save(tree).disabled, true)
    assert.deepEqual(writes, [])
    page.dispose()
  `)
})

test.each(['before', 'after'])('settings stop if an old paired source changes to SiHub %s activation', stage => {
  phoneScreen(legacyPairedKey + `
    const tree = await pickOther()
    const change = () => { other.baseUrl = 'https://expapi.echoflowai.cc' }
    if (${stage === 'before'}) change()
    else afterWrite = change
    save(tree).onPress()
    await tick()
    assert.deepEqual(writes, ${stage === 'before'} ? [] : [['/api/providers/other/activate', {}]])
    assert.equal(save(await render()).disabled, true)
    page.dispose()
  `)
})

test.each(['save', 'refresh', 'account route'])('settings block a changed unversioned LAN key on %s', action => {
  phoneScreen(changedDefaults + `
    useLegacyKey()
    const tree = await pickOther()
    if (${action === 'account route'}) other.credentialSource = { kind: 'echoflow-token', endpoint: 'main' }
    else delete other.credentialSource
    if (${action === 'refresh'}) {
      find(tree, 'SectionHeader', '服务商').props.action.onPress()
      assert.equal(save(await render()).disabled, true)
    } else {
      save(tree).onPress()
      await tick()
    }
    assert.deepEqual(writes, [])
    page.dispose()
  `)
})

test('settings reject a legacy custom key rebound to an account during auth', () => {
  phoneScreen(changedDefaults + `
    useLegacyKey()
    const binding = other.credentialSource
    delete other.credentialSource
    const tree = await pickOther()
    afterRead = path => {
      if (path === '/api/providers/auth-status?providerId=other') other.credentialSource = binding
    }
    save(tree).onPress()
    await tick()
    assert.equal(other.credentialSource, binding)
    assert.deepEqual(writes, [])
    page.dispose()
  `)
})

test('settings skip the follow-up model write when a legacy key changes after activation', () => {
  phoneScreen(changedDefaults + `
    useLegacyKey()
    const tree = await pickOther()
    afterWrite = path => {
      if (path === '/api/providers/other/activate') delete other.credentialSource
    }
    save(tree).onPress()
    await tick()
    assert.deepEqual(writes, [['/api/providers/other/activate', {}]])
    page.dispose()
  `)
})

test('settings still activate and select an unchanged legacy personal key', () => {
  phoneScreen(changedDefaults + `
    useLegacyKey()
    const tree = await pickOther()
    save(tree).onPress()
    await tick()
    assert.deepEqual(writes, [
      ['/api/providers/other/activate', {}],
      ['/api/models/current', { modelId: 'personal', expectedProviderId: 'other' }],
    ])
    assert.equal(find(await render(), 'ModelOption', 'personal').props.selected, true)
    page.dispose()
  `)
})

const pairedHttp = changedDefaults + `
    const { ApiClient } = require('./src/core/client')
    const reads = []
    const conflict = error => Response.json({ error, message: 'Settings changed' }, { status: 409 })
    let write
    connection.host = { ...host, url: 'https://fixture.invalid', auth: 'remote' }
    function connect(credential) {
      connection.client = new ApiClient(connection.host, credential, {
        fetch: async (input, init) => {
          const url = new URL(input)
          const path = url.pathname + url.search
          if (init.method === 'GET') {
            reads.push(path)
            return Response.json(await client.get(path))
          }
          const body = JSON.parse(init.body)
          writes.push([path, body])
          return write(path, body)
        },
      })
    }
    connect('fixture-first')
`

test.each(['grant_changed', 'CONFLICT'])('409 %s rechecks the chosen account and keeps effort until explicit reselection', code => {
  phoneScreen(pairedHttp + `
    Object.assign(other, { accountRoute: 'dedicated-oauth', hasModelCatalog: true, hasApiKey: false })
    const code = ${JSON.stringify(code)}
    const get = client.get
    let authorized = true
    const personal = { id: 'personal', name: 'personal', supportedReasoningEfforts: ['low', 'high'] }
    client.get = path => {
      if (path === '/api/models/catalog?provider=other')
        return { hasAuth: authorized, models: authorized ? [personal] : [] }
      return get(path)
    }
    write = () => {
      if (code === 'grant_changed') authorized = false
      else other.editRevision = 'key-2'
      reads.length = 0
      return conflict(code)
    }
    find(await pickOther(), 'EffortTrack').props.onChange('high')
    save(await render()).onPress()
    await tick()
    let refreshed = await render()
    assert.doesNotMatch(JSON.stringify(refreshed), /Settings changed|。。/)
    assert.match(JSON.stringify(refreshed), /授权已变更|服务商设置已变更/)
    assert.ok(reads.includes('/api/providers'))
    assert.ok(reads.includes('/api/models/catalog?provider=other'))
    assert.equal(find(refreshed, 'SettingRow').props.title, 'Other')
    if (code === 'grant_changed') {
      assert.equal(find(refreshed, 'ModelOption'), undefined)
      assert.match(find(refreshed, 'Callout').props.children, /登录/)
      assert.equal(save(refreshed).disabled, true)
      authorized = true
      other.editRevision = 'key-2'
      find(refreshed, 'SectionHeader', '服务商').props.action.onPress()
      refreshed = await render()
    }
    assert.equal(find(refreshed, 'ModelOption', 'personal').props.selected, false)
    assert.match(JSON.stringify(refreshed), /重新选择模型/)
    assert.equal(save(refreshed).disabled, true)
    find(refreshed, 'ModelOption', 'personal').props.onPress()
    const selected = await render()
    assert.equal(find(selected, 'EffortTrack').props.value, 'high')
    assert.equal(save(selected).disabled, false)
    const activate = '/api/providers/other/activate'
    assert.deepEqual(writes, [[activate, { selectModelId: 'personal', expectedRevision: 'key-1' }]])
    write = path => {
      if (path === '/api/effort') return Response.json({ ok: true, level: 'high' })
      activeId = other.id
      return Response.json({ ok: true, modelSelectionCommitted: true, committedModelId: 'personal' })
    }
    save(selected).onPress()
    await tick()
    assert.deepEqual(writes.slice(1), [
      [activate, { selectModelId: 'personal', expectedRevision: 'key-2' }],
      ['/api/effort', { level: 'high', expectedProviderId: 'other', expectedRevision: 'key-2' }],
    ])
    page.dispose()
  `)
})

test.each(['activate', 'current'])('a retired dedicated model at %s keeps the source and effort for reselection', step => {
  phoneScreen(pairedHttp + `
    const activate = ${step === 'activate'}
    const target = activate ? other : account
    Object.assign(target, { accountRoute: 'dedicated-oauth', hasModelCatalog: true, hasApiKey: false })
    const catalog = activate ? '/api/models/catalog?provider=other' : '/api/models'
    const get = client.get
    let available = models
    client.get = path => path === catalog
      ? { provider: { id: target.id }, hasAuth: true, models: available }
      : get(path)
    write = () => {
      available = [models[0]]
      return Response.json({ error: 'BAD_REQUEST' }, { status: 400 })
    }
    if (activate) {
      find(await render(), 'SettingRow', 'Account').props.onPress()
      find(await render(), 'ChoiceRow', 'Other').props.onPress()
    }
    find(await render(), 'ModelOption', 'next').props.onPress()
    find(await render(), 'EffortTrack').props.onChange('high')
    save(await render()).onPress()
    await tick()
    const refreshed = await render()
    assert.equal(find(refreshed, 'SettingRow').props.title, target.name)
    assert.equal(find(refreshed, 'ModelOption', 'next'), undefined)
    assert.equal(find(refreshed, 'ModelOption', 'extra').props.selected, false)
    assert.equal(save(refreshed).disabled, true)
    find(refreshed, 'ModelOption', 'extra').props.onPress()
    assert.equal(find(await render(), 'EffortTrack').props.value, 'high')
    assert.deepEqual(writes.map(([path]) => path), [activate ? '/api/providers/other/activate' : '/api/models/current'])
    page.dispose()
  `)
})

test.each(['activate', 'current', 'conflict'])('a model retired during the effort write reports the confirmed part (%s)', step => {
  phoneScreen(pairedHttp + `
    const step = ${JSON.stringify(step)}
    const target = step === 'activate' ? other : account
    if (step !== 'conflict') {
      Object.assign(target, { accountRoute: 'dedicated-oauth', hasModelCatalog: true, hasApiKey: false })
    }
    let current = 'extra'
    let available = models
    let level = 'low'
    const get = client.get
    client.get = path => {
      if (path === '/api/models/current') return { providerId: activeId, model: { id: current } }
      if (path === '/api/effort') return { level }
      if (path === '/api/models/catalog?provider=' + target.id || (path === '/api/models' && activeId === target.id))
        return { provider: { id: target.id }, hasAuth: true, models: available }
      return get(path)
    }
    write = (path, body) => {
      if (path === '/api/effort') {
        available = [models[0]]
        if (step === 'conflict') {
          target.editRevision = 'new-catalog'
          return conflict('CONFLICT')
        }
        level = body.level
        return Response.json({ ok: true, level })
      }
      activeId = target.id
      current = body.selectModelId ?? body.modelId
      return Response.json({ ok: true, modelSelectionCommitted: true, committedModelId: current })
    }
    if (step === 'activate') {
      find(await render(), 'SettingRow', 'Account').props.onPress()
      find(await render(), 'ChoiceRow', 'Other').props.onPress()
    }
    find(await render(), 'ModelOption', 'next').props.onPress()
    find(await render(), 'EffortTrack').props.onChange('high')
    const submit = save(await render()).onPress
    submit()
    await tick()
    const refreshed = await render()
    const text = JSON.stringify(find(refreshed, 'ScrollView').props.children[0])
    assert.match(text, /重新选择模型/)
    assert.doesNotMatch(text, /已保存Desk的默认模型|circle-check/)
    if (step === 'conflict') assert.match(text, /已记录模型选择.*全局思考强度未保存/)
    else assert.match(text, /全局思考强度已保存/)
    assert.equal(save(refreshed).disabled, true)
    submit()
    save(refreshed).onPress()
    await tick()
    assert.deepEqual(writes.map(([path]) => path), [
      step === 'activate' ? '/api/providers/other/activate' : '/api/models/current', '/api/effort',
    ])
    find(refreshed, 'ModelOption', 'extra').props.onPress()
    const picked = await render()
    assert.equal(find(picked, 'EffortTrack').props.value, 'high')
    assert.doesNotMatch(JSON.stringify(picked), /重新选择模型|全局思考强度已保存/)
    page.dispose()
  `)
})

test('an effort conflict after the model commits retries only the remaining edit', () => {
  phoneScreen(pairedHttp + `
    const get = client.get
    let current = 'extra'
    let level = 'low'
    client.get = path => {
      if (path === '/api/models/current') return { providerId: account.id, model: { id: current } }
      if (path === '/api/effort') return { level }
      return get(path)
    }
    write = (path, body) => {
      if (path === '/api/models/current') current = body.modelId
      if (path === '/api/effort') {
        if (writes.length === 2) return conflict('CONFLICT')
        level = body.level
      }
      return Response.json({ ok: true })
    }
    find(await render(), 'ModelOption', 'next').props.onPress()
    find(await render(), 'EffortTrack').props.onChange('high')
    const submit = save(await render()).onPress
    submit()
    await tick()
    const refreshed = await render()
    const model = ['/api/models/current', { modelId: 'next', expectedProviderId: 'account', expectedRevision: 'account-1' }]
    const effort = ['/api/effort', { level: 'high', expectedProviderId: 'account', expectedRevision: 'account-1' }]
    assert.deepEqual(writes, [model, effort])
    assert.equal(find(refreshed, 'ModelOption', 'next').props.selected, true)
    assert.equal(find(refreshed, 'EffortTrack').props.value, 'high')
    assert.equal(save(refreshed).disabled, false)
    submit() // A queued press from the pre-conflict button still holds the old model edit.
    await tick()
    assert.deepEqual(writes, [model, effort])
    save(refreshed).onPress()
    await tick()
    assert.deepEqual(writes, [model, effort, effort])
    const saved = await render()
    assert.equal(save(saved).disabled, true)
    assert.equal(find(saved, 'ErrorCallout').props.text, '')
    assert.match(JSON.stringify(saved), /已保存/)
    page.dispose()
  `)
})

test.each(['success', 'grant_changed', 'CONFLICT'])('a late %s cannot refresh a new connection to the same host', result => {
  phoneScreen(pairedHttp + `
    let finish
    write = () => new Promise(resolve => { finish = resolve })
    find(await render(), 'EffortTrack').props.onChange('high')
    save(await render()).onPress()
    await tick()
    assert.equal(writes.length, 1)
    connect('fixture-replacement')
    const fresh = await render()
    const before = reads.length
    const result = ${JSON.stringify(result)}
    finish(result === 'success' ? Response.json({ ok: true }) : conflict(result))
    await tick()
    const settled = await render()
    assert.equal(reads.length, before)
    assert.equal(save(fresh).busy, false)
    assert.equal(find(settled, 'ErrorCallout').props.text, '')
    assert.doesNotMatch(JSON.stringify(settled), /已保存/)
    assert.equal(writes.length, 1)
    page.dispose()
  `)
})

test.each(['reconnect', 'unmount', 'legacy activation'])('stops a multi-step default edit on %s', boundary => {
  phoneScreen(pairedHttp + `
    const boundary = ${JSON.stringify(boundary)}
    let finish
    write = () => new Promise(resolve => { finish = resolve })
    if (boundary === 'legacy activation') {
      useLegacyKey()
      save(await pickOther()).onPress()
    } else {
      find(await render(), 'ModelOption', 'next').props.onPress()
      find(await render(), 'EffortTrack').props.onChange('high')
      save(await render()).onPress()
    }
    await tick()
    assert.deepEqual(writes.map(([path]) => path), [
      boundary === 'legacy activation' ? '/api/providers/other/activate' : '/api/models/current',
    ])
    if (boundary === 'unmount') page.dispose()
    else {
      connect('fixture-new-connection')
      await render()
    }
    const before = reads.length
    if (boundary === 'legacy activation') activeId = other.id
    finish(Response.json({ ok: true }))
    await tick()
    assert.equal(writes.length, 1)
    assert.equal(reads.length, before)
    if (boundary !== 'unmount') page.dispose()
  `)
})

test.each(['409', 'reread', 'desktop switch before save'])('a model-only edit cannot reactivate a provider after %s without a new choice', boundary => {
  phoneScreen(pairedHttp + `
    find(await render(), 'ModelOption', 'next').props.onPress()
    const edited = await render()
    const submit = save(edited).onPress
    const conflictOnSave = ${boundary === '409'}
    if (conflictOnSave) {
      write = () => {
        activeId = other.id
        return conflict('CONFLICT')
      }
      submit()
    } else {
      activeId = other.id
      if (${boundary === 'reread'}) find(edited, 'SectionHeader', '服务商').props.action.onPress()
      else submit()
    }
    await tick()
    const refreshed = await render()
    assert.equal(find(refreshed, 'SettingRow').props.title, 'Account')
    assert.equal(save(refreshed).disabled, true)
    assert.match(JSON.stringify(refreshed), /重新选择模型/)
    submit()
    save(refreshed).onPress()
    await tick()
    const initial = conflictOnSave ? [[
      '/api/models/current', { modelId: 'next', expectedProviderId: 'account', expectedRevision: 'account-1' },
    ]] : []
    assert.deepEqual(writes, initial)

    find(refreshed, 'SectionHeader', '服务商').props.action.onPress()
    const reread = await render()
    const next = find(reread, 'ModelOption', 'next')
    assert.equal(next.props.selected, false)
    assert.equal(save(reread).disabled, true)
    next.props.onPress()
    write = () => Response.json({ modelSelectionCommitted: true, committedModelId: 'next' })
    save(await render()).onPress()
    await tick()
    assert.deepEqual(writes, [...initial,
      ['/api/providers/account/activate', { selectModelId: 'next', expectedRevision: 'account-1' }],
    ])
    page.dispose()
  `)
})

test('switching the default during the effort write requires a new model choice before reactivation', () => {
  phoneScreen(pairedHttp + `
    write = path => {
      if (path === '/api/models/current') return Response.json({ ok: true, model: 'next' })
      activeId = other.id
      return conflict('CONFLICT')
    }
    find(await render(), 'ModelOption', 'next').props.onPress()
    find(await render(), 'EffortTrack').props.onChange('high')
    save(await render()).onPress()
    await tick()
    const refreshed = await render()
    assert.equal(find(refreshed, 'SettingRow').props.title, 'Account')
    assert.equal(save(refreshed).disabled, true)
    assert.match(JSON.stringify(refreshed), /重新选择模型/)
    const next = find(refreshed, 'ModelOption', 'next')
    assert.equal(next.props.selected, false)
    next.props.onPress()
    const selected = await render()
    assert.equal(find(selected, 'EffortTrack').props.value, 'high')
    assert.equal(save(selected).disabled, false)
    assert.deepEqual(writes.map(([path]) => path), ['/api/models/current', '/api/effort'])
    page.dispose()
  `)
})

const switchedAfterCommit = pairedHttp + `
    async function checkReselection(source, modelId, expectedWrites) {
      const refreshed = await render()
      assert.equal(find(refreshed, 'SettingRow').props.title, source)
      const retry = save(refreshed)
      // Exercise only the newly rendered button. Stop at the first unexpected write.
      write = () => conflict('CONFLICT')
      if (!retry.disabled && !retry.busy) retry.onPress()
      await tick()
      assert.deepEqual(writes.map(([path]) => path), expectedWrites)
      assert.equal(retry.disabled, true)
      const model = find(refreshed, 'ModelOption', modelId)
      assert.equal(model.props.selected, false)
      model.props.onPress()
      assert.equal(find(await render(), 'EffortTrack').props.value, 'high')
    }
`

test.each(['activation', 'effort'])('restoring the original default before the %s reply requires reselection', step => {
  phoneScreen(switchedAfterCommit + `
    account.models.main = 'extra'
    other.editRevision = 'b'.repeat(64)
    const activate = '/api/providers/other/activate'
    const waitForEffort = ${step === 'effort'}
    const receipt = Response.json({ ok: true, modelSelectionCommitted: true, committedModelId: 'personal' })
    let finish
    write = path => {
      if (path === activate) {
        activeId = other.id
        if (waitForEffort) return receipt
      }
      return new Promise(resolve => { finish = resolve })
    }
    find(await pickOther(), 'EffortTrack').props.onChange('high')
    save(await render()).onPress()
    await tick()
    assert.equal(activeId, other.id)
    assert.equal(save(await render()).busy, true)

    // Another device restores the exact source and model seen before activation.
    activeId = account.id
    finish(waitForEffort ? conflict('CONFLICT') : receipt)
    await tick()
    await checkReselection('Other', 'personal', waitForEffort ? [activate, '/api/effort'] : [activate])
    page.dispose()
  `)
})

test.each(['Claude', 'legacy LAN'])('a committed %s model needs reselection if another source takes over before effort', source => {
  phoneScreen(switchedAfterCommit + `
    const official = ${source === 'Claude'}
    const get = client.get
    if (official) {
      activeId = null
      client.get = path => {
        if (path === '/api/providers/auth-status?providerId=claude-official') return { hasAuth: true }
        if (path === '/api/models/catalog?provider=claude-official') return { models }
        if (path === '/api/models' && activeId === null) return { provider: null, models }
        if (path === '/api/models/current' && activeId === null) return { providerId: null, model: models[0] }
        return get(path)
      }
    } else {
      useLegacyKey()
      connection.host = { ...connection.host, auth: 'lan' }
      connect('fixture-lan')
      delete account.accountRoute
      delete account.editRevision
      delete account.hasModelCatalog
      Object.assign(account, { apiKey: 'fixture-only', models: { main: 'extra', sonnet: 'next' } })
      client.get = path => path === '/api/providers/auth-status?providerId=account' ? { hasAuth: true } : get(path)
    }
    write = path => {
      if (path === '/api/effort') return conflict('CONFLICT')
      activeId = other.id
      return Response.json({ ok: true, model: 'next' })
    }
    find(await render(), 'ModelOption', 'next').props.onPress()
    find(await render(), 'EffortTrack').props.onChange('high')
    save(await render()).onPress()
    await tick()
    // LAN detects the switch in its own provider check before the effort write.
    const paths = official ? ['/api/models/current', '/api/effort'] : ['/api/models/current']
    await checkReselection(official ? 'Claude 官方' : 'Account', 'next', paths)
    page.dispose()
  `)
})

test('a committed model restored to the previous model on the same provider needs reselection', () => {
  phoneScreen(switchedAfterCommit + `
    let current = 'extra'
    const get = client.get
    client.get = path => path === '/api/models/current' ? { providerId: activeId, model: { id: current } } : get(path)
    let rejectEffort
    write = (path, body) => {
      if (path === '/api/models/current') {
        current = body.modelId
        return Response.json({ ok: true, model: current })
      }
      activeId = other.id
      return new Promise(resolve => { rejectEffort = resolve })
    }
    find(await render(), 'ModelOption', 'next').props.onPress()
    find(await render(), 'EffortTrack').props.onChange('high')
    save(await render()).onPress()
    await tick()
    assert.equal(current, 'next')
    activeId = account.id
    current = 'extra'
    rejectEffort(conflict('CONFLICT'))
    await tick()
    await checkReselection('Account', 'next', ['/api/models/current', '/api/effort'])
    page.dispose()
  `)
})

test('a legacy activation superseded before the model write cannot be submitted again without a pick', () => {
  phoneScreen(pairedHttp + `
    useLegacyKey()
    connection.host = { ...connection.host, auth: 'lan' }
    connect('fixture-lan')
    let finish
    write = () => {
      activeId = other.id
      return new Promise(resolve => { finish = resolve })
    }
    save(await pickOther()).onPress()
    await tick()
    assert.equal(activeId, other.id)
    activeId = account.id
    finish(Response.json({ ok: true }))
    await tick()
    const refreshed = await render()
    assert.deepEqual(writes, [['/api/providers/other/activate', {}]])
    assert.equal(save(refreshed).disabled, true)
    assert.equal(find(refreshed, 'ModelOption', 'personal').props.selected, false)
    page.dispose()
  `)
})

test('a confirmed activation that is still current only retries effort', () => {
  phoneScreen(pairedHttp + `
    const activate = '/api/providers/other/activate'
    const get = client.get
    client.get = async path => {
      const result = await get(path)
      if (path === '/api/models' && activeId === other.id)
        result.models[0].supportedReasoningEfforts = ['low', 'high']
      return result
    }
    write = (path, body) => {
      if (path === activate) {
        activeId = other.id
        return Response.json({ ok: true, modelSelectionCommitted: true, committedModelId: body.selectModelId })
      }
      return conflict('CONFLICT')
    }
    find(await pickOther(), 'EffortTrack').props.onChange('high')
    save(await render()).onPress()
    await tick()
    const refreshed = await render()
    assert.equal(find(refreshed, 'ModelOption', 'personal').props.selected, true)
    assert.equal(save(refreshed).disabled, false)
    write = () => Response.json({ ok: true, level: 'high' })
    save(refreshed).onPress()
    await tick()
    const effort = ['/api/effort', { level: 'high', expectedProviderId: 'other', expectedRevision: 'key-1' }]
    assert.deepEqual(writes, [[activate, { selectModelId: 'personal', expectedRevision: 'key-1' }], effort, effort])
    page.dispose()
  `)
})
