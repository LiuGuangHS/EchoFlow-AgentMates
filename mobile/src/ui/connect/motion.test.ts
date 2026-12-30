import { execFileSync } from 'node:child_process'
import { test } from 'bun:test'

// Keep both motion and kit real. Isolate the React Native adapters from other suites.
function withMotion(scenario: string) {
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    const React = require('react')
    const cleanups = [], updates = []
    mock.module('react', () => ({
      ...React, default: React,
      useEffect(run) { cleanups.push(run()) },
      useState(initial) {
        return [typeof initial === 'function' ? initial() : initial, value => updates.push(value)]
      },
    }))
    const Platform = { OS: 'web' }
    const AccessibilityInfo = {
      isReduceMotionEnabled: async () => true,
      addEventListener: () => undefined,
    }
    const Animated = {
      View: 'Animated.View', Value: class {},
      timing: () => assert.fail('reduced motion should not start an animation'),
    }
    mock.module('react-native', () => ({
      Platform, AccessibilityInfo, Animated, Keyboard: {}, Easing: { inOut: value => value, out: value => value },
      ...Object.fromEntries([
        'View', 'Text', 'TextInput', 'Pressable', 'ScrollView', 'Modal',
        'ActivityIndicator', 'FlatList', 'useWindowDimensions',
      ].map(name => [name, name])),
    }))
    mock.module('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView', useSafeAreaInsets: () => ({}) }))
    mock.module('react-native-svg', () => ({ default: 'Svg', Circle: 'Circle', Path: 'Path', Rect: 'Rect' }))
    mock.module('expo-router', () => ({ router: {} }))
    mock.module('../theme', () => ({ useTheme: () => ({ colors: {} }) }))
    mock.module('../webChrome', () => ({ simulatedPhoneChrome: false }))
    mock.module('../KeyboardViewport', () => ({ KeyboardViewport: 'KeyboardViewport' }))
    mock.module('../icons', () => ({ Icon: 'Icon' }))
    globalThis.window = {}
    const motion = require('./motion')
    const unmount = () => cleanups.splice(0).forEach(cleanup => cleanup?.())
    ${scenario}
  `
  execFileSync(process.execPath, ['--no-env-file', '--no-install', '-e', script], {
    cwd: new URL('./', import.meta.url),
  })
}

test('web without matchMedia cleans up an absent subscription and ignores a late motion result', () => {
  withMotion(`
    const reduced = motion.useReducedMotion()
    unmount()
    await Promise.resolve()
    assert.deepEqual(updates, [])
    assert.equal(reduced, true)
    assert.equal(motion.useReducedMotion, require('../kit').useReducedMotion)
    assert.equal(motion.ScanLine().props.style.transform[0].translateY, 106)
    assert.equal(motion.PulseRing({ color: 'red' }), null)
    unmount()
  `)
})

test('native reduced motion keeps listening until unmount and releases the original subscription once', () => {
  withMotion(`
    Platform.OS = 'ios'
    let change, removed = 0
    AccessibilityInfo.addEventListener = (name, listener) => {
      assert.equal(name, 'reduceMotionChanged')
      change = listener
      return { remove() { removed++ } }
    }
    assert.equal(motion.useReducedMotion(), false)
    await Promise.resolve()
    change(false)
    assert.deepEqual(updates, [true, false])
    assert.equal(removed, 0)
    unmount()
    assert.equal(removed, 1)
  `)
})
