import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

// Mount the Expo file route. Only the device, cache and system sheet are fakes.
const preview = `
  const host = { id: 'desk', name: 'Desk', auth: 'remote', url: 'https://paired.invalid' }
  Object.assign(route, { id: 'session', host: host.id, path: '目录/图 %2F #1.png' })
  let focused = true
  mock.module('expo-router', () => ({
    useLocalSearchParams: () => route, useRoute: () => ({ params: route }),
    useFocusEffect: fn => effect(() => focused ? fn() : undefined, [fn, focused]),
  }))
  mock.module('./src/ui/kit', () => ({
    useColors: () => ({}), Callout: 'Callout', EmptyState: 'EmptyState', IconButton: 'IconButton',
    InlineError: 'InlineError', Loading: 'Loading', Mono: 'Mono', Spinner: 'Spinner', TextButton: 'TextButton', Toast: 'Toast',
  }))
  stub('./src/ui/results/parts', 'ReaderScreen', 'SubtitleLine')
  stub('./src/ui/results/CodeView', 'CodeView')
  mock.module('./src/state/api', () => ({ fetchCredentials: 'omit' }))
  const original = new Uint8Array([0, 255, 195, 40, 13, 10])
  const image = { state: 'ok', previewType: 'image', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }
  let reply = image
  const { ApiClient } = require('./src/core/client')
  function checkUrl(input, action) {
    const url = new URL(input)
    assert.equal(url.origin, host.url)
    assert.equal(url.pathname, '/api/sessions/session/workspace/' + action)
    assert.equal(url.searchParams.get('path'), route.path)
  }
  const client = new ApiClient(host, 'fixture', { fetch: async (url, init) => {
    checkUrl(url, 'file')
    assert.equal(init.method, 'GET')
    return reply instanceof Response ? reply : Response.json(reply)
  } })
  let connection = { client, host, credential: 'fixture' }
  mock.module('./src/state/AppContext', () => ({ useConnection: () => connection }))
  let mime = 'image/png'
  const downloads = []
  let response = () => new Response(original, { headers: { 'content-type': mime } })
  mock.module('expo/fetch', () => ({ fetch: async (url, init) => {
    checkUrl(url, 'download')
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers.Origin, host.url)
    downloads.push(init.signal)
    return response()
  } }))
  let serial = 0
  mock.module('expo-crypto', () => ({ randomUUID: () => String(++serial) }))
  const cache = new Map()
  let write = async () => {}
  class Directory {
    constructor(...parts) { this.uri = parts.join('/') }
    get exists() { return cache.has(this.uri) }
    create(options) {
      if (cache.has(this.uri) && !options.idempotent) throw new Error('already exists')
      cache.set(this.uri, null)
    }
    delete() { cache.delete(this.uri) }
  }
  class File {
    constructor(directory, name) {
      this.directory = directory
      this.uri = directory.uri + '/' + encodeURIComponent(name)
    }
    async write(bytes) {
      cache.set(this.directory.uri, bytes)
      this.size = bytes.length
      await write(this)
    }
  }
  mock.module('expo-file-system', () => ({ Directory, File, Paths: { cache: 'file:///cache' } }))
  const shared = []
  let dismiss = async () => {}
  mock.module('expo-sharing', () => ({
    isAvailableAsync: async () => true,
    shareAsync: async (uri, options) => {
      assert.deepEqual(cache.get(uri.slice(0, uri.lastIndexOf('/'))), original)
      shared.push([decodeURIComponent(uri.split('/').pop()), options.mimeType])
      await dismiss()
    },
  }))
  const Page = require('./src/app/file').default
  async function open() {
    const page = screen(() => {
      const element = Page()
      return element.type(element.props)
    })
    page.render()
    await tick()
    return page
  }
  const share = page => find(page.render().props.right, 'IconButton', '存储或分享文件').props.onPress()
`

