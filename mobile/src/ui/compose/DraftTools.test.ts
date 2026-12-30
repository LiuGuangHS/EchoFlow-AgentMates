import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

test('reconnecting the composer only optimizes again after a new tap', () => {
  phoneScreen(`
    mock.module('react-native', () => ({
      Platform: { OS: 'android' }, Keyboard: { addListener: () => ({ remove() {} }) },
      Image: 'Image', Pressable: 'Pressable', ScrollView: 'ScrollView', TextInput: 'TextInput', View: 'View',
    }))
    mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
    mock.module('./src/core/useVoiceDictation', () => ({ useVoiceDictation: () => ({ live: false }) }))
    stub('expo-linear-gradient', 'LinearGradient')
    stub('./src/ui/chatMaterials', 'pickChatMaterial')
    stub('./src/ui/chat/ImagePreview', 'ImagePreview')
    stub('./src/ui/compose/BringSheet', 'BringSheet')
    stub('./src/ui/compose/VoiceInput', 'VoiceFeedback', 'VoiceRecordingBar', 'VoiceMicrophone')
    stub('./src/ui/compose/glyphs', 'Glyph')
    const { ChatComposer } = require('./src/ui/ChatComposer')
    const { DraftTools } = require('./src/ui/compose/DraftTools')
    const requests = []
    const client = {
      host: { id: 'paired' },
      post: (path, body, { signal }) => new Promise(resolve => requests.push({ path, signal, resolve })),
    }
    const props = {
      client, sessionId: 'chat', catalogEpoch: 1, runtimeCommands: [], disabled: false,
      draft: 'original', onDraft: value => { props.draft = value }, references: [], attachments: [],
      run: { label: 'model', risk: 'normal' },
    }
    const composer = screen(ChatComposer)
    const render = () => composer.render(props)
    const optimize = () => {
      find(render(), 'Pressable').props.onPress()
      const menu = find(render(), 'BringSheet')
      assert.ok(menu.props.visible)
      find(menu.props.actions, 'TextButton', '优化草稿').props.onPress()
      return find(render(), DraftTools).props
    }
    const first = optimize()
    const panel = screen(DraftTools)
    panel.render(first)
    await tick()
    assert.equal(requests[0].path, '/api/sessions/chat/optimize-draft')
    requests[0].resolve({ text: 'first suggestion' })
    await tick()
    const previous = find(panel.render(first), 'Button', '替换输入框中的草稿')
    props.disabled = true
    assert.equal(find(render(), DraftTools), undefined)
    panel.dispose()
    assert.ok(requests[0].signal.aborted)
    props.disabled = false
    props.catalogEpoch++
    const reopened = find(render(), DraftTools)
    const next = screen(DraftTools)
    if (reopened) next.render(reopened.props)
    await tick()
    assert.equal(requests.length, 1)
    previous.props.onPress()
    assert.equal(props.draft, 'original')
    const retry = optimize()
    next.render(retry)
    await tick()
    assert.equal(requests.length, 2)
    requests[1].resolve({ text: 'second suggestion' })
    await tick()
    find(next.render(retry), 'Button', '替换输入框中的草稿').props.onPress()
    assert.equal(props.draft, 'second suggestion')
    next.dispose()
    composer.dispose()
  `)
})

test('a new draft or session cannot reuse a suggestion from an earlier request', () => {
  phoneScreen(`
    const { DraftTools } = require('./src/ui/compose/DraftTools')
    const requests = []
    const client = { post: (_, body, {signal}) => new Promise(resolve => requests.push({resolve, signal})) }
    const props = { tool: { kind: 'optimize', client, draft: 'first' }, sessionId: 'first' }
    const page = screen(DraftTools)
    page.render(props)
    await tick()
    requests[0].resolve({ text: 'previous result' })
    await tick()
    assert.ok(find(page.render(props), 'Button', '替换输入框中的草稿'))
    props.tool = { ...props.tool, draft: 'next' }
    assert.equal(find(page.render(props), 'Button', '替换输入框中的草稿'), undefined)
    await tick()
    requests[1].resolve({ text: 'other result' })
    await tick()
    props.sessionId = 'next'
    assert.equal(find(page.render(props), 'Button', '替换输入框中的草稿'), undefined)
    page.dispose()
  `)
})

