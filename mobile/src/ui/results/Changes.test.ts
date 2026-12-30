import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

const changes = `
  const { ApiClient } = require('./src/core/client')
  const { bindSessionMutations, takeSessionStale } = require('./src/core/sessionStale')
  const { sessionHistory } = require('./src/core/historyCache')
  const { checkpointLists, forgetSessionResults, sessionKey, turnPrompts } = require('./src/ui/results/resultsCache')
  const host = { id: 'desk', name: 'Desk', auth: 'lan', url: 'http://192.168.0.12:3456' }
  const id = '5cceabf4-65f2-4718-8318-a55baf929a94'
  Object.assign(route, { host: host.id, id })
  const key = sessionKey(host.id, id)
  const prompt = key + '\\u0000turn'
  const user = (id, content) => ({ type: 'user', id, content, timestamp: '' })
  const checkpoint = {
    target: { targetUserMessageId: 'turn', userMessageIndex: 0, userMessageCount: 1 },
    code: { available: false, filesChanged: [], insertions: 0, deletions: 0 },
  }
  const events = [], writes = [], diffs = [], pages = []
  const response = Promise.withResolvers()
  let focused = true, canGoBack = true, request, checkpoints = [checkpoint]
  async function fetch(input, init) {
    const { pathname: path, searchParams } = new URL(input)
    if (path === '/api/sessions/' + id + '/turn-checkpoints') {
      if (typeof checkpoints === 'function') return checkpoints(init.signal)
      return Response.json({ checkpoints })
    }
    if (path === '/api/sessions/' + id + '/turn-checkpoints/diff') {
      const file = searchParams.get('path')
      const reply = Promise.withResolvers()
      diffs.push({
        file,
        finish: (diff, state = 'ok') => reply.resolve(Response.json({ path: file, state, diff })),
        fail: () => reply.reject(new Error('offline')),
      })
      return reply.promise
    }
    if (path === '/api/sessions/' + id + '/messages') {
      const reply = Promise.withResolvers()
      pages.push({
        cursor: searchParams.get('cursor'),
        finish: (messages, nextCursor) => reply.resolve(Response.json({
          messages, page: { hasMore: !!nextCursor, nextCursor },
        })),
      })
      return reply.promise
    }
    assert.equal(path, '/api/sessions/' + id + '/rewind')
    const body = JSON.parse(init.body)
    writes.push(body)
    if (body.dryRun) return Response.json({ ...checkpoint, previewToken: 'confirmation' })
    request = init
    return response.promise
  }
  let client = new ApiClient(host, 'fixture', { fetch })
  const observer = new ApiClient(host, 'fixture', { fetch })
  const view = bindSessionMutations(observer)
  view.welcome((session, state) => { events.push([session, state]) })
  view.ready()
  mock.module('./src/state/AppContext', () => ({ useConnection: () => ({ client, host }) }))
  mock.module('expo-router', () => ({
    useFocusEffect: fn => effect(() => focused ? fn() : undefined, [fn, focused]),
    useLocalSearchParams: () => route,
    router: {
      canGoBack: () => canGoBack, back: () => navigation.push('back'),
      replace: target => navigation.push(target),
    },
  }))
  mock.module('./src/ui/kit', () => ({
    type: {}, useColors: () => ({}), ScreenView: 'ScreenView', InlineError: 'InlineError', Icon: 'Icon',
    Loading: 'Loading', NavBar: 'NavBar', Button: 'Button', EmptyState: 'EmptyState', BottomBar: 'BottomBar',
    DiffStat: 'DiffStat', Group: 'Group', IconButton: 'IconButton', Footnote: 'Footnote', Separator: 'Separator',
  }))
  stub('./src/ui/results/sheets', 'RewindSheet', 'TurnSheet')
  stub('./src/ui/results/parts', 'FileChangeRow')
  const hooks = require('react')
  mock.module('react', () => ({ ...hooks, useReducer: (reduce, initial) => {
    const [value, update] = state(initial)
    return [value, action => update(previous => reduce(previous, action))]
  }}))
  const Changes = require('./src/app/changes').default
  async function open() {
    const page = screen(() => {
      const element = Changes()
      return element.type(element.props)
    })
    page.render()
    await tick()
    return page
  }
`

