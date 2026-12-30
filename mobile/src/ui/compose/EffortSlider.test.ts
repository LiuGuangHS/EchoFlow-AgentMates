import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'bun:test'

// Isolated native substitutes exercise the real component, responder callbacks,
// and Animated graph without leaking module mocks into other mobile suites.
function runSliderCase(modulePath: string, exportName: string, body: string) {
  const dir = mkdtempSync(join(tmpdir(), 'mobile-effort-slider-'))
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    const React = await import(${JSON.stringify(import.meta.resolve('react'))})
    let cursor = 0, dirty = false
    const slots = []
    let effects = []
    const same = (a, b) => a && b && a.length === b.length && a.every((item, index) => Object.is(item, b[index]))
    const useState = initial => {
      const id = cursor++
      if (!(id in slots)) slots[id] = typeof initial === 'function' ? initial() : initial
      return [slots[id], next => {
        const value = typeof next === 'function' ? next(slots[id]) : next
        if (!Object.is(value, slots[id])) { slots[id] = value; dirty = true }
      }]
    }
    const useEffect = (effect, deps) => {
      const id = cursor++
      if (!slots[id] || !same(slots[id].deps, deps)) effects.push(() => {
        slots[id]?.cleanup?.()
        slots[id] = { deps, cleanup: effect() }
      })
    }
    mock.module(${JSON.stringify(import.meta.resolve('react'))}, () => ({
      ...React, default: React, useState, useEffect, useLayoutEffect: useEffect,
      useRef: initial => useState(() => ({ current: initial }))[0],
      useMemo: (make, deps) => {
        const id = cursor++
        if (!slots[id] || !same(slots[id].deps, deps)) slots[id] = { deps, value: make() }
        return slots[id].value
      },
      useCallback: callback => callback,
    }))
    const calls = []
    let animations = []
    const read = value => typeof value === 'number' ? value : value?.read?.() ?? value
    class Value {
      constructor(value) { this.value = value }
      read() { return this.value }
      setValue(value) { calls.push({ kind: 'set', node: this, from: this.value, to: value }); this.value = value }
      stopAnimation(callback) {
        animations = animations.filter(item => item.node !== this)
        callback?.(this.value)
      }
      interpolate({ inputRange, outputRange }) {
        return { read: () => {
          const fraction = (this.value - inputRange[0]) / (inputRange[inputRange.length - 1] - inputRange[0])
          return outputRange[0] + fraction * (outputRange[outputRange.length - 1] - outputRange[0])
        } }
      }
    }
    const animate = kind => (node, config) => ({
      start(callback) {
        calls.push({ kind, node, from: read(node), to: read(config.toValue) })
        animations.push({ node, target: read(config.toValue), callback })
      },
      stop() { animations = animations.filter(item => item.node !== node) },
    })
    mock.module(${JSON.stringify(import.meta.resolve('react-native'))}, () => ({
      View: 'View', Platform: { OS: 'ios' }, PanResponder: { create: config => ({ panHandlers: config }) },
      Animated: {
        Value, View: 'AnimatedView', spring: animate('spring'), timing: animate('timing'),
        add: (a, b) => ({ read: () => read(a) + read(b) }),
        subtract: (a, b) => ({ read: () => read(a) - read(b) }),
      },
    }))
    mock.module(${JSON.stringify(import.meta.resolve('expo-linear-gradient'))}, () => ({ LinearGradient: 'Gradient' }))
    mock.module(${JSON.stringify(import.meta.resolve('../Text'))}, () => ({ Text: 'Text' }))
    let reduced = false
    mock.module(${JSON.stringify(import.meta.resolve('../kit'))}, () => ({
      useReducedMotion: () => reduced,
      useColors: () => ({ ink: '#222222', fill: '#eeeeee', chevron: '#aaaaaa', btnInk: '#ffffff', card: '#ffffff' }),
    }))
    const Component = (await import(${JSON.stringify(modulePath)}))[${JSON.stringify(exportName)}]
    const options = [
      { value: 'minimal', label: '最少' }, { value: 'low', label: '低' },
      { value: 'medium', label: '中' }, { value: 'high', label: '高' }, { value: 'max', label: '最高' },
    ]
    const changes = []
    let props = { label: '思考强度', options, value: 'medium', disabled: false, onChange: value => changes.push(value) }
    let tree
    const render = () => {
      for (let attempt = 0; attempt < 20; attempt++) {
        cursor = 0; dirty = false; effects = []
        tree = Component(props)
        if (dirty) continue
        const pending = effects; effects = []
        pending.forEach(effect => effect())
        if (!dirty) return tree
      }
      throw new Error('component did not settle')
    }
    const update = patch => { props = { ...props, ...patch }; return render() }
    const walk = (node, parents = []) => {
      if (Array.isArray(node)) return node.flatMap(child => walk(child, parents))
      if (!node || typeof node !== 'object') return []
      return [{ node, parents }, ...walk(node.props?.children, [...parents, node])]
    }
    const all = () => walk(tree)
    const style = node => Object.assign({}, ...[node?.props?.style].flat(Infinity).filter(Boolean))
    const control = () => all().find(({ node }) => node.props.accessibilityRole === 'adjustable').node
    const thumb = () => all().find(({ node }) => node.type === 'AnimatedView' && style(node).transform)?.node
    const thumbCenter = () => {
      const appearance = style(thumb())
      return (appearance.left ?? 0) + read(appearance.transform[0].translateX) + read(appearance.width) / 2
    }
    const fillRight = () => {
      const gradient = all().find(({ node }) => node.type === 'Gradient')
      assert.ok(gradient, 'a selected effort should have an active fill')
      const clip = gradient.parents.findLast(node => style(node).overflow === 'hidden' && style(node).width !== undefined)
      assert.ok(clip, 'the gradient must be clipped to an animated width, not paint the full track')
      const appearance = style(clip)
      return (appearance.left ?? 0) + read(appearance.width)
    }
    const finish = () => {
      const pending = animations; animations = []
      pending.forEach(item => { item.node.value = item.target; item.callback?.({ finished: true }) })
    }
    const event = (x, y = 0, count = 1) => {
      const point = { locationX: x, locationY: 22 + y, pageX: x + 24, pageY: y + 360 }
      return { nativeEvent: { ...point, touches: Array(count).fill(point), changedTouches: [point] } }
    }
    const state = (dx, dy = 0) => ({ dx, dy, vx: 0, vy: 0 })
    // A grant resets RN's dx/dy, and a tap may end without ever being granted.
    let origin, grant
    const down = x => {
      origin = x
      grant = null
      const view = control().props
      const e = event(x)
      if (view.onStartShouldSetPanResponder(e, state(0))) {
        grant = state(0)
        view.onPanResponderGrant(e, grant)
      }
      view.onTouchStart?.(e)
      return !!grant
    }
    const move = (dx, dy = 0) => {
      const view = control().props
      const e = event(origin + dx, dy)
      if (grant) view.onPanResponderMove(e, state(dx - grant.dx, dy - grant.dy))
      else if (view.onMoveShouldSetPanResponder(e, state(dx, dy))) {
        grant = state(dx, dy)
        view.onPanResponderGrant(e, state(0))
      }
      view.onTouchMove?.(e)
      return !!grant
    }
    const up = (dx = 0, dy = 0, touchFirst = false) => {
      const view = control().props
      const e = event(origin + dx, dy, 0)
      if (touchFirst) view.onTouchEnd?.(e)
      if (grant) view.onPanResponderRelease(e, state(dx - grant.dx, dy - grant.dy))
      if (!touchFirst) view.onTouchEnd?.(e)
    }
    const position = (index, count = props.options.length) => 22 + index * (340 - 44) / Math.max(1, count - 1)
    const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 0.01, message + ': ' + actual + ' !== ' + expected)
    const mount = patch => {
      update(patch ?? {})
      control().props.onLayout({ nativeEvent: { layout: { width: 340 } } })
      render(); finish(); calls.length = 0
    }
    ${body}
  `
  try {
    const path = join(dir, 'slider.ts')
    writeFileSync(path, script)
    execFileSync(process.execPath, ['--no-env-file', '--no-install', path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

for (const [path, name] of [
  ['./EffortSlider', 'EffortSlider'],
  ['../computer/EffortTrack', 'EffortTrack'],
]) {
  const modulePath = import.meta.resolve(path)
  describe(name, () => {
    test('vertical scroll never captures the touch or selects the stop under the finger', () => {
      runSliderCase(modulePath, name, `
        mount()
        const captured = [down(position(4)), move(0, -90)]
        up(0, -90)
        assert.deepEqual({ captured, changes }, { captured: [false, false], changes: [] })
        close(thumbCenter(), position(2), 'vertical swipe keeps the original stop')
        down(position(4))
        move(2, 24)
        assert.equal(move(-90, 1), false, 'a scroll cannot turn back into a slider drag')
        up()
        down(position(4))
        up(0, 60)
        assert.deepEqual(changes, [], 'a scroll may end near its start or skip a move event')
      `)
    })

    test('diagonal input cancels before or after capture even if the finger turns back', () => {
      runSliderCase(modulePath, name, `
        mount()
        down(position(1))
        assert.equal(move(36, -24), false)
        up(36, -24)
        down(position(2))
        assert.equal(move(12, 0), false)
        assert.equal(move(76, 4), true)
        close(thumbCenter(), position(2) + 76, 'drag follows the finger')
        move(80, 75)
        assert.equal(control().props.onPanResponderTerminationRequest(), true)
        move(135, 2)
        up(135, 2)
        render(); finish()
        close(thumbCenter(), position(2), 'cancelled drag snaps back')
        down(position(2))
        move(80)
        up(82, -90)
        assert.deepEqual(changes, [])
      `)
    })

    test('cancel, rejection and re-enabling cannot revive a pending tap or an interrupted drag', () => {
      runSliderCase(modulePath, name, `
        mount()
        down(position(2))
        move(80)
        update({ disabled: true })
        update({ disabled: false })
        up(80)
        down(position(4))
        update({ disabled: true })
        update({ disabled: false })
        up()
        down(position(1))
        control().props.onTouchCancel?.(event(position(1)))
        up()
        down(position(2))
        move(80)
        control().props.onPanResponderTerminate(event(position(3)), state(0))
        up(80)
        down(position(2))
        move(80)
        control().props.onPanResponderReject?.(event(position(3)), state(0))
        up(80)
        render(); finish()
        assert.deepEqual(changes, [])
        close(thumbCenter(), position(2), 'each cancellation restores the selected stop')
        down(position(1))
        up()
        up()
        assert.deepEqual(changes, ['low'], 'the next tap still works exactly once')
      `)
    })

    test('unmount discards the active drag before a late release', () => {
      runSliderCase(modulePath, name, `
        mount()
        down(position(1))
        move(156)
        for (const slot of slots) slot?.cleanup?.()
        up(156)
        assert.deepEqual(changes, [])
      `)
    })

    test('an extra finger or changed stops invalidate the old drag', () => {
      runSliderCase(modulePath, name, `
        mount()
        down(position(2))
        move(76)
        control().props.onPanResponderStart?.(event(position(1), 0, 2), state(0))
        up(76)
        down(position(2))
        move(76)
        update({ options: options.slice(0, 4) })
        up(76)
        assert.deepEqual(changes, [])
        finish()
        close(thumbCenter(), position(2), 'new geometry uses the original selection')
      `)
    })

    test('web taps, mouse clicks and keyboard adjustments expose the current accessible value', () => {
      runSliderCase(modulePath, name, `
        const { Platform } = await import(${JSON.stringify(import.meta.resolve('react-native'))})
        Platform.OS = 'web'
        mount()
        down(position(4))
        control().props.onTouchEnd?.({ nativeEvent: { changedTouches: [{ pageX: position(4) + 24, pageY: 360 }], touches: [] } })
        assert.deepEqual(changes, ['max'])
        update({ value: 'max' })
        down(position(1))
        control().props.onPointerUp?.({ nativeEvent: { pointerType: 'mouse', pageX: position(1) + 24, pageY: 360 } })
        assert.deepEqual(changes, ['max', 'low'])
        update({ value: 'low' })
        const view = control().props
        assert.equal(view['aria-valuetext'], '低')
        assert.equal(view.tabIndex, 0)
        let prevented = 0
        const keyDown = key => control().props.onKeyDown({ nativeEvent: { key }, preventDefault() { prevented++ } })
        keyDown('ArrowRight')
        update({ value: 'medium' })
        keyDown('ArrowDown')
        keyDown('Tab')
        update({ disabled: true })
        keyDown('ArrowUp')
        assert.equal(prevented, 2)
        assert.deepEqual(changes, ['max', 'low', 'medium', 'low'])
        update({ disabled: false })
        down(position(2))
        move(-48)
        // RN Web's responder can omit the top-level pageX at the left edge.
        const edge = event(-24, 0, 0)
        delete edge.nativeEvent.pageX
        control().props.onPanResponderRelease(edge, state(-146))
        assert.equal(changes.at(-1), 'minimal')
      `)
    })

    test('screen reader steps use current bounds and reduced motion skips the snap animation', () => {
      runSliderCase(modulePath, name, `
        reduced = true
        mount()
        const act = actionName => control().props.onAccessibilityAction({ nativeEvent: { actionName } })
        assert.deepEqual(control().props.accessibilityActions.map(item => item.name), ['increment', 'decrement'])
        assert.equal(control().props.accessibilityValue.text, '中')
        act('increment')
        update({ value: changes.at(-1) })
        assert.equal(control().props.accessibilityValue.text, '高')
        close(thumbCenter(), position(3), 'reduced motion places the thumb immediately')
        act('decrement')
        update({ value: 'minimal' })
        act('decrement')
        update({ value: 'max' })
        act('increment')
        down(position(4))
        up()
        update({ disabled: true })
        act('decrement')
        assert.equal(control().props.accessibilityState.disabled, true)
        assert.deepEqual(changes, ['high', 'medium'])
        assert.equal(animations.length, 0)
      `)
    })

    test('middle effort fills only through the thumb and leaves later stops inactive', () => {
      runSliderCase(modulePath, name, `
        mount()
        close(thumbCenter(), position(2), 'middle thumb position')
        const edge = fillRight()
        assert.ok(edge >= thumbCenter() && edge <= thumbCenter() + 22, 'active fill should end underneath the thumb')
        assert.ok(edge < position(3), 'higher effort stops must remain outside the active fill')
        update({ value: '' })
        assert.equal(thumb(), undefined, 'default effort has no selected thumb')
        assert.equal(all().some(({ node }) => node.type === 'Gradient'), false, 'default effort must not show a fully active gradient')
      `)
    })

    test('tapping a distant stop animates from the old position without jumping on touch down', () => {
      runSliderCase(modulePath, name, `
        mount({ value: 'low' })
        const previous = thumbCenter(), target = position(4)
        down(target)
        render()
        close(thumbCenter(), previous, 'touch down must preserve the animation start position')
        assert.equal(calls.some(call => call.kind === 'set' && call.to !== previous), false, 'touch down must not setValue at the tapped stop')
        assert.deepEqual(changes, [], 'touch down must not save effort')
        move(2)
        render()
        close(thumbCenter(), previous, 'small tap jitter must not turn into a jumping drag')
        up(2)
        assert.deepEqual(changes, ['max'])
        update({ value: changes[0] })
        assert.ok(calls.some(call => call.kind !== 'set' && call.from === previous && call.to === target), 'tap should animate from the previous stop to the new stop')
        finish()
        close(thumbCenter(), target, 'tap animation destination')
      `)
    })

    test('dragging follows the finger and submits once on release before snapping', () => {
      runSliderCase(modulePath, name, `
        mount({ value: 'low' })
        const start = thumbCenter(), initialFill = fillRight(), distance = 63
        down(start)
        move(18, 2)
        close(thumbCenter(), start + 18, 'the first horizontal movement must not be lost on grant')
        update({ options: options.map(option => ({ ...option })) })
        move(distance)
        render()
        close(thumbCenter(), start + distance, 'drag must follow the finger')
        close(fillRight() - initialFill, distance, 'fill must travel with the thumb during drag')
        assert.ok(fillRight() <= thumbCenter() + 22, 'drag fill must stay underneath the thumb')
        assert.deepEqual(changes, [], 'dragging must not repeatedly save effort')
        up(distance, 0, true)
        assert.deepEqual(changes, ['medium'])
        update({ value: changes[0] })
        assert.ok(calls.some(call => call.kind !== 'set' && call.from === start + distance && call.to === position(2)), 'release should animate the final snap')
        finish()
        close(thumbCenter(), position(2), 'drag snap destination')
      `)
    })

    test('cancelling a drag restores the selected stop without saving', () => {
      runSliderCase(modulePath, name, `
        mount()
        const start = thumbCenter()
        down(start)
        move(60)
        control().props.onPanResponderTerminate(event(start + 60), state(60))
        render()
        assert.deepEqual(changes, [])
        assert.ok(calls.some(call => call.kind !== 'set' && call.from === start + 60 && call.to === start), 'cancel should animate back to the saved effort')
        finish()
        close(thumbCenter(), start, 'cancel destination')
      `)
    })

    test('disabled controls reject touches and accessibility changes, including an active drag', () => {
      runSliderCase(modulePath, name, `
        mount({ disabled: true })
        assert.equal(control().props.onStartShouldSetPanResponder(), false)
        assert.equal(control().props.onMoveShouldSetPanResponder(), false)
        assert.equal(down(position(4)), false)
        assert.equal(move(-80), false)
        up(-80)
        control().props.onAccessibilityAction({ nativeEvent: { actionName: 'increment' } })
        assert.deepEqual(changes, [])
        update({ disabled: false })
        const start = thumbCenter()
        down(start)
        move(100)
        update({ disabled: true })
        up(100)
        render(); finish()
        assert.deepEqual(changes, [], 'becoming disabled must cancel an in-progress gesture')
        close(thumbCenter(), start, 'disabled drag should restore selected effort')
      `)
    })

    test('changing option count repositions an unchanged index and empty options cannot start gestures', () => {
      runSliderCase(modulePath, name, `
        mount({ value: 'low' })
        close(thumbCenter(), position(1), 'five-stop position')
        update({ options: options.slice(0, 3) }); finish()
        close(thumbCenter(), position(1, 3), 'three-stop position must update even when selection index is unchanged')
        assert.ok(fillRight() < position(2, 3), 'fill must use the new stop geometry')
        assert.deepEqual(changes, [], 'layout changes must not save an effort')
        update({ options: [] })
        assert.equal(control().props.onStartShouldSetPanResponder(), false, 'empty options cannot start a gesture')
        assert.equal(control().props.onMoveShouldSetPanResponder(), false)
        assert.equal(down(140), false, 'empty options cannot start a gesture')
        assert.equal(move(100), false)
        up(100)
        control().props.onAccessibilityAction({ nativeEvent: { actionName: 'increment' } })
        assert.deepEqual(changes, [])
      `)
    })
  })
}
