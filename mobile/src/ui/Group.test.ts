import { execFileSync } from 'node:child_process'
import { test } from 'bun:test'

function withKit(check: string) {
  // Keep the real kit, Text and palette. Isolate native modules and hooks from other tests.
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    const jsx = (type, props) => ({ type, props })
    const runtime = { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: 'Fragment' }
    mock.module('react/jsx-runtime', () => runtime)
    mock.module('react/jsx-dev-runtime', () => runtime)
    const state = []
    const cleanups = []
    let cursor = 0
    let effects = false
    mock.module('react', () => ({
      default: {}, useMemo: fn => fn(), forwardRef: render => render,
      useState(initial) {
        const index = cursor++
        if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial
        return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value }]
      },
      useEffect(fn) { if (effects) cleanups.push(fn()) }, useLayoutEffect(fn) { fn() },
      useImperativeHandle(ref, create) { if (ref) ref(create()) },
      useRef: current => ({ current }), useCallback: fn => fn,
    }))
    const stub = (name, ...keys) => mock.module(name, () => Object.fromEntries(keys.map(key => [key, key])))
    const durations = []
    let reduceMotion = false
    const Animated = {
      View: 'Animated.View',
      Value: class {
        constructor(value) { this.value = value }
        setValue(value) { this.value = value }
        interpolate() { return this.value }
      },
      timing(value, config) {
        durations.push(config.duration)
        return { start() { value.setValue(config.toValue) }, stop() {} }
      },
    }
    mock.module('react-native', () => ({
      View: 'View', Pressable: 'Pressable', Text: 'Text', Alert: {}, ActivityIndicator: 'ActivityIndicator',
      FlatList: 'FlatList', Modal: 'Modal', Platform: { OS: 'ios' }, ScrollView: 'ScrollView', TextInput: 'TextInput',
      useWindowDimensions: () => ({ height: 800 }), Animated, Easing: { out: v => v },
      PanResponder: { create: panHandlers => ({ panHandlers }) },
      AccessibilityInfo: { isReduceMotionEnabled: async () => reduceMotion, addEventListener: () => ({ remove() {} }) },
    }))
    mock.module('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView', useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }))
    stub('expo-router', 'router')
    stub('react-native-svg', 'default', 'Circle', 'Path', 'Rect')
    stub('./KeyboardViewport', 'KeyboardViewport')
    stub('./icons', 'Icon')
    stub('./webChrome', 'simulatedPhoneChrome')
    stub('./compose/glyphs', 'Glyph')
    stub('./compose/EffortSlider', 'EffortSlider')
    stub('./ComputerUseControl', 'ComputerUseRow', 'ComputerUseConsent')
    mock.module('./theme', () => ({ useTheme: () => ({ colors: { card: 'surface', ink3: 'muted', hair: 'edge' } }) }))
    mock.module('./RuntimePicker', () => ({ RuntimeSheet: 'RuntimeSheet', useRuntimeChoice: () => ({}) }))
    mock.module('./compose/useTeamsSetting', () => ({ useTeamsSetting: () => 'on' }))

    const { Group, Switch } = require('./kit')
    const { Text } = require('./Text')
    function nodes(node) {
      if (Array.isArray(node)) return node.flatMap(nodes)
      if (!node?.props) return []
      if ([Group, Text].includes(node.type) || ['Section', 'ModeRow'].includes(node.type?.name)) {
        return nodes(node.type(node.props))
      }
      return [node, ...nodes(node.props.children)]
    }
    ${check}
  `
  execFileSync(process.execPath, ['--no-install', '--no-env-file', '-e', script], {
    cwd: new URL('./', import.meta.url),
  })
}

test('sheet dismissal follows the current lock on the backdrop, system back, accessibility escape and page header', () => {
  withKit(`
    const { Sheet, PageSheet, TextButton } = require('./kit')
    const { DetentSheet } = require('./DetentSheet')
    for (const sheet of [Sheet, PageSheet, DetentSheet]) {
      let closed = 0
      const show = (dismissable, visible = true) => {
        cursor = 0
        const modal = sheet({ visible, onClose() { closed++ }, dismissable, title: '审阅' })
        const content = nodes(modal).flatMap(node =>
          typeof node.type === 'function' && node.type !== TextButton ? nodes(node.type(node.props)) : [node])
        return {
          back: modal.props.onRequestClose,
          panel: content.find(node => node.props.accessibilityViewIsModal),
          backdrop: content.find(node => node.props.accessibilityLabel === '关闭'),
          cancel: content.find(node => node.type === TextButton && node.props.title === '取消'),
        }
      }
      const locked = show(false)
      locked.back()
      locked.panel?.props.onAccessibilityEscape?.()
      locked.cancel?.props.onPress()
      locked.backdrop?.props.onPress?.()
      assert.equal(closed, 0, sheet.name)
      assert.ok(!locked.backdrop || locked.backdrop.props.disabled && !locked.backdrop.props.accessible, sheet.name)
      if (sheet === PageSheet) assert.equal(locked.cancel.props.disabled, true)
      const hidden = show(true, false)
      hidden.back()
      assert.equal(hidden.panel.props.onAccessibilityEscape, undefined)
      assert.equal(hidden.backdrop, undefined)
      assert.equal(closed, 0)
      const open = show(true)
      open.back()
      open.panel.props.onAccessibilityEscape()
      if (sheet === PageSheet) open.cancel.props.onPress()
      else open.backdrop.props.onPress()
      assert.equal(closed, 3, sheet.name)
    }
  `)
})

test('a blocked drag settles at the current detent, including a lock during the gesture and a changed viewport', () => {
  withKit(`
    const { DetentSheet } = require('./DetentSheet')
    effects = true
    let closed = 0
    const levels = []
    const show = (dismissable, detent = 'half') => {
      cursor = 0
      const modal = DetentSheet({ visible: true, dismissable, detent, onClose() { closed++ },
        onDetentChange: next => levels.push(next), footer: '操作', children: '草稿' })
      const frame = nodes(modal).find(node => node.props.onLayout)
      const panel = frame.props.children
      const view = panel.type(panel.props)
      const grip = nodes(view).find(node => node.props.onPanResponderMove).props
      const height = view.props.style.height
      return { grip, height, resize: height => frame.props.onLayout({ nativeEvent: { layout: { height } } }) }
    }
    const { grip, height, resize } = show(true)
    const down = { dy: 620, vy: 0 }
    assert.equal(height.value, 491)
    grip.onPanResponderMove(null, down)
    assert.equal(height.value, 0)
    assert.equal(show(false).grip.onPanResponderRelease, grip.onPanResponderRelease)
    grip.onPanResponderMove(null, down)
    grip.onPanResponderRelease(null, down)
    assert.equal(closed, 0)
    assert.equal(height.value, 491)
    resize(508)
    show(false)
    grip.onPanResponderMove(null, down)
    grip.onPanResponderTerminate()
    assert.equal(height.value, 310)
    resize(800)
    show(false, 'full')
    assert.equal(height.value, 744)
    grip.onPanResponderRelease(null, down)
    assert.deepEqual(levels, ['half'])
    show(true)
    grip.onPanResponderRelease(null, down)
    assert.equal(closed, 1)
  `)
})

test('reduced motion skips sheet slides and detent animations', () => {
  withKit(`
    effects = reduceMotion = true
    const { Platform } = require('react-native')
    const { Sheet, PageSheet } = require('./kit')
    const { DetentSheet } = require('./DetentSheet')
    for (const sheet of [Sheet, PageSheet, DetentSheet]) {
      state.length = 0
      function show() {
        cursor = 0
        return sheet({ visible: true, onClose() {}, dismissable: false })
      }
      show()
      await Promise.resolve()
      const modal = show()
      assert.equal(modal.props.animationType, 'none', sheet.name)
      if (sheet === DetentSheet) {
        durations.length = 0
        const panel = nodes(modal).find(node => node.props.onLayout).props.children
        const view = panel.type(panel.props)
        const grip = nodes(view).find(node => node.props.onPanResponderMove).props
        grip.onPanResponderMove(null, { dy: 120 })
        grip.onPanResponderTerminate()
        assert.equal(view.props.style.height.value, 491)
        assert.ok(durations.every(ms => ms === 0))
      }
    }
    // Switching from slide to none mid-entry prevents react-native-web from activating Escape.
    Platform.OS = 'web'
    globalThis.window = { matchMedia: query => ({ matches: query === '(prefers-reduced-motion: reduce)' }) }
    assert.equal(Sheet({ visible: true, onClose() {} }).props.animationType, 'none')
  `)
})

test('web reduced motion can unmount when matchMedia supplies no subscription', () => {
  withKit(`
    const { Platform, AccessibilityInfo } = require('react-native')
    Platform.OS = 'web'
    globalThis.window = {}
    AccessibilityInfo.addEventListener = () => undefined
    effects = true
    assert.equal(require('./kit').useReducedMotion(), true)
    for (const cleanup of cleanups) cleanup?.()
    await Promise.resolve()
    assert.equal(state[0], true)
  `)
})

test('run and team groups preserve accessibility, scaling, and row interactions', () => {
  withKit(`
    const { RunSheet } = require('./compose/RunSheet')
    const { RunToggles } = require('./compose/RunToggles')
    const changed = []
    const sheet = nodes(RunSheet({ visible: true, lean: true, onMode: mode => changed.push(mode) }))
    const permissions = sheet.find(n => n.props.accessibilityRole === 'radiogroup')
    assert.equal(permissions.type, 'View')
    assert.equal(permissions.props.accessibilityLabel, '权限')
    assert.deepEqual(permissions.props.style[0], { backgroundColor: 'surface', borderRadius: 16, overflow: 'hidden' })
    const radios = nodes(permissions).filter(n => n.props.accessibilityRole === 'radio')
    assert.equal(radios.filter(n => n.props.accessibilityState.checked).length, 1)
    const radio = label => radios.find(n => n.props.accessibilityLabel.startsWith(label))
    assert.equal(radio('询问').props.accessibilityState.checked, true)
    assert.equal(radio('计划').props.disabled, true)
    radio('自动接受编辑').props.onPress()
    assert.deepEqual(changed, ['acceptEdits'])
    const text = (list, label) => list.find(n => n.type === 'Text' && n.props.children === label).props
    const title = text(sheet, '权限')
    assert.equal(title.accessibilityRole, 'header')
    assert.equal(title.style.fontWeight, '600')
    assert.equal(text(sheet, '询问').style.fontWeight, '500')
    const toggles = nodes(RunToggles({ visible: true, computer: {}, lean: true }))
    assert.equal(toggles.find(n => n.type === Switch).props.disabled, true)
    const hint = text(toggles, '轻量档位不支持团队')
    assert.deepEqual(hint.style, { fontSize: 13, lineHeight: 18, color: 'muted' })
    assert.equal(hint.allowFontScaling, undefined)
    assert.equal(hint.maxFontSizeMultiplier, undefined)
    const { MemberCard } = require('./activity/TeamMembers')
    const row = { name: '校对', model: 'Model', state: '等待中', tasks: [] }
    let opened = false
    const member = nodes(MemberCard({ row, onOpen: () => { opened = true } }))
    const button = member.find(n => n.props.accessibilityRole === 'button')
    assert.equal(button.props.accessibilityLabel, '校对，等待中，查看执行记录')
    button.props.onPress()
    assert.equal(opened, true)
    assert.equal(Object.assign({}, ...member[0].props.style).boxShadow, '0 0 0 1px edge')
    assert.equal(text(member, '校对').style.fontWeight, '600')
    assert.deepEqual(text(member, 'Model').style, { fontSize: 12, lineHeight: 16, color: 'muted' })
    const leader = nodes(MemberCard({ row }))
    assert.ok(leader.some(n => n.props.accessible && n.props.accessibilityLabel === '校对，等待中'))
    assert.ok(!leader.some(n => n.props.accessibilityRole === 'button'))

    const custom = Group({ style: { borderRadius: 14, marginTop: 8 }, children: 'row' })
    assert.equal(custom.props.children, 'row')
    assert.deepEqual(Object.assign({}, ...custom.props.style), {
      backgroundColor: 'surface', borderRadius: 14, overflow: 'hidden', marginTop: 8,
    })
  `)
})

test('search variants retain focus, accessible names, clearing and touch targets', () => {
  withKit(`
    const { SearchField } = require('./kit')
    const ref = { current: null }
    const calls = []
    for (const [variant, height, target] of [
      ['default', 44, 44], ['outlined', 44, 44], ['floating', 52, 52],
    ]) {
      const render = value => SearchField({
        variant, value, inputRef: ref, focused: true, placeholder: '查找', accessibilityLabel: '搜索材料',
        onFocus: () => calls.push('focus'), onBlur: () => calls.push('blur'),
        onChangeText: next => calls.push(next),
      })
      const root = render('文件')
      assert.equal(Object.assign({}, ...root.props.style).height, height)
      const frame = Object.assign({}, ...root.props.style)
      if (variant === 'outlined') assert.equal(frame.outlineWidth, 1.5)
      const input = nodes(root).find(n => n.type === 'TextInput').props
      assert.equal(input.ref, ref)
      assert.equal(input.accessibilityLabel, '搜索材料')
      assert.equal(input.returnKeyType, 'search')
      input.onFocus()
      input.onChangeText('任务')
      const clear = nodes(root).find(n => n.props.accessibilityLabel === '清除搜索')
      assert.equal(clear.props.style.width, target)
      assert.equal(clear.props.style.height, height)
      assert.ok(clear.props.style.height <= frame.height - 2 * (frame.borderWidth ?? 0))
      assert.ok((clear.props.style.marginRight ?? 0) >= 0)
      ref.current = { isFocused: () => true, focus: () => calls.push('refocus') }
      clear.props.onPress()
      input.onBlur()
      assert.deepEqual(calls.splice(0), ['focus', '任务', '', 'blur'])
      assert.ok(!nodes(render('')).some(n => n.props.accessibilityLabel === '清除搜索'))
    }
  `)
})

test('clearing a search restores the input immediately and leaves the next focus decision to its owner', () => {
  withKit(`
    const { SearchField } = require('./kit')
    for (const variant of ['default', 'outlined', 'floating']) {
      const calls = []
      const inputRef = variant === 'outlined' ? { current: null } : undefined
      const root = SearchField({
        variant, value: '文件', placeholder: '查找', inputRef,
        onChangeText(value) {
          calls.push(value)
          ref.current = { focus: () => calls.push('other field') }
        },
      })
      const ref = nodes(root).find(n => n.type === 'TextInput').props.ref
      ref.current = { isFocused: () => false, focus: () => calls.push('focus') }
      nodes(root).find(n => n.props.accessibilityLabel === '清除搜索').props.onPress()
      assert.deepEqual(calls, ['focus', ''])
    }
  `)
})

test('web search shows focus and pointer clearing avoids a blur', () => {
  withKit(`
    const { SearchField } = require('./kit')
    require('react-native').Platform.OS = 'web'
    const calls = []
    const inputRef = { current: { isFocused: () => true, focus: () => calls.push('focus') } }
    for (const variant of ['default', 'outlined', 'floating']) {
      const render = () => {
        cursor = 0
        const root = SearchField({
          variant, inputRef, value: '文件', placeholder: '查找', onChangeText: value => calls.push(value),
          onFocus: () => calls.push('in'), onBlur: () => calls.push('out'),
        })
        return {
          style: Object.assign({}, ...root.props.style),
          input: nodes(root).find(n => n.type === 'TextInput').props,
          clear: nodes(root).find(n => n.props.accessibilityLabel === '清除搜索').props,
        }
      }
      const before = render()
      before.input.onFocus()
      const active = render()
      assert.ok(active.style.outlineWidth > 0)
      active.clear.onPointerDown({ preventDefault: () => calls.push('retain') })
      active.clear.onPress()
      active.input.onBlur()
      assert.deepEqual(calls.splice(0), ['in', 'retain', '', 'out'])
      assert.deepEqual(render().style, before.style)
    }
  `)
})

test('read-only searches cannot be cleared in any variant', () => {
  withKit(`
    const { SearchField } = require('./kit')
    for (const variant of ['default', 'outlined', 'floating']) {
      const calls = []
      const root = SearchField({
        variant, value: '文件', placeholder: '查找', editable: false, onChangeText: value => calls.push(value),
        inputRef: { current: { isFocused: () => false, focus: () => calls.push('focus') } },
      })
      const clear = nodes(root).find(n => n.props.accessibilityLabel === '清除搜索').props
      assert.equal(nodes(root).find(n => n.type === 'TextInput').props.editable, false)
      clear.onPointerDown?.({ preventDefault: () => calls.push('retain') })
      clear.onPress?.()
      assert.deepEqual(calls, [])
      assert.equal(clear.disabled, true)
      assert.equal(clear.accessibilityState.disabled, true)
    }
  `)
})

test('loading and busy buttons expose one named status, while decorative spinners stay hidden', () => {
  withKit(`
    const { Loading, Button, Spinner } = require('./kit')
    for (const label of [undefined, '正在读取输出']) {
      const progress = Loading({ label }).props
      assert.equal(progress.accessibilityRole, 'progressbar')
      assert.equal(progress.accessibilityLabel, label ?? '正在加载')
      assert.equal(progress.accessibilityState.busy, true)
      assert.equal(progress['aria-busy'], true)
    }
    assert.equal(Spinner({}).props['aria-hidden'], true)
    const submitting = Button({ title: '保存', busy: true })
    assert.equal(submitting.props.accessibilityLabel, '保存')
    assert.equal(submitting.props['aria-busy'], true)
    assert.equal(nodes(submitting).find(n => n.type === 'ActivityIndicator').props['aria-hidden'], true)
  `)
})

test('switch honors reduce motion, checked state and disabled input', () => {
  withKit(`
    effects = reduceMotion = true
    const changes = []
    const render = (value, disabled) => {
      cursor = 0
      return Switch({ label: '启用勿扰时段', value, disabled, onValueChange: v => changes.push(v) }).props
    }
    render(false, false).onPress()
    await Promise.resolve()
    durations.length = 0
    const off = render(true, true)
    assert.equal(off.accessibilityRole, 'switch')
    assert.deepEqual(off.accessibilityState, { checked: true, disabled: true })
    assert.ok(durations.every(ms => ms === 0))
    off.onPress?.()
    assert.deepEqual(changes, [true])
  `)
})

test('kit controls keep editable state, layout, and button callbacks', () => {
  withKit(`
    const { Button, FieldRow, Input, TextButton, IconButton } = require('./kit')
    let value = ''
    const field = Input({ editable: false, keyboardType: 'number-pad', style: { width: 72 },
      onChangeText: text => { value = text } })
    assert.equal(field.props.editable, false)
    assert.equal(field.props.keyboardType, 'number-pad')
    assert.equal(Object.assign({}, ...field.props.style).width, 72)
    field.props.onChangeText('15')
    assert.equal(value, '15')
    const editor = Input({ variant: 'card', multiline: true })
    assert.equal(Object.assign({}, ...editor.props.style).lineHeight, 23)
    for (const compact of [true, false]) {
      const row = FieldRow({ compact, label: '名称', accessibilityLabel: '名称（可选）' })
      const input = nodes(row).find(n => n.type === 'TextInput')
      assert.equal(input.props.accessibilityLabel, '名称（可选）')
      assert.equal(Object.assign({}, ...input.props.style).fontSize, compact ? 15 : 16)
    }
    for (const [size, height] of [['sm', 34], ['md', 44], ['lg', 50], ['xl', 52]]) {
      const primary = Button({ title: '提交', size, disabled: true })
      assert.equal(primary.props.accessibilityLabel, '提交')
      assert.equal(primary.props.accessibilityState.disabled, true)
      assert.equal(Object.assign({}, ...primary.props.style({ pressed: false })).height, height)
    }
    const cancel = TextButton({ title: '取消', accessibilityLabel: '取消搜索', onPress: () => { value = '' } })
    assert.equal(cancel.props.accessibilityLabel, '取消搜索')
    cancel.props.onPress()
    assert.equal(value, '')
    const close = IconButton({ label: '关闭', icon: 'x', size: 32, hitSlop: 8 })
    assert.equal(close.props.hitSlop, 8)
    assert.equal(Object.assign({}, ...close.props.style({ pressed: false })).width, 32)
  `)
})