test('file previews keep invalid image sources out of the native loader and retain the original share action', () => {
  phoneScreen(preview + `
    for (const change of [
      { dataUrl: 'https://other.invalid/file.png' }, { dataUrl: 'file:///cache/other.png' },
      { dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+' }, { truncated: true }, { path: 'other.png' },
    ]) {
      reply = { ...image, ...change }
      const page = await open()
      assert.ok(!find(page.render(), 'Image'))
      assert.ok(find(page.render(), 'EmptyState'))
      assert.equal(find(page.render().props.right, 'IconButton').props.disabled, false)
      page.dispose()
    }
    assert.deepEqual(downloads, [])
  `)
})

test('a failed raster decode falls back to the original file and a late error cannot hide a newer preview', () => {
  phoneScreen(preview + `
    const page = await open()
    const first = find(page.render(), 'Image')
    assert.equal(first.props.source.uri, image.dataUrl)
    first.props.onError()
    assert.ok(find(page.render(), 'EmptyState'))
    assert.ok(find(page.render().props.right, 'IconButton'))
    focused = false
    page.render()
    focused = true
    page.render()
    await tick()
    first.props.onError()
    assert.equal(find(page.render(), 'Image').props.source.uri, image.dataUrl)
    page.dispose()
  `)
})

test('leaving the file releases the previous image even when access is denied on return', () => {
  phoneScreen(preview + `
    const page = await open()
    assert.ok(find(page.render(), 'Image'))
    focused = false
    page.render()
    reply = Response.json({ error: 'forbidden' }, { status: 403 })
    focused = true
    page.render()
    await tick()
    assert.ok(find(page.render(), 'InlineError'))
    assert.ok(!find(page.render(), 'Image'))
    page.dispose()
  `)
})

test('leaving during a share cache write retires only that copy, even after refocus', () => {
  phoneScreen(preview + `
    const first = Promise.withResolvers()
    write = () => first.promise
    const page = await open()
    share(page)
    await tick()
    assert.equal(cache.size, 1)
    focused = false
    page.render()
    assert.equal(downloads[0].aborted, true)
    focused = true
    page.render()
    await tick()
    const next = Promise.withResolvers()
    write = () => next.promise
    share(page)
    await tick()
    first.resolve()
    await tick()
    assert.deepEqual(shared, [])
    assert.deepEqual([...cache.keys()], ['file:///cache/agentmates-exports/2'])
    next.resolve()
    await tick()
    assert.deepEqual(shared, [['图 %2F #1.png', mime]])
    page.dispose()
  `)
})

test('a stale share button cannot start a download under a replacement connection', () => {
  phoneScreen(preview + `
    const page = await open()
    const previous = find(page.render().props.right, 'IconButton').props.onPress
    connection = { host, client: new ApiClient(host, 'new', { fetch: async () => Response.json(image) }), credential: 'new' }
    page.render()
    await tick()
    previous()
    await tick()
    assert.equal(downloads.length, 0)
    share(page)
    await tick()
    assert.equal(downloads.length, 1)
    assert.equal(shared.length, 1)
    page.dispose()
  `)
})

test('blur clears the download timer immediately and cancels a response arriving after abort', () => {
  phoneScreen(preview + `
    const pending = Promise.withResolvers()
    response = () => pending.promise
    const page = await open()
    const timers = new Set()
    const schedule = globalThis.setTimeout
    const clear = globalThis.clearTimeout
    globalThis.setTimeout = (fn, delay) => {
      if (delay !== 30_000) return schedule(fn, delay)
      timers.add(fn)
      return fn
    }
    globalThis.clearTimeout = id => { if (!timers.delete(id)) clear(id) }
    share(page)
    assert.equal(timers.size, 1)
    page.dispose()
    assert.equal(downloads[0].aborted, true)
    assert.equal(timers.size, 0)
    let cancelled = false
    pending.resolve(new Response(new ReadableStream({ cancel() { cancelled = true } })))
    await tick()
    assert.equal(cancelled, true)
    assert.equal(cache.size, 0)
    assert.deepEqual(shared, [])
  `)
})

