import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

const setup = `
  const { BrowserSheet } = require('./src/ui/chat/BrowserSheet')
  const { browserKey } = require('./src/core/browserUse')
  const tab = {
    hostId: 'local', sessionId: 's', runId: 'run', turnId: 'turn', messageId: 'm', tabId: 'one',
    state: 'active', action: 'open', driver: 'builtin', revision: 1, sequence: 1, timestamp: 10,
  }
  const first = { ...tab, image: 'YQ==' }
  const posts = [], streams = [], gets = []
  let closed = 0, stops = 0
  const client = {
    async get(path, {signal}) {
      gets.push({ path, signal })
      return [first, { ...first, action: 'frame', image: 'Yg==', sequence: 2 }]
    },
    async events(path, signal, consume) {
      return consume(new ReadableStream({
        start(controller) {
          streams.push({ path, signal, send: value => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(value) + '\\n\\n')) })
        },
      }))
    },
    async post(path, body) { posts.push({ path, body }); return { ok: true } },
  }
  const input = {
    client, tabs: [tab], ready: true, onClose() { closed++ }, onStop() { stops++ }, onSync() {},
  }
  const sheet = screen(BrowserSheet)
  let child, screenKey
  function show() {
    const tree = sheet.render(input)
    const node = tree.props.children
    if (screenKey !== node?.key || typeof node?.type !== 'function') {
      child?.dispose()
      child = undefined
    }
    screenKey = node?.key
    if (typeof node?.type !== 'function') return tree
    child ??= screen(node.type)
    return child.render(node.props)
  }
  function select() {
    const tree = show()
    if (find(tree, 'Pressable')) find(tree, 'Pressable').props.onPress()
    show()
  }
  const history = { type: 'history', canControl: true, canCancel: true, events: [first] }
  const button = name => find(show(), 'Button', name)?.props
  const image = () => find(show(), 'Image')?.props.source.uri
`

test('a workspace viewer keeps page controls separate from stopping or reconnecting the chat', () => {
  phoneScreen(setup + `
    delete input.onStop
    delete input.onSync
    try {
      show()
      select()
      streams[0].send(history)
      await tick()
      assert.equal(button('停止整个任务…'), undefined)
      assert.ok(button('取消本页操作'))
      const stale = button('接管此标签页')
      input.ready = false
      input.tabs = undefined
      show()
      assert.ok(streams[0].signal.aborted)
      stale.onPress()
      assert.equal(posts.length, 0)
      input.syncEpoch = 2
      input.ready = true
      input.tabs = [{ ...tab, tabId: 'other' }, tab]
      show()
      assert.match(streams[1].path, /tabId=one/)
      input.tabs = undefined
      show()
      assert.equal(button('同步会话'), undefined)
      assert.ok(streams[1].signal.aborted)
    } finally {
      child?.dispose()
      sheet.dispose()
    }
  `)
})

test('cancel belongs to one live operation and a read-only connection offers no remote actions', () => {
  phoneScreen(setup + `
    show()
    select()
    streams[0].send(history)
    await tick()
    const cancel = button('取消本页操作')
    cancel.onPress()
    await tick()
    cancel.onPress()
    assert.equal(posts.length, 1)
    assert.equal(button('取消本页操作'), undefined)
    input.ready = false
    show()
    assert.ok(streams[0].signal.aborted)
    input.ready = true
    show()
    streams[1].send({ ...history, canControl: false })
    await tick()
    assert.equal(button('停止整个任务…'), undefined)
    assert.equal(button('接管此标签页'), undefined)
    assert.equal(button('取消本页操作'), undefined)
    cancel.onPress()
    assert.equal(posts.length, 1)
    assert.equal(stops, 0)
    child.dispose()
    sheet.dispose()
  `)
})