test('draft optimization uses the computer character and time limits and explains authentication and busy results', () => {
  phoneScreen(`
    const { DraftTools } = require('./src/ui/compose/DraftTools')
    const { ApiError } = require('./src/core/client')
    for (const [status, code, hint, id = 'computer'] of [
      [400, 'BAD_REQUEST', '草稿'], [401, 'PROMPT_OPTIMIZE_AUTH', '模型服务'],
      [401, 'UNAUTHORIZED', '配对'], [409, 'CONFLICT', '稍后'],
      [404, 'NOT_FOUND', '更新电脑端'], [504, 'PROMPT_OPTIMIZE_TIMEOUT', '超时'],
      [401, 'UNAUTHORIZED', '重新连接本机', '@phone'], [404, 'NOT_FOUND', '本机', '@phone'],
    ]) {
      let options
      const client = { host: { id }, async post(_, __, request) {
        options = request
        throw new ApiError('raw error', status, code)
      } }
      const page = screen(DraftTools)
      const props = { tool: { kind: 'optimize', client, scope: 'host', draft: '字'.repeat(25000) } }
      page.render(props)
      await tick()
      assert.ok(options?.timeoutMs >= 120000)
      assert.ok(find(page.render(props), 'Callout').props.children.includes(hint))
      page.dispose()
    }
  `)
})

test('draft tools send only text, preview before replacement, abort on close and scope sessions to the current host', () => {
  phoneScreen(`
    const { DraftTools } = require('./src/ui/compose/DraftTools')
    const requests = [], applied = [], selected = []
    const client = {
      host: { id: 'a' },
      post: (path, body, { signal }) => new Promise(resolve => requests.push({ path, body, signal, resolve })),
      async get(path) {
        assert.equal(path, '/api/sessions?limit=100')
        return { sessions: [{ id: 'a#1' }, { id: 'next', title: 'Other' }, { id: 'next' }] }
      },
    }
    const props = { tool: { kind: 'optimize', client, scope: 'here', draft: 'draft' }, sessionId: 'a#1',
      onApply: text => applied.push(text), onSelect: ref => selected.push(ref), onClose() {} }
    const replay = screen(DraftTools)
    replay.render(props)
    replay.dispose()
    const page = screen(DraftTools)
    const progress = find(page.render(props), 'View')
    assert.ok(progress, 'the decorative spinner needs a named progress container')
    assert.equal(progress.props.accessibilityRole, 'progressbar')
    assert.equal(progress.props.accessibilityLabel, '正在优化草稿')
    assert.equal(progress.props.accessibilityState.busy, true)
    assert.equal(progress.props['aria-busy'], true)
    await tick()
    assert.equal(requests.length, 1)
    assert.equal(requests[0].path, '/api/sessions/a%231/optimize-draft')
    assert.deepEqual(requests[0].body, { text: 'draft' })
    requests[0].resolve({ text: 'improved' })
    await tick()
    assert.deepEqual(applied, [])
    find(page.render(props), 'Button', '替换输入框中的草稿').props.onPress()
    assert.deepEqual(applied, ['improved'])
    page.dispose()
    const fresh = screen(DraftTools)
    fresh.render({ ...props, sessionId: undefined, workDir: '/private' })
    await tick()
    assert.equal(requests[1].path, '/api/sessions/optimize-draft')
    assert.deepEqual(requests[1].body, { text: 'draft' })
    fresh.dispose()
    assert.ok(requests[1].signal.aborted)
    requests[1].resolve({ text: 'late' })
    const picked = screen(DraftTools)
    const target = { providerId: 'selected', modelId: 'large', effortLevel: 'high' }
    picked.render({ ...props, sessionId: undefined, tool: { ...props.tool, target } })
    await tick()
    assert.deepEqual(requests[2].body, { text: 'draft', providerId: 'selected', modelId: 'large' })
    picked.dispose()
    const bound = screen(DraftTools)
    bound.render({ ...props, tool: { ...props.tool, target } })
    await tick()
    assert.deepEqual(requests[3].body, { text: 'draft' })
    bound.dispose()
    const sessions = screen(DraftTools)
    const input = { ...props, tool: { ...props.tool, kind: 'sessions' } }
    assert.equal(find(sessions.render(input), 'View').props.accessibilityLabel, '正在读取会话')
    await tick()
    const card = find(sessions.render(input), 'Card')
    assert.equal(card.props.children.length, 1)
    find(card, 'Pressable').props.onPress()
    assert.equal(selected[0].id, 'next')
    assert.equal(selected[0].hostId, 'a')
    assert.deepEqual(applied, ['improved'])
    sessions.dispose()
  `)
})