const setup = changes + `
  const page = await open()
  const history = sessionHistory.store(host.id, id)
  history.write({ messages: [] })
  turnPrompts.set(prompt, 'old turn')
  const preview = async () => {
    find(page.render(), 'Button', '回退到这一轮之前…').props.onPress()
    await tick()
    return find(page.render(), 'RewindSheet').props
  }
  const choice = await preview()
  assert.equal(choice.preview.previewToken, 'confirmation')
  assert.deepEqual(events, [])
  assert.equal(turnPrompts.get(prompt), 'old turn')
  assert.deepEqual(history.read(), { messages: [] })
  assert.equal(takeSessionStale(host.id, id, observer), false)
  function confirm() {
    choice.onConfirm()
    choice.onConfirm()
    assert.deepEqual(events, [[id, 'pending']])
    assert.deepEqual(writes, [
      { targetUserMessageId: 'turn', mode: 'both', dryRun: true },
      { targetUserMessageId: 'turn', mode: 'conversation', dryRun: false, previewToken: 'confirmation' },
    ])
  }
  function assertSettled() {
    assert.deepEqual(events, [[id, 'pending'], [id, 'changed']])
    assert.equal(takeSessionStale(host.id, id, observer), true)
    assert.equal(takeSessionStale(host.id, id, observer), false)
    assert.equal(history.read(), undefined)
    assert.equal(turnPrompts.has(prompt), false)
    assert.equal(writes.length, 2)
    view.dispose()
    page.dispose()
  }
`

test.each(['back', 'replace'])('a confirmed rewind consumes one preview and navigates once via %s', action => {
  phoneScreen(setup + `
    canGoBack = '${action}' === 'back'
    confirm()
    checkpoints = []
    response.resolve(Response.json(checkpoint))
    await tick()
    assert.deepEqual(navigation, [canGoBack ? 'back' : { pathname: '/chat/[id]', params: { id, host: host.id } }])
    assert.deepEqual(checkpointLists.get(key), [])
    assertSettled()
  `)
})

test('a 503 invalidates history without retrying the write or leaving the page', () => {
  phoneScreen(setup + `
    confirm()
    checkpoints = []
    response.resolve(Response.json({ error: 'rewind unavailable' }, { status: 503 }))
    await tick()
    choice.onConfirm()
    assert.match(find(page.render(), 'InlineError').props.text, /rewind unavailable/)
    assert.deepEqual(checkpointLists.get(key), [])
    assert.deepEqual(navigation, [])
    assertSettled()
  `)
})

test('a late success after leaving the route still invalidates the covered session without navigating', () => {
  phoneScreen(setup + `
    confirm()
    focused = false
    page.render()
    assert.equal(request.signal.aborted, true)
    assert.deepEqual(events, [[id, 'pending'], [id, 'changed']])
    response.resolve(Response.json(checkpoint))
    await tick()
    assert.equal(checkpointLists.has(key), false)
    assert.deepEqual(navigation, [])
    assertSettled()
  `)
})

test.each(['cancel', 'blur', 'rebind'])('a preview retired by %s cannot write or invalidate the session', action => {
  phoneScreen(setup + `
    const action = '${action}'
    if (action === 'cancel') choice.onCancel()
    if (action === 'blur') focused = false
    if (action === 'rebind') client = new ApiClient(host, 'replacement', { fetch })
    page.render()
    focused = true
    await tick()
    const current = find(page.render(), 'RewindSheet').props
    choice.onConfirm()
    current.onConfirm()
    assert.equal(current.preview, null)
    assert.equal(writes.length, 1)
    assert.deepEqual(events, [])
    assert.equal(turnPrompts.get(prompt), 'old turn')
    assert.deepEqual(navigation, [])
    view.dispose()
    page.dispose()
  `)
})