test('manual input targets only the loaded picture inside its bounds and clears when another viewer takes control', () => {
  phoneScreen(setup + `
    show()
    select()
    const viewerId = '00000000-0000-4000-8000-000000000001'
    streams[0].send({ ...history, viewerId })
    await tick()
    button('接管此标签页').onPress()
    await tick()
    assert.equal(posts[0].body.viewerId, viewerId)
    const frame = { ...tab, state: 'paused', action: 'frame', image: 'Yg==', sequence: 4, documentId: 3, revision: 2 }
    const send = (sequence, extra = {}) => streams[0].send({
      type: 'event', canControl: true, canInput: true, event: { ...frame, sequence }, ...extra,
    })
    send(4)
    await tick()
    assert.equal(find(show(), 'Pressable'), undefined)
    find(show(), 'Image').props.onLoad({ nativeEvent: { source: { width: 400, height: 200 } } })
    const overlay = () => find(show(), 'Pressable').props
    overlay().onLayout({ nativeEvent: { layout: { width: 200, height: 200 } } })
    const tap = locationY => {
      const control = overlay()
      const event = { nativeEvent: { locationX: 50, locationY } }
      control.onPressIn(event)
      control.onPress(event)
    }
    tap(20)
    assert.equal(posts.length, 1, 'letterbox is outside the remote viewport')
    tap(125)
    await tick()
    assert.deepEqual(posts[1].body, {
      action: 'input', viewerId, revision: 2, sequence: 4, documentId: 3, input: { kind: 'click', x: 0.25, y: 0.75 },
    })
    send(5)
    await tick()
    const text = () => find(show(), 'TextInput')?.props
    const key = title => find(show(), 'TextButton', title)?.props
    text().onChangeText('中文输入')
    const oldSend = key('输入文字').onPress
    send(6)
    await tick()
    oldSend()
    assert.equal(posts.length, 2)
    key('输入文字').onPress()
    await tick()
    assert.deepEqual(posts[2].body.input, { kind: 'text', text: '中文输入' })
    send(7)
    await tick()
    assert.equal(text().value, '')
    key('下滚').onPress()
    await tick()
    assert.equal(posts[3].body.input.kind, 'scroll')
    send(8)
    await tick()
    key('回车').onPress()
    await tick()
    assert.deepEqual(posts[4].body.input, { kind: 'key', key: 'Enter' })
    send(9)
    await tick()
    text().onChangeText('https://fixture.example/')
    key('前往网址').onPress()
    await tick()
    assert.deepEqual(posts[5].body.input, { kind: 'navigate', url: 'https://fixture.example/' })
    send(10)
    await tick()
    text().onChangeText('leave behind')
    const action = key('输入文字').onPress
    send(11, { canControl: false, canInput: false })
    await tick()
    assert.equal(text(), undefined)
    assert.equal(button('交还给助手'), undefined)
    action()
    assert.equal(posts.length, 6)
    send(12)
    await tick()
    assert.equal(text().value, '')
    child.dispose()
    sheet.dispose()
  `)
})

test.each(['message', 'list'])('%s keeps manual control scoped to the selected tab and requires a fresh picture and explicit rejoin', entry => {
  phoneScreen(setup + `
    if (${JSON.stringify(entry)} === 'message') input.initialKey = browserKey(tab)
    show()
    select()
    const originalViewerId = crypto.randomUUID()
    const viewerId = crypto.randomUUID()
    const frame = { ...tab, state: 'paused', action: 'frame', image: 'Yg==', documentId: 0, sequence: 3, revision: 2 }
    const load = () => find(show(), 'Image').props.onLoad({ nativeEvent: { source: { width: 400, height: 200 } } })
    const rejoin = () => button('重新接管此标签页')
    const packet = { type: 'event', canControl: true, canRejoin: true, canInput: false,
      event: { ...frame, image: 'Yw==', sequence: 5 } }
    try {
      streams[0].send({ ...history, viewerId: originalViewerId })
      await tick()
      button('接管此标签页').onPress()
      streams[0].send({ type: 'event', canControl: true, canInput: true, event: frame })
      await tick()
      load()
      assert.ok(find(show(), 'Pressable'))
      input.ready = false
      show()
      assert.ok(streams[0].signal.aborted)
      input.ready = true
      input.syncEpoch = 2
      show()
      streams[1].send({ ...history, viewerId, events: [frame] })
      await tick()
      load()
      assert.equal(rejoin(), undefined)
      streams[1].send({ type: 'event', canControl: true, event: { ...frame, sequence: 4 } })
      await tick()
      assert.equal(rejoin(), undefined)
      assert.ok(button('交还给助手'))
      streams[1].send(packet)
      await tick()
      assert.ok(rejoin()?.disabled)
      rejoin().onPress?.()
      assert.equal(find(show(), 'Pressable'), undefined)
      load()
      input.tabs = [{ ...frame, revision: 3 }]
      assert.ok(rejoin().disabled)
      rejoin().onPress?.()
      streams[1].send({ ...packet, event: { ...packet.event, revision: 3, sequence: 6 } })
      await tick()
      const confirm = rejoin()
      assert.equal(confirm.disabled, false)
      assert.equal(posts.length, 1)
      confirm.onPress()
      confirm.onPress()
      await tick()
      assert.deepEqual(posts[1].body, { action: 'rejoin', revision: 3, viewerId, originalViewerId })
      assert.ok(rejoin().busy)
      assert.ok(button('交还给助手').disabled)
      streams[1].send({ type: 'event', canControl: true,
        event: { ...tab, action: 'takeover', state: 'paused', revision: 4, sequence: 7 } })
      await tick()
      assert.equal(rejoin(), undefined)
      assert.equal(find(show(), 'Pressable'), undefined)
      streams[1].send({ type: 'event', canControl: true, canInput: true, event: { ...frame, revision: 4, sequence: 8 } })
      await tick()
      load()
      assert.ok(find(show(), 'Pressable'))
      assert.ok(find(show(), 'TextInput'))
      sheet.render(input).props.left.props.onPress()
      select()
      streams[2].send({ ...history, viewerId: crypto.randomUUID(), events: [{ ...frame, revision: 4, sequence: 8 }] })
      streams[2].send({ ...packet, event: { ...frame, revision: 4, sequence: 9 } })
      await tick()
      load()
      assert.equal(rejoin(), undefined)
      confirm.onPress()
      assert.deepEqual(posts.map(post => post.body.action), ['takeover', 'rejoin'])
    } finally {
      child?.dispose()
      sheet.dispose()
    }
  `)
})

