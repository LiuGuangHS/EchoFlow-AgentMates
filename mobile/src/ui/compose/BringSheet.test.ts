import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

test('empty material search keeps Cancel through web focus transfer and collapses only on activation', () => {
  phoneScreen(`
    stub('./src/ui/compose/RunToggles', 'RunToggles')
    stub('./src/ui/compose/glyphs', 'Glyph')
    stub('./src/ui/ConnectorIcon', 'ConnectorIcon')
    mock.module('./src/ui/compose/recentStore', () => ({ recentRepository: { load: async () => [] } }))
    mock.module('./src/ui/kit', () => ({
      useColors: () => ({}), Button: 'Button', Callout: 'Callout', Dot: 'Dot', Group: 'Group', Icon: 'Icon',
      IconButton: 'IconButton', Mono: 'Mono', SearchField: 'SearchField', Spinner: 'Spinner', TextButton: 'TextButton',
    }))
    const { Platform } = require('react-native')
    const { BringSheet } = require('./src/ui/compose/BringSheet')
    const props = { visible: true, candidates: [], references: [], lean: true, client: null }
    const page = screen(BringSheet)
    const render = () => {
      const sheet = page.render(props)
      const bar = sheet.props.header.props.children[0]
      const row = bar.type(bar.props)
      return { detent: sheet.props.detent, row, input: find(row, 'SearchField').props, cancel: find(row, 'TextButton', '取消') }
    }
    Platform.OS = 'web'
    globalThis.Node = class {}
    const cancelButton = new Node()
    globalThis.HTMLElement = class extends Node { contains(node) { return node === cancelButton } }
    const moveFocus = relatedTarget => {
      const { input, row } = render()
      input.onBlur?.()
      row.props.onBlur?.({ currentTarget: new HTMLElement(), relatedTarget })
    }
    render().input.onFocus()
    render().input.onChangeText('复查')
    render().input.onChangeText('')
    moveFocus(cancelButton)
    const transfer = render()
    assert.equal(transfer.detent, 'full')
    assert.ok(transfer.cancel, 'Cancel must still be mounted for the following click or Enter')
    transfer.cancel.props.onPress()
    assert.equal(render().detent, 'half')
    assert.equal(render().cancel, undefined)

    render().input.onFocus()
    moveFocus(new Node())
    assert.equal(render().cancel, undefined)
    assert.equal(render().detent, 'full')
    render().input.onFocus()
    moveFocus(null)
    assert.equal(render().cancel, undefined)

    Platform.OS = 'ios'
    render().input.onFocus()
    render().input.onBlur()
    assert.equal(render().cancel, undefined)
    assert.equal(render().detent, 'full')
    page.dispose()
  `)
})