test.each(['reset', 'newer read', 'late error'])('a focused checkpoint list retired by %s cannot restart prefetch', reason => {
  phoneScreen(changes + `
    const pending = Promise.withResolvers()
    let signal
    checkpoints = active => {
      signal = active
      return pending.promise
    }
    const page = await open()
    checkpoints = []
    const newer = '${reason}' === 'newer read' ? await open() : undefined
    if (!newer) forgetSessionResults(host.id, id)
    assert.equal(signal.aborted, false)
    assert.deepEqual(checkpointLists.get(key), newer ? [] : undefined)
    const stale = { ...checkpoint, code: { ...checkpoint.code, filesChanged: ['stale'] } }
    if ('${reason}' === 'late error') pending.resolve(Response.json({ error: 'retired' }, { status: 503 }))
    else pending.resolve(Response.json({ checkpoints: [stale] }))
    await tick()
    const tree = page.render()
    assert.deepEqual(checkpointLists.get(key), newer ? [] : undefined)
    assert.equal(find(tree, 'FileChangeRow'), undefined)
    assert.equal(find(tree, 'InlineError')?.props.text || '', '')
    assert.equal(diffs.length + pages.length, 0)
    newer?.dispose()
    focused = false
    page.render()
    focused = true
    checkpoints = [checkpoint]
    turnPrompts.set(prompt, 'fresh')
    page.render()
    await tick()
    assert.deepEqual(checkpointLists.get(key), [checkpoint])
    assert.equal(find(page.render(), 'TurnSheet').props.selectedId, 'turn')
    page.dispose()
    view.dispose()
  `)
})

const prefetch = changes + `
  const { checkpointDiffs } = require('./src/ui/results/resultsCache')
  const { checkpointDiffKey } = require('./src/ui/results/hooks')
  const files = ['a', 'b', 'c', 'd', 'e']
  checkpoint.code.filesChanged = files
  const diffKey = file => checkpointDiffKey(host.id, id, checkpoint, file)
  const page = await open()
  page.render()
  assert.deepEqual(diffs.map(read => read.file), ['a', 'b', 'c'])
  assert.equal(pages.length, 1)
`

test('a focused rewind retires outstanding diffs, queued files and the next history page even on 503', () => {
  phoneScreen(prefetch + `
    pages[0].finish([user('recent', 'before rewind')], 'older')
    find(page.render(), 'Button', '回退到这一轮之前…').props.onPress()
    await tick()
    assert.equal(pages[1].cursor, 'older')
    assert.equal(turnPrompts.get(key + '\\u0000recent'), 'before rewind')
    find(page.render(), 'RewindSheet').props.onConfirm()
    // Preview refreshes the checkpoint list and may start a new batch before confirmation.
    const requested = diffs.map(read => read.file)
    checkpoints = []
    response.resolve(Response.json({ error: 'rewind unavailable' }, { status: 503 }))
    await tick()
    assert.deepEqual(events, [[id, 'pending'], [id, 'changed']])
    assert.deepEqual(navigation, [])
    assert.equal(turnPrompts.size, 0)
    pages[1].finish([user('older', 'stale')], 'oldest')
    for (const read of diffs) {
      if (read.file === 'c') read.fail()
      else read.finish('stale', read.file === 'a' ? 'ok' : 'missing')
    }
    await tick()
    assert.deepEqual({
      files: diffs.map(read => read.file), cached: checkpointDiffs.size,
      pages: pages.map(read => read.cursor), prompts: turnPrompts.size,
    }, { files: requested, cached: 0, pages: [null, 'older'], prompts: 0 })
    view.dispose()
    page.dispose()
  `)
})