test('a message opens its own browser, live controls respect SSE, replay is read-only and a backgrounded screen drops visuals', () => {
  phoneScreen(setup + `
    input.tabs = [{ ...tab, tabId: 'other' }, tab]
    input.initialKey = browserKey(tab)
    show()
    show()
    assert.match(streams[0].path, /tabId=one/)
    streams[0].send(history)
    await tick()
    assert.equal(image(), 'data:image/jpeg;base64,YQ==')
    button('取消本页操作').onPress()
    await tick()
    assert.equal(posts[0].body.action, 'cancel')
    const takeover = button('接管此标签页')
    takeover.onPress()
    takeover.onPress()
    await tick()
    assert.equal(posts.length, 2)
    assert.ok(button('接管此标签页').busy)
    streams[0].send({ type: 'event', event: { ...tab, action: 'takeover', state: 'paused', revision: 2, sequence: 2 } })
    await tick()
    button('交还给助手').onPress()
    await tick()
    assert.deepEqual(posts[2].body, { action: 'resume', revision: 2 })
    button('查看回放').onPress()
    show()
    await tick()
    assert.ok(streams[0].signal.aborted)
    assert.match(gets[0].path, /replay=1/)
    assert.equal(button('接管此标签页'), undefined)
    find(show(), 'TextButton', '下一步').props.onPress()
    assert.equal(image(), 'data:image/jpeg;base64,Yg==')
    button('返回实况').onPress()
    show()
    assert.equal(streams.length, 2)
    streams[1].send(history)
    await tick()
    button('停止整个任务…').onPress()
    assert.equal(stops, 1)
    assert.equal(posts.length, 3)
    const stale = button('接管此标签页')
    listeners.get('change')('background')
    assert.equal(image(), undefined)
    assert.ok(streams[1].signal.aborted)
    stale.onPress()
    assert.equal(posts.length, 3)
    listeners.get('change')('active')
    show()
    streams[2].send(history)
    streams[2].send({ type: 'revoked' })
    await tick()
    assert.equal(image(), undefined)
    assert.match(JSON.stringify(show()), /停止共享/)
    child?.dispose()
    sheet.dispose()
    assert.equal(listeners.size, 0)
  `)
})

test('a terminal browser event holds the last frame, memory pressure drops replay and old hosts offer sync', () => {
  phoneScreen(setup + `
    show()
    select()
    streams[0].send(history)
    streams[0].send({ type: 'event', event: { ...tab, action: 'frame', image: 'Yg==', sequence: 2 } })
    streams[0].send({ type: 'event', event: { ...tab, action: 'close', state: 'closed', revision: 2, sequence: 3 } })
    await tick()
    assert.equal(image(), 'data:image/jpeg;base64,Yg==')
    assert.ok(streams[0].signal.aborted)
    assert.equal(button('接管此标签页'), undefined)
    listeners.get('memoryWarning')()
    assert.equal(image(), undefined)
    input.tabs = undefined
    assert.ok(button('同步会话'))
    input.tabs = []
    assert.equal(button('同步会话'), undefined)
    sheet.render(input).props.right.props.onPress()
    assert.equal(closed, 1)
    assert.equal(stops, 0)
    sheet.dispose()
  `)
})
