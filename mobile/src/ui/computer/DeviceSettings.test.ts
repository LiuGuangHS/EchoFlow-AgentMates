import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

test.each(['lan', 'remote'])('paired model guidance follows the active settings destination on %s', auth => {
  phoneScreen(`
    const host = { id: 'desk', name: '书房', auth: ${JSON.stringify(auth)}, url: 'https://desk.invalid' }
    const check = { state: 'online' }
    const tabs = []
    route.host = host.id
    require('expo-router').router.dismissTo = path => navigation.push(path)
    mock.module('./src/state/AppContext', () => ({
      useApp: () => ({ registry: { hosts: [host] } }),
      useConnection: id => {
        assert.equal(id, host.id)
        return { host, client: { host }, error: '' }
      },
    }))
    mock.module('./src/state/h5', () => ({ isH5: false }))
    mock.module('./src/ui/home/useHostCheck', () => ({ useHostCheck: () => check }))
    mock.module('./src/ui/home/parts', () => ({ StatusDot: 'StatusDot', useNow: () => 0 }))
    mock.module('./src/ui/computer/useComputerValues', () => ({
      useComputerValues: () => ({ values: { errors: {}, model: 'fixture' } }),
    }))
    mock.module('./src/ui/kit', () => ({
      useColors: () => ({}), Group: 'Group', Icon: 'Icon', InlineError: 'InlineError', Mono: 'Mono',
      Footnote: 'Footnote', DangerRowButton: 'DangerRowButton', EmptyState: 'EmptyState', NavBar: 'NavBar',
      ScreenView: 'ScreenView', SectionHeader: 'SectionHeader', Separator: 'Separator',
    }))
    stub('./src/ui/computer/parts', 'GaugeGlyph', 'SettingRow')
    stub('./src/ui/computer/PermissionSheet', 'PermissionSheet')
    stub('./src/ui/computer/PhoneUnavailable', 'PhoneUnavailable')
    stub('./src/ui/settings/AutoAnswerSheet', 'AutoAnswerSheet')
    stub('./src/ui/compose/glyphs', 'Glyph')
    const { bindWorkspaceSettings } = require('./src/ui/navigation')
    const entry = require('./src/app/computer').default()
    const paired = screen(entry.type)
    const device = screen(paired.render(entry.props).type)
    const render = () => device.render(paired.render(entry.props).props)
    const open = tree => find(tree, 'SettingRow', '模型').props.onPress()
    const releaseOther = bindWorkspaceSettings('other', assert.fail)
    const legacy = render()
    assert.match(JSON.stringify(legacy), /切换电脑上已配置的服务商/)
    assert.match(JSON.stringify(legacy), /添加、编辑服务商或更换 API Key，请在电脑上操作/)
    open(legacy)
    assert.deepEqual(navigation.splice(0), [{ pathname: '/models', params: { host: host.id } }])
    releaseOther()

    const release = bindWorkspaceSettings(host.id, tab => tabs.push(tab))
    const ready = render()
    assert.match(JSON.stringify(ready), /添加、编辑或切换服务商，也可更换 API Key/)
    assert.doesNotMatch(JSON.stringify(ready), /服务商与 API Key|请在电脑上操作/)
    assert.match(JSON.stringify(ready), /官方账号登录 · IM 机器人 · 局域网和公网访问/)
    const permission = find(ready, 'SettingRow', '权限')
    assert.equal(permission.props.label.includes('公网连接下只能在电脑上改'), host.auth === 'remote')
    open(ready)
    assert.deepEqual(tabs, ['providers'])
    assert.deepEqual(navigation.splice(0), ['/'])
    check.state = 'unauthorized'
    assert.doesNotMatch(JSON.stringify(render()), /更换 API Key/)
    release()
    check.state = 'online'
    assert.match(JSON.stringify(render()), /切换电脑上已配置的服务商/)
    paired.dispose()
    device.dispose()
  `)
})
