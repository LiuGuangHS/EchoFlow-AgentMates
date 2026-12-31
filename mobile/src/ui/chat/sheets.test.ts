import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

test('material edit sheet exposes distinct slots, missing bytes, attachment-only resend and retry', () => {
  phoneScreen(`
    mock.module('./src/ui/kit', () => ({
      type: { title: {}, sub: {}, meta: {} }, useColors: () => ({}),
      Button: 'Button', Callout: 'Callout', Footnote: 'Footnote', InlineError: 'InlineError',
      Input: 'Input', Sheet: 'Sheet', TextButton: 'TextButton',
    }))
    const { EditResendSheet } = require('./src/ui/chat/sheets')
    const sheet = screen(EditResendSheet)
    const replacements = []
    const props = {
      visible: true, value: '', busy: false, disabled: false, removed: 2,
      onReplace: index => replacements.push(index),
      materials: ['a', 'b'].map(id => ({
        source: { type: 'file', name: 'same.txt', path: '/private/' + id },
      })),
    }
    const expand = node => {
      if (Array.isArray(node)) return node.flatMap(expand)
      if (!node || typeof node !== 'object') return []
      if (typeof node.type === 'function') return expand(node.type(node.props))
      return [node, ...expand(node.props.children)]
    }
    const render = () => expand(sheet.render(props))
    const button = title => render().find(node => node.type === 'Button' && node.props.title === title)?.props
    const slots = () => render().filter(node => node.type === 'TextButton')
    try {
      assert.equal(button('回退并重新发送').disabled, true)
      assert.deepEqual(slots().map(item => item.props.accessibilityLabel), ['重新选择 1. same.txt', '重新选择 2. same.txt'])
      slots()[1].props.onPress()
      assert.deepEqual(replacements, [1])
      assert.ok(render().some(node => node.props.children === '缺少内容，请重新选择'))
      assert.ok(!JSON.stringify(render()).includes('/private/'))
      for (const slot of props.materials) slot.attachment = { name: 'same.txt', data: 'YQ==', bytes: 1 }
      assert.equal(button('回退并重新发送').disabled, false)
      props.busy = true
      assert.ok(slots().every(item => item.props.disabled))
      props.busy = false
      props.retryOnly = true
      assert.equal(button('回退并重新发送'), undefined)
      assert.equal(button('发送修改内容').disabled, false)
      props.submitted = true
      assert.equal(slots().length, 0)
      assert.equal(button('发送修改内容'), undefined)
      assert.ok(button('取消发送并保留修改'))
    } finally {
      sheet.dispose()
    }
  `)
})