test('a newer focused read wins for the same turn and files including waiting prefetches', () => {
  phoneScreen(prefetch + `
    const next = await open()
    next.render()
    pages[1].finish([user('turn', 'current')])
    for (const read of diffs.slice(3)) read.finish('current')
    await tick()
    assert.deepEqual(diffs.slice(6).map(read => read.file), ['d', 'e'])
    for (const read of diffs.slice(6)) read.finish('current')
    await tick()
    pages[0].finish([user('turn', 'stale'), user('other', 'stale')])
    for (const read of diffs.slice(0, 3)) read.finish('stale')
    await tick()
    assert.deepEqual(files.map(file => checkpointDiffs.get(diffKey(file))?.diff), files.map(() => 'current'))
    assert.equal(diffs.length, 8)
    assert.equal(turnPrompts.get(prompt), 'current')
    assert.equal(turnPrompts.size, 1)
    view.dispose()
    page.dispose()
    next.dispose()
  `)
})

test('incidental messages on another history page cannot displace a targeted prompt read', () => {
  phoneScreen(changes + `
    const first = await open()
    first.render()
    checkpoints = [{ ...checkpoint, target: { ...checkpoint.target, targetUserMessageId: 'other' } }]
    const next = await open()
    next.render()
    pages[0].finish([user('turn', 'first'), user('other', 'incidental')])
    await tick()
    pages[1].finish([user('other', 'second'), user('turn', 'incidental')])
    await tick()
    assert.equal(turnPrompts.get(prompt), 'first')
    assert.equal(turnPrompts.get(key + '\\u0000other'), 'second')
    first.dispose()
    next.dispose()
    view.dispose()
  `)
})

test('a lookup that exhausts three pages leaves the prompt available for later history reuse', () => {
  phoneScreen(changes + `
    const first = await open()
    first.render()
    for (let index = 0; index < 3; index++) {
      pages[index].finish([], 'older-' + index)
      await tick()
    }
    assert.equal(pages.length, 3)
    checkpoints = [{ ...checkpoint, target: { ...checkpoint.target, targetUserMessageId: 'other' } }]
    const next = await open()
    next.render()
    pages[3].finish([user('turn', 'found later'), user('other', 'current')])
    await tick()
    assert.equal(turnPrompts.get(prompt), 'found later')
    assert.equal(turnPrompts.get(key + '\\u0000other'), 'current')
    first.dispose()
    next.dispose()
    view.dispose()
  `)
})

test('an uninterrupted prefetch keeps three workers and stops at twelve files', () => {
  phoneScreen(changes + `
    const files = Array.from({ length: 13 }, (_, index) => 'file-' + index)
    checkpoint.code.filesChanged = files
    const page = await open()
    page.render()
    pages[0].finish([user('turn', 'question')])
    for (let index = 0; index < 12; index++) {
      assert.equal(diffs.length, Math.min(index + 3, 12))
      diffs[index].finish('current')
      await tick()
    }
    assert.deepEqual(diffs.map(read => read.file), files.slice(0, 12))
    view.dispose()
    page.dispose()
  `)
})

test('prefetch skips newly filled files, continues other work and reuses cached summaries and prompts', () => {
  phoneScreen(prefetch + `
    checkpointDiffs.set(diffKey('a'), { state: 'ok', path: 'a', diff: '@@ -0,0 +1 @@\\n+current' })
    checkpointDiffs.set(diffKey('d'), { state: 'missing', path: 'd' })
    pages[0].finish([user('recent', 'recent question')], 'older')
    diffs[0].finish('stale')
    diffs[1].finish('', 'error')
    diffs[2].finish('', 'not_git_repo')
    await tick()
    assert.deepEqual(diffs.map(read => read.file), ['a', 'b', 'c', 'e'])
    diffs[3].finish('last')
    pages[1].finish([user('turn', 'first question')], 'oldest')
    await tick()
    assert.equal(find(page.render(), 'FileChangeRow').props.added, 1)
    assert.equal(turnPrompts.get(prompt), 'first question')
    assert.equal(turnPrompts.get(key + '\\u0000recent'), 'recent question')
    const next = await open()
    next.render()
    assert.equal(pages.length, 2)
    assert.deepEqual(diffs.slice(4).map(read => read.file), ['b'])
    diffs[4].finish('retried')
    await tick()
    assert.equal(checkpointDiffs.get(diffKey('b')).diff, 'retried')
    view.dispose()
    page.dispose()
    next.dispose()
  `)
})
