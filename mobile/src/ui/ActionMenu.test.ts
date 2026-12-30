import { execFileSync } from 'node:child_process'
import { test } from 'bun:test'

test('a resized session menu keeps the header and final action reachable inside the safe area', () => {
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    import { createElement } from 'react'
    const insets = { top: 14, bottom: 24, left: 18, right: 28 }
    let viewport
    mock.module('react-native', () => ({
      Platform: { OS: 'web' }, useWindowDimensions: () => viewport,
      ...Object.fromEntries([
        'Modal', 'Pressable', 'ScrollView', 'View', 'Text', 'AccessibilityInfo',
        'ActivityIndicator', 'Animated', 'Easing', 'FlatList', 'TextInput',
      ].map(name => [name, name])),
    }))
    mock.module('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView', useSafeAreaInsets: () => insets }))
    mock.module('./theme', () => ({ useTheme: () => ({ colors: {} }) }))
    mock.module('./webChrome', () => ({ simulatedPhoneChrome: false }))
    mock.module('./KeyboardViewport', () => ({ KeyboardViewport: 'KeyboardViewport' }))
    mock.module('./icons', () => ({ Icon: 'Icon' }))
    mock.module('expo-router', () => ({ router: {} }))
    mock.module('react-native-svg', () => ({ default: 'Svg', Circle: 'Circle', Path: 'Path', Rect: 'Rect' }))
    const { ActionMenu } = require('./kit')
    function nodes(node) {
      if (Array.isArray(node)) return node.flatMap(nodes)
      return node?.props ? [node, ...nodes(node.props.children)] : []
    }
    const header = createElement('Header')
    for (const [width, height, count, anchor] of [
      [844, 390, 11, { top: 60, right: 16 }],
      [280, 510, 9, { top: 60, left: 12 }],
      [640, 142, 10, { top: 100, right: 16 }],
      [390, 844, 9, { top: 60, right: 16 }],
    ]) {
      viewport = { width, height, fontScale: 2 }
      const events = []
      const items = Array.from({ length: count }, (_, index) => ({
        key: String(index), label: index === count - 1 ? '运行中' : String(index),
        disabled: index === 3, onPress: () => events.push(index),
      }))
      items.splice(5, 0, 'separator')
      const modal = ActionMenu({ visible: true, onClose: () => events.push('close'), items, header, anchor })
      const menu = nodes(modal).find(node => node.props.accessibilityRole === 'menu')
      const scroll = nodes(menu).find(node => node.type === 'ScrollView')
      assert.ok(scroll, 'a short window must allow the entire menu to scroll')
      const content = nodes(scroll)
      assert.ok(content.includes(header))
      const rows = content.filter(node => node.props.accessibilityRole === 'menuitem')
      assert.equal(rows.length, count)
      assert.equal(rows[3].props.disabled, true)
      const box = menu.props.style
      const left = box.left ?? width - box.right - box.width
      assert.ok(left >= insets.left && left + box.width <= width - insets.right)
      assert.ok(box.top >= insets.top && box.top <= anchor.top)
      assert.ok(box.maxHeight >= 48 && box.top + box.maxHeight <= height - insets.bottom)
      if (height === 844) {
        assert.equal(box.top, anchor.top)
        assert.equal(box.width, 268)
        assert.ok(box.maxHeight >= 562)
      }
      const last = rows.at(-1)
      const label = nodes(last).find(node => node.props.children === '运行中')
      assert.ok(label)
      assert.equal(label.props.numberOfLines, undefined)
      last.props.onPress()
      assert.deepEqual(events, ['close', count - 1])
      menu.props.onAccessibilityEscape()
      modal.props.onRequestClose()
      assert.deepEqual(events.slice(2), ['close', 'close'])
    }
  `
  execFileSync(process.execPath, ['--no-env-file', '--no-install', '-e', script], {
    cwd: new URL('./', import.meta.url),
  })
})
