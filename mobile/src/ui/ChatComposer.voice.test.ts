import { execFileSync } from 'node:child_process'
import { test } from 'bun:test'
import { phoneScreen } from './test/phoneScreen'

test('the actual composer wires microphone, recording controls, transcript feedback and queued sending', () => {
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    const React = require(${JSON.stringify(import.meta.resolve('react'))})
    let blurred = 0, dismissed = 0, started = 0, stopped = 0, sent = 0, cancelled = 0, inserted = 0, settings = 0
    mock.module(${JSON.stringify(import.meta.resolve('react'))}, () => ({
      ...React, default: React,
      useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
      useEffect: () => {}, useRef: current => ({ current: current ?? { blur: () => blurred++, focus: () => {} } }),
    }))
    mock.module(${JSON.stringify(import.meta.resolve('react-native'))}, () => ({
      Image: 'Image', Keyboard: { dismiss: () => dismissed++ }, Linking: { openSettings: async () => settings++ },
      Platform: { OS: 'ios' }, Pressable: 'Pressable', ScrollView: 'ScrollView', TextInput: 'TextInput', View: 'View',
    }))
    mock.module(${JSON.stringify(import.meta.resolve('react-native-safe-area-context'))}, () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 34 }) }))
    mock.module(${JSON.stringify(import.meta.resolve('expo-linear-gradient'))}, () => ({ LinearGradient: 'LinearGradient' }))
    mock.module(${JSON.stringify(import.meta.resolve('./Text'))}, () => ({ Text: 'Text' }))
    mock.module(${JSON.stringify(import.meta.resolve('./kit'))}, () => ({
      Button: 'Button', TextButton: 'Pressable', Callout: 'Callout', Card: 'Card', Sheet: 'Sheet',
      Icon: 'Icon', Input: 'TextInput', Mono: 'Mono', Spinner: 'Spinner', useColors: () => ({}),
    }))
    mock.module(${JSON.stringify(import.meta.resolve('./theme'))}, () => ({ errorText: String }))
    mock.module(${JSON.stringify(import.meta.resolve('./chatMaterials'))}, () => ({ pickChatMaterial: async () => [] }))
    mock.module(${JSON.stringify(import.meta.resolve('./compose/BringSheet'))}, () => ({ BringSheet: 'BringSheet' }))
    mock.module(${JSON.stringify(import.meta.resolve('./compose/glyphs'))}, () => ({ Glyph: 'Glyph' }))
    mock.module(${JSON.stringify(import.meta.resolve('./chat/ImagePreview'))}, () => ({ ImagePreview: 'ImagePreview' }))
    let voice = {
      phase: 'idle', live: false, startedAt: Date.now(), limitSeconds: 120, sendRequested: false, issue: null, pendingText: null,
      getLevel: () => 0.4, start: () => started++, stop: () => stopped++, stopAndSend: () => sent++, cancel: () => cancelled++,
      edited: () => {}, insertPending: () => inserted++, dismissPending: () => assert.fail('lost transcript'),
      dismissIssue: () => { voice.issue = null },
    }
    let options
    mock.module(${JSON.stringify(import.meta.resolve('../core/useVoiceDictation'))}, () => ({ useVoiceDictation: input => { options = input; return voice } }))
    const { ChatComposer } = require(${JSON.stringify(import.meta.resolve('./ChatComposer'))})
    const props = {
      client: { host: { id: 'phone-fixture' } }, sessionId: 'fixture-chat',
      draft: '原来的草稿', onDraft: () => {}, references: [], onReferences: () => {}, attachments: [], onAttachments: () => {},
      team: false, onTeam: () => {}, computer: { enabled: false }, lean: false, empty: false, busy: false, disabled: false,
      run: { label: '测试模型', risk: 'normal' }, onOpenRun: () => {}, onSend: () => {}, onError: () => {},
    }
    const flatten = node => {
      if (Array.isArray(node)) return node.flatMap(flatten)
      if (!node || typeof node !== 'object') return []
      if (typeof node.type === 'function') return flatten(node.type(node.props))
      return [node, ...flatten(node.props?.children)]
    }
    const render = () => flatten(ChatComposer(props))
    const button = (nodes, label) => nodes.find(node => node.type === 'Pressable' && node.props.accessibilityLabel === label)
    let nodes = render()
    assert.equal(button(nodes, '语音输入').props.disabled, false)
    button(nodes, '语音输入').props.onPress()
    assert.deepEqual([blurred, dismissed, started], [1, 1, 1])
    assert.ok(options.contextKey.includes('phone-fixture:fixture-chat'))
    voice = { ...voice, phase: 'recording', live: true }
    nodes = render()
    assert.equal(button(nodes, '语音输入'), undefined)
    assert.equal(nodes.some(node => node.props?.accessibilityLabel?.startsWith('运行方式：')), false)
    assert.equal(nodes.find(node => node.type === 'TextInput').props.editable, false)
    assert.equal(nodes.find(node => node.type === 'TextInput').props.value, '原来的草稿')
    // Recording owns the composer: an empty, disabled editor used to take up
    // space while the waveform was squeezed between three toolbar buttons.
    assert.equal(nodes.find(node => node.type === 'TextInput').props.style.display, 'none')
    const panel = nodes.find(node => node.props?.testID === 'voice-recording-panel')
    assert.ok(panel, 'recording has its own full-width surface')
    assert.notEqual(panel.props.style.flexDirection, 'row', 'the trace and actions must not share one narrow row')
    assert.ok(nodes.some(node => node.type === 'Text' && node.props.children === '正在聆听'))
    button(nodes, '停止录音并转成文字').props.onPress()
    button(nodes, '转写后发送').props.onPress()
    button(nodes, '取消语音输入').props.onPress()
    assert.deepEqual([stopped, sent, cancelled], [1, 1, 1])
    props.busy = true
    props.queueing = true
    nodes = render()
    assert.equal(button(nodes, '转写后发送').props.disabled, false, 'a running model permits a dictated queued message')
    voice = { ...voice, phase: 'transcribing' }
    nodes = render()
    assert.equal(button(nodes, '停止录音并转成文字').props.disabled, true)
    assert.equal(button(nodes, '取消语音输入').props.disabled, undefined)
    voice = { ...voice, sendRequested: true }
    assert.equal(button(render(), '转写后发送').props.disabled, true)
    voice = { ...voice, phase: 'idle', live: false, pendingText: '待插入的识别文字', issue: { code: 'permission', message: '请允许麦克风' } }
    nodes = render()
    assert.notEqual(nodes.find(node => node.type === 'TextInput').props.style.display, 'none')
    assert.equal(nodes.find(node => node.type === 'TextInput').props.value, '原来的草稿')
    assert.ok(nodes.some(node => node.type === 'Text' && node.props.children === '待插入的识别文字'))
    button(nodes, '插入转写文字').props.onPress()
    assert.equal(inserted, 1)
    await button(nodes, '打开麦克风权限设置').props.onPress()
    assert.equal(settings, 1)
    const close = button(nodes, '关闭语音提示').props
    assert.equal(close.accessibilityRole, 'button')
    assert.ok(close.style?.width >= 44 && close.style?.height >= 44, 'close has its own touch target')
    assert.equal(close.hitSlop ?? 0, 0)
    close.onPress()
    assert.equal(button(render(), '关闭语音提示'), undefined)
    assert.equal(voice.pendingText, '待插入的识别文字')
    assert.deepEqual([started, inserted, sent, settings], [1, 1, 1, 1])
    props.disabled = true
    nodes = render()
    assert.equal(button(nodes, '插入转写文字').props.disabled, true)
    assert.equal(button(nodes, '语音输入').props.disabled, true)
  `
  try {
    execFileSync(process.execPath, ['--no-env-file', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    throw new Error(String((error as { stderr?: Buffer }).stderr || error))
  }
})

test('web composer restores keyboard focus on removal and voice dismissal without stealing it from another control', () => {
  phoneScreen(`
    mock.module('react-native', () => ({
      Image: 'Image', Keyboard: {}, Linking: {}, Platform: { OS: 'web' },
      Pressable: 'Pressable', ScrollView: 'ScrollView', TextInput: 'TextInput', View: 'View',
    }))
    mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 12 }) }))
    stub('expo-linear-gradient', 'LinearGradient')
    stub('./src/ui/chatMaterials', 'pickChatMaterial')
    stub('./src/ui/compose/BringSheet', 'BringSheet')
    stub('./src/ui/compose/glyphs', 'Glyph')
    stub('./src/ui/compose/DraftTools', 'DraftTools')
    stub('./src/ui/compose/MaterialActions', 'MaterialActions')
    stub('./src/ui/chat/ImagePreview', 'ImagePreview')
    const voice = { live: false, pendingText: null, issue: { code: 'error', message: '语音不可用' },
      dismissIssue: () => { voice.issue = null }, start: () => assert.fail('unexpected recording') }
    mock.module('./src/core/useVoiceDictation', () => ({ useVoiceDictation: () => voice }))
    const { ChatComposer } = require('./src/ui/ChatComposer')
    globalThis.HTMLElement = class {
      isConnected = true
      focus() { document.activeElement = this }
      closest() { return null }
    }
    globalThis.document = { body: new HTMLElement() }
    const image = id => ({ id, name: '同名.png', type: 'image', data: 'AA==' })
    const props = {
      client: { host: { id: 'fixture' } }, draft: '保留草稿', references: [], attachments: [image('a'), image('b')],
      computer: {}, run: { label: '模型', risk: 'normal' }, onAttachments: next => { props.attachments = next },
      onSend: () => assert.fail('unexpected send'), onDraft: () => assert.fail('unexpected draft change'),
    }
    const page = screen(ChatComposer)
    const flatten = node => {
      if (Array.isArray(node)) return node.flatMap(flatten)
      if (!node || typeof node !== 'object') return []
      if (typeof node.type === 'function') return flatten(node.type(node.props))
      return [node.props, ...flatten(node.props.children)]
    }
    const controls = () => flatten(page.render(props))
    const mount = control => {
      const node = new HTMLElement()
      if (typeof control.ref === 'function') control.ref(node)
      else if (control.ref) control.ref.current = node
      return node
    }
    const activate = async (control, detail = 0, nextFocus = document.body) => {
      const trigger = mount(control)
      trigger.focus()
      control.onPress({ currentTarget: trigger, target: trigger, detail })
      trigger.isConnected = false
      nextFocus.focus()
      page.render(props)
      await tick()
      return document.activeElement
    }
    const first = controls()
    const mic = mount(first.find(c => c.accessibilityLabel === '语音输入'))
    assert.equal(await activate(first.find(c => c.accessibilityLabel === '关闭语音提示')), mic)
    assert.equal(voice.issue, null)
    props.disabled = true
    voice.issue = { code: 'error', message: '语音不可用' }
    assert.equal(await activate(controls().find(c => c.accessibilityLabel === '关闭语音提示')), document.body)
    props.disabled = false
    const preview = mount(first.filter(c => c.accessibilityLabel === '预览 同名.png')[1])
    const remove = () => controls().find(c => c.accessibilityLabel === '移除 同名.png')
    assert.equal(await activate(remove()), preview)
    assert.deepEqual(props.attachments.map(item => item.id), ['b'])
    const editor = mount(controls().find(c => c.accessibilityLabel === '新任务内容'))
    assert.equal(await activate(remove()), editor)
    props.attachments = [image('c')]
    assert.equal(await activate(remove(), 1), document.body, 'a tap must not open the keyboard')
    props.attachments = [image('d')]
    assert.equal(await activate(remove(), 0, mic), mic)
    props.attachments = [image('e')]
    props.onAttachments = next => { props.attachments = next; props.sessionId = 'other' }
    assert.equal(await activate(remove()), document.body, 'do not focus another draft')
    assert.deepEqual(props.attachments, [])
    page.dispose()
  `)
})
