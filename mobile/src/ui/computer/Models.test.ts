import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

test('the paired model page can recheck a signed-out provider and removes its choices after logout', () => {
  phoneScreen(`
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
    const client = { host, async get(path) {
      if (path === '/api/providers') return { providers: [account, other], activeId: account.id }
      if (path === '/api/providers/presets') return { presets: [] }
      if (path === '/api/models/current') return { model: { id: 'extra' } }
      if (path === '/api/effort') return { level: 'low' }
      if (path === '/api/models') return {
        provider: { id: account.id, name: account.name }, hasAuth: signedIn,
        models: signedIn ? [{ id: 'extra', name: 'Extra' }] : [],
      }
      if (path === '/api/models/catalog?provider=other') return {
        hasAuth: signedIn, models: signedIn ? [{ id: 'other-model', name: 'Other Model' }] : [],
      }
      if (path.startsWith('/api/providers/auth-status?')) return { hasAuth: false }
      throw new Error(path)
    } }
    mock.module('./src/state/AppContext', () => ({
      useConnection: () => ({ host, client }), useApp: () => ({ ready: true }),
    }))
    const routeTree = require('./src/app/models').default()
    const picker = routeTree.props.children[1]
    const page = screen(picker.type)
    async function render() {
      page.render(picker.props)
      await tick()
      page.render(picker.props)
      await tick()
      return page.render(picker.props)
    }
    let tree = await render()
    assert.equal(find(tree, 'Button', '保存').props.disabled, true)
    assert.match(find(tree, 'Callout').props.children, /登录/)
    signedIn = true
    find(tree, 'SectionHeader', '服务商').props.action.onPress()
    tree = await render()
    assert.equal(find(tree, 'ModelOption', 'Extra').props.selected, true)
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
