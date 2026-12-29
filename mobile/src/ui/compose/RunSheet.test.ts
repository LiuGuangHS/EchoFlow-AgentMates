import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

test('操作电脑只在配对电脑上提供，本机可以打开团队开关', () => {
  phoneScreen(`
    stub('./src/ui/ComputerUseControl', 'ComputerUseRow', 'ComputerUseConsent')
    mock.module('./src/ui/kit', () => ({ useColors: () => ({}), Switch: 'Switch', Group: 'Group', Button: 'Button', Sheet: 'Sheet' }))
    mock.module('./src/ui/compose/useTeamsSetting', () => ({ useTeamsSetting: () => 'on' }))
    const page = screen(require('./src/ui/compose/RunToggles').RunToggles)
    const props = { client: { host: { id: '@phone' } }, computer: { refresh() {} }, visible: true }
    const local = page.render(props)
    assert.equal(find(local, 'ComputerUseRow'), undefined)
    assert.equal(find(local, 'Switch', 'Agent 团队').props.disabled, false)
    props.client.host.id = 'paired'
    assert.ok(find(page.render(props), 'ComputerUseRow'))
    page.dispose()
  `)
})

test('本机没有服务商时从运行方式进入现有模型设置，有服务商时继续使用会话选择器', () => {
  phoneScreen(`
    stub('./src/ui/compose/glyphs', 'Glyph')
    stub('./src/ui/compose/EffortSlider', 'EffortSlider')
    const choice = { directory: { sources: [] }, models: [] }
    mock.module('./src/ui/RuntimePicker', () => ({ RuntimeSheet: 'RuntimeSheet', useRuntimeChoice: () => choice }))
    const page = screen(require('./src/ui/compose/RunSheet').RunSheet)
    let closed = 0
    const props = { visible: true, lean: false, client: { host: { id: '@phone' } }, onClose() { closed++ } }
    const row = () => find(page.render(props), 'Pressable').props
    assert.match(row().accessibilityLabel, /添加服务商/)
    row().onPress()
    assert.equal(closed, 1)
    assert.deepEqual(navigation.pop(), { pathname: '/models', params: { host: '@phone' } })
    choice.directory.sources.push({ id: 'p' })
    row().onPress()
    assert.equal(find(page.render(props), 'RuntimeSheet').props.visible, true)
    assert.equal(closed, 1)
    page.dispose()
  `)
})

test('permission prompts expire on dismissal, blocking or unmount and apply once to the current handler', () => {
  phoneScreen(`
    stub('./src/ui/compose/glyphs', 'Glyph')
    stub('./src/ui/compose/EffortSlider', 'EffortSlider')
    mock.module('./src/ui/RuntimePicker', () => ({ RuntimeSheet: 'RuntimeSheet', useRuntimeChoice: () => ({}) }))
    const page = screen(require('./src/ui/compose/RunSheet').RunSheet)
    const sent = []
    const props = { visible: true, client: { host: { id: 'paired' } }, workDir: '/project',
      mode: 'default', onMode: value => sent.push('old:' + value), onClose() {} }
    const prompt = () => {
      const rows = find(page.render(props), 'Group').props.children
      rows.flatMap(row => row.props.children).find(item => item?.props.id === 'auto').props.onPress()
      return alerts.pop()[2]
    }
    const cancelled = prompt()
    cancelled[0].onPress?.()
    cancelled[1].onPress()
    assert.deepEqual(sent, [])
    const closed = prompt()
    props.visible = false
    page.render(props)
    props.visible = true
    page.render(props)
    closed[1].onPress()
    const blocked = prompt()
    props.disabled = { mode: '等待确认' }
    page.render(props)
    props.disabled = undefined
    page.render(props)
    blocked[1].onPress()
    assert.deepEqual(sent, [])
    const current = prompt()
    props.onMode = value => sent.push(value)
    page.render(props)
    current[1].onPress()
    current[1].onPress()
    const disposed = prompt()
    page.dispose()
    disposed[1].onPress()
    assert.deepEqual(sent, ['auto'])
  `)
})

test('paired ACP configuration shows actual names, only negotiates offered options, and expires old confirmations', () => {
  phoneScreen(`
    stub('./src/ui/compose/glyphs', 'Glyph')
    stub('./src/ui/compose/EffortSlider', 'EffortSlider')
    stub('./src/ui/RuntimePicker', 'RuntimeSheet', 'useRuntimeChoice')
    const { AntigravitySheet } = require('./src/ui/compose/RunSheet')
    const sent = []
    const page = screen(AntigravitySheet)
    const props = { visible: true, mode: 'default', view: { state: 'active', canConfigure: false,
      configuration: { revision: 'stamp', permissionMode: 'default', permissionModes: ['default', 'bypassPermissions'],
        model: { current: 'g', options: [{ value: 'g', name: 'Gemini' }, { value: 'new', name: 'Future' }] },
        effort: { current: 'a', options: [{ value: 'a', name: 'Adaptive' }] },
      },
    }, onChange: item => sent.push(item), onClose() {} }
    function rows(node) {
      if (!node || !node.props) return []
      return [node, ...[node.props.children].flat(Infinity).flatMap(rows)]
    }
    const list = () => rows(page.render(props))
    const button = title => list().find(row => row.type.name === 'ModeRow' && row.props.title === title)
    assert.deepEqual(list().filter(node => node.type === 'Footnote').map(row => row.props.children),
      ['Gemini', 'Adaptive', '请在电脑上更改'])
    assert.equal(button('Future'), undefined)
    assert.equal(button('全权限'), undefined)
    assert.ok(button('询问').props.disabled)
    props.view = { ...props.view, canConfigure: true }
    button('Future').props.onPress()
    assert.deepEqual(sent.pop(), { type: 'set_antigravity_config', revision: 'stamp', key: 'model', value: 'new' })
    assert.equal(button('计划'), undefined)
    button('全权限').props.onPress()
    const previous = alerts.pop()[2][1].onPress
    assert.equal(sent.length, 0)
    props.visible = false
    list()
    props.visible = true
    list()
    previous()
    assert.equal(sent.length, 0)
    button('全权限').props.onPress()
    const accept = alerts.pop()[2][1].onPress
    accept()
    accept()
    assert.deepEqual(sent, [{ type: 'set_permission_mode', mode: 'bypassPermissions' }])
    page.dispose()
  `)
})
