import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

const setup = `
  const { ApiClient } = require('./src/core/client')
  const root = '/data/user/0/fixture/files/project'
  const session = id => ({ id, title: '会话' + id, archived: true, workDir: root, modifiedAt: '2026-01-01' })
  const requests = []
  const connect = (port, id = '@phone') => new ApiClient({
    id, name: id, url: 'http://127.0.0.1:' + port, auth: 'lan',
  }, 'fixture', {
    fetch: (url, init) => new Promise(resolve => requests.push({
      ...init, url: new URL(url), reply: (body, status = 200) => resolve(Response.json(body, { status })),
    })),
  })
  let client = connect(3457), refreshes = 0, backs = 0
  const dashboard = { refresh: () => refreshes++, fresh: true, failure: null }
  mock.module('./src/state/AppContext', () => ({ useConnection: () => ({ client, host: client?.host }) }))
  mock.module('./src/state/DashboardContext', () => ({ useDashboard: () => dashboard }))
  mock.module('./src/ui/kit', () => ({
    useColors: () => ({}), Group: 'Group', Button: 'Button', NavBar: 'NavBar', EmptyState: 'EmptyState',
    Loading: 'Loading', InlineError: 'InlineError', Icon: 'Icon', Dot: 'Dot', Mono: 'Mono',
  }))
  const { TaskRow } = require('./src/ui/home/parts')
  const page = screen(require('./src/ui/home/ArchivedSessions').ArchivedSessions)
  const render = () => page.render({ onBack: () => backs++, phoneProject: client?.host.id === '@phone' ? root : undefined })
  const row = id => find(render(), TaskRow, '会话' + id)
  const restore = id => {
    const item = screen(TaskRow)
    const button = find(item.render(row(id).props), 'Button', '恢复')
    item.dispose()
    return button.props
  }
  const button = title => find(render(), 'Button', title)?.props
  const read = offset => {
    const { method, url } = requests.at(-1)
    assert.equal(method, 'GET')
    assert.equal(url.pathname, '/api/sessions')
    assert.equal(url.searchParams.get('archived'), 'true')
    assert.equal(url.searchParams.get('offset'), String(offset))
    const limit = Number(url.searchParams.get('limit'))
    assert.ok(limit > 0)
    return limit
  }
  const reply = async (body, status) => { requests.at(-1).reply(body, status); await tick() }
  render()
`

test('archive paging advances over unreadable rows, retries the same page and restarts after a single restore', () => {
  phoneScreen(setup + `
    const limit = read(0)
    assert.ok(find(render(), 'Loading'))
    await reply({ sessions: [session('a')], total: limit + 1 })
    assert.match(row('a').props.subtitle, /默认项目/)
    assert.doesNotMatch(row('a').props.subtitle, /data\\/user/)
    const more = button('加载更多')
    more.onPress()
    more.onPress()
    assert.equal(requests.length, 2)
    read(limit)
    await reply({ message: '暂时无法读取' }, 503)
    assert.ok(row('a'))
    assert.match(find(render(), 'InlineError').props.text, /暂时无法读取/)
    button('重试').onPress()
    read(limit)
    await reply({ sessions: [session('b')], total: limit + 1 })
    assert.ok(row('b'))
    assert.equal(button('加载更多'), undefined)
    const first = restore('a'), other = restore('b')
    first.onPress()
    first.onPress()
    other.onPress()
    assert.equal(restore('a').busy, true)
    assert.equal(restore('b').disabled, true)
    assert.equal(requests.length, 4)
    const write = requests.at(-1)
    assert.equal(write.method, 'PATCH')
    assert.equal(write.url.pathname, '/api/sessions/a/archive')
    assert.deepEqual(JSON.parse(write.body), { archived: false })
    await reply({ success: true, archived: false })
    assert.equal(refreshes, 1)
    read(0)
    await reply({ message: '读取失败' }, 503)
    assert.equal(row('a'), undefined)
    assert.ok(row('b'))
    first.onPress()
    button('重试').onPress()
    read(0)
    await reply({ sessions: [session('b')], total: 1 })
    assert.equal(requests.filter(r => r.method === 'PATCH').length, 1)
    find(render(), 'NavBar').props.onBack()
    assert.equal(backs, 1)
    page.dispose()
  `)
})

test('legacy archive filters and unconfirmed restores cannot move ordinary sessions or claim success', () => {
  phoneScreen(setup + `
    for (const archived of [undefined, false, 'true']) {
      await reply({ sessions: [{ ...session('ordinary'), archived }], total: 1 })
      assert.equal(find(render(), TaskRow), undefined)
      assert.match(find(render(), 'InlineError').props.text, /归档/)
      button('重试').onPress()
      read(0)
    }
    assert.ok(requests.every(r => r.method === 'GET'))
    await reply({ sessions: [session('ok')], total: 1 })
    for (const [body, code] of [[{}, 405], [{ ok: true }, 200], [{ success: true, archived: true }, 200]]) {
      restore('ok').onPress()
      await reply(body, code)
      assert.ok(find(render(), 'InlineError').props.text)
      assert.ok(!restore('ok').disabled)
      assert.equal(refreshes, 0)
    }
    restore('ok').onPress()
    await reply({ success: true, archived: false })
    await reply({ sessions: [], total: 0 })
    assert.ok(find(render(), 'EmptyState'))
    page.dispose()
  `)
})

test('disconnect and same-device address changes invalidate archive reads, old actions and in-flight restores', () => {
  phoneScreen(setup + `
    const firstRead = requests[0]
    client = connect(3458)
    render()
    assert.ok(firstRead.signal.aborted)
    await reply({ sessions: [session('new')], total: 1 })
    firstRead.reply({ sessions: [session('old')], total: 1 })
    await tick()
    assert.equal(row('old'), undefined)
    const stale = restore('new')
    stale.onPress()
    const write = requests.at(-1)
    assert.equal(write.url.port, '3458')
    client = null
    assert.equal(find(render(), TaskRow), undefined)
    assert.ok(write.signal.aborted)
    client = connect(3459, 'desktop')
    render()
    await reply({ sessions: [{ ...session('new'), projectRoot: '/repo/desktop' }], total: 1 })
    stale.onPress()
    write.reply({ success: true, archived: false })
    await tick()
    assert.equal(requests.length, 4)
    assert.equal(refreshes, 0)
    assert.match(row('new').props.subtitle, /desktop/)
    const previous = restore('new')
    dashboard.failure = 'offline'
    assert.equal(find(render(), TaskRow), undefined)
    previous.onPress()
    assert.equal(requests.length, 4)
    dashboard.failure = null
    render()
    read(0)
    await reply({ sessions: [session('new')], total: 1 })
    restore('new').onPress()
    page.dispose()
    assert.ok(requests.at(-1).signal.aborted)
    await reply({ success: true, archived: false })
    assert.equal(requests.length, 6)
    assert.equal(refreshes, 0)
  `)
})