test('system sharing rejects an unsolicited range and a short download but accepts a decoded response', () => {
  phoneScreen(preview + `
    const page = await open()
    for (const init of [
      { status: 206, headers: { 'content-range': 'bytes 0-5/30' } },
      { headers: { 'content-length': '30' } },
    ]) {
      response = () => new Response(original, init)
      share(page)
      await tick()
      assert.deepEqual(shared, [])
      assert.equal(cache.size, 0)
      assert.ok(find(page.render(), 'InlineError'))
    }
    response = () => new Response(original, { headers: {
      'content-length': '30', 'content-encoding': 'gzip', 'content-type': mime,
    } })
    share(page)
    await tick()
    assert.deepEqual(shared, [['图 %2F #1.png', mime]])
    page.dispose()
  `)
})

test('failed cache writes and rejected system sheets leave no partial share copies', () => {
  phoneScreen(preview + `
    const page = await open()
    write = async () => { throw new Error('no space') }
    share(page)
    await tick()
    assert.ok(find(page.render(), 'InlineError'))
    assert.deepEqual(shared, [])
    assert.equal(cache.size, 0)
    write = async () => {}
    dismiss = async () => { throw new Error('unavailable') }
    share(page)
    await tick()
    assert.equal(shared.length, 1)
    assert.equal(cache.size, 0)
    page.dispose()
  `)
})

test('a short cache write cannot hand an incomplete copy to another app', () => {
  phoneScreen(preview + `
    write = async file => { file.size-- }
    const page = await open()
    share(page)
    await tick()
    assert.deepEqual(shared, [])
    assert.ok(find(page.render(), 'InlineError'))
    assert.equal(cache.size, 0)
    page.dispose()
  `)
})

test('a cache directory collision neither overwrites nor removes a prior export', () => {
  phoneScreen(preview + `
    const previous = 'file:///cache/agentmates-exports/1'
    cache.set(previous, 'previous')
    const page = await open()
    share(page)
    await tick()
    assert.equal(cache.get(previous), 'previous')
    assert.ok(find(page.render(), 'InlineError'))
    assert.deepEqual(shared, [])
    page.dispose()
  `)
})

test('Android lets the system infer generic media from the filename and keeps the URI readable after the chooser returns', () => {
  phoneScreen(preview + `
    require('react-native').Platform.OS = 'android'
    route.path = '视频/文件 %2F.mp4'
    mime = 'application/octet-stream'
    reply = { state: 'binary' }
    const page = await open()
    const timers = []
    const schedule = globalThis.setTimeout
    globalThis.setTimeout = (fn, delay, ...args) => {
      if (delay !== 60_000) return schedule(fn, delay, ...args)
      timers.push(() => fn(...args))
    }
    share(page)
    await tick()
    assert.deepEqual(shared, [['文件 %2F.mp4', undefined]])
    page.dispose()
    assert.deepEqual([...cache.values()], [original])
    assert.equal(timers.length, 1)
    timers[0]()
    assert.equal(cache.size, 0)
  `)
})

test('document and media handoff preserves bytes until the system sheet closes after navigation', () => {
  phoneScreen(preview + `
    for (const [extension, type, previewType] of [
      ['pdf', 'application/pdf', 'pdf'],
      ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
      ['csv', 'text/csv', 'xlsx'],
      ['mp3', 'audio/mpeg'], ['mp4', 'video/mp4'],
    ]) {
      const name = '文件 %2F #1.' + extension
      route.path = '目录/' + name
      reply = previewType ? { state: 'ok', previewType } : { state: 'binary' }
      mime = type
      const sheet = Promise.withResolvers()
      dismiss = () => sheet.promise
      const page = await open()
      const fallback = find(page.render(), 'EmptyState').props
      assert.match(fallback.detail, /分享/)
      assert.doesNotMatch(fallback.title, /电脑/)
      const action = find(page.render().props.right, 'IconButton').props.onPress
      action()
      action()
      await tick()
      assert.deepEqual(shared.splice(0), [[name, type]])
      page.dispose()
      assert.equal(cache.size, 1)
      sheet.resolve()
      await tick()
      assert.equal(cache.size, 0)
    }
    assert.equal(downloads.length, 5)
  `)
})
