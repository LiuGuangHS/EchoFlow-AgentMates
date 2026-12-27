import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

const setup = `
  const { ApiError } = require('./src/core/client')
  const { peekPendingTask } = require('./src/core/pendingTask')
  const reads = [], creates = [], drafts = new Map(), authChecks = []
  const host = { name: 'Fixture', auth: 'remote', id: route.host ?? 'h' }
  let configured = host.id === '@phone' && !route.missing
  route.host = host.id
  route.dir = '/project'
  const connection = () => ({
    host, get(path, options) {
      if (path.startsWith('/api/providers/auth-status')) {
        authChecks.push(path)
        return Promise.resolve({ hasAuth: configured })
      }
      if (path.includes('repository-context')) return new Promise((resolve, reject) => {
        reads.push({ path, signal: options?.signal, resolve, reject })
      })
      return Promise.resolve({ projects: [], models: [], model: { id: 'model' }, activeId: configured ? 'mine' : null,
        providers: configured ? [{ id: 'mine', hasApiKey: true }] : [], mode: 'default' })
    },
    createSession(input) {
      return new Promise((resolve, reject) => creates.push({ input, resolve, reject }))
    },
  })
  let client = connection()
  mock.module('./src/state/AppContext', () => ({
    useConnection: () => ({ host, client }), useApp: () => ({ registry: {}, drafts, phoneProject: host.id === '@phone' ? '/private/project' : undefined }),
  }))
  mock.module('./src/core/useComputerUse', () => ({ useComputerUse: () => ({}) }))
  stub('./src/ui/ChatComposer', 'ChatComposer')
  stub('./src/ui/compose/RunSheet', 'RunSheet')
  stub('./src/ui/newtask/WherePage', 'WherePage')
  stub('./src/ui/newtask/TargetCard', 'TargetCard')
  stub('./src/ui/KeyboardViewport', 'KeyboardViewport')
  const { default: NewSession } = require('./src/app/new')
  const posting = []
  const page = screen(() => {
    const tree = NewSession()
    return tree.type({ ...tree.props, onPosting: route.embedded ? value => posting.push(value) : undefined })
  })
  const view = type => find(page.render(), type).props
  const box = () => view('ChatComposer')
  const where = () => view('WherePage')
  const repo = { state: 'ok', branches: [{ name: 'release' }], currentBranch: 'main' }
  box().onDraft('start')
  await tick()
`

test('new task confirms a checkout once per tap sequence and hands the exact draft to the created session', () => {
  phoneScreen(setup + `
    where().onBranch('release')
    where().onWorktree(true)
    box().onReferences([{ kind: 'session', id: 'source', hostId: 'h', displayName: 'other', modelText: 'secret' }])
    const send = box().onSend
    send()
    send()
    assert.equal(reads.length, 1)
    assert.equal(reads[0].path, '/api/sessions/repository-context?workDir=%2Fproject')
    reads[0].resolve(repo)
    await tick()
    assert.equal(creates.length, 1)
    assert.deepEqual(creates[0].input, { workDir: '/project', permissionMode: 'default', repository: { branch: 'release', worktree: true } })
    creates[0].resolve({ sessionId: 'fresh' })
    await tick()
    send()
    assert.equal(reads.length, 1)
    assert.deepEqual(navigation, [{ pathname: '/chat/[id]', params: { id: 'fresh', host: 'h' } }])
    assert.equal(peekPendingTask('h', 'fresh').content, 'start')
    assert.equal(peekPendingTask('h', 'fresh').references[0].id, 'source')
    assert.equal(drafts.has('h:new'), false)
    page.dispose()
  `)
})

test('a missing old-host repository API allows an ordinary directory only, never discards worktree intent', () => {
  phoneScreen(setup + `
    where().onWorktree(true)
    box().onSend()
    reads[0].reject(new ApiError('old', 404))
    await tick()
    assert.equal(creates.length, 0)
    assert.match(view('InlineError').text, /工作树/)
    where().onWorktree(false)
    box().onSend()
    reads[1].reject(new ApiError('old', 405))
    await tick()
    assert.equal(creates.length, 1)
    assert.equal(creates[0].input.repository, undefined)
    creates[0].reject(new ApiError('timeout', 0, 'TIMEOUT'))
    await tick()
    assert.match(view('InlineError').text, /确认|核对/)
    assert.equal(box().draft, 'start')
    assert.equal(creates.length, 1)
    page.dispose()
  `)
})

test('new task invalidates preflight and late create receipts when the paired transport changes', () => {
  phoneScreen(setup + `
    const previous = box()
    previous.onSend()
    client = connection()
    page.render()
    assert.ok(reads[0].signal.aborted)
    reads[0].resolve(repo)
    await tick()
    previous.onSend()
    assert.equal(creates.length, 0)
    assert.equal(reads.length, 1)
    box().onSend()
    reads[1].resolve(repo)
    await tick()
    assert.equal(creates.length, 1)
    client = connection()
    page.render()
    creates[0].resolve({ sessionId: 'late' })
    await tick()
    assert.equal(navigation.length, 0)
    assert.equal(peekPendingTask('h', 'late'), undefined)
    assert.equal(box().draft, 'start')
    assert.match(view('InlineError').text, /确认|核对/)
    page.dispose()
  `)
})

test('a first local task accepts input before setup and keeps it through a visit to model settings', () => {
  phoneScreen("route.host = '@phone'; route.missing = true; route.embedded = true\n" + setup + `
    const project = () => view('FieldRow')
    project().onChangeText('笔记')
    assert.equal(box().disabled, false)
    assert.equal(alerts.length, 0)
    assert.equal(navigation.length, 0)
    assert.equal(view('InlineError').text, '')
    assert.equal(authChecks.length, 0)
    box().onSend()
    await tick()
    assert.deepEqual(authChecks, ['/api/providers/auth-status'])
    assert.deepEqual(posting.splice(0), [true, false])
    assert.equal(creates.length, 0)
    assert.equal(alerts.length, 0)
    assert.deepEqual(navigation.pop(), { pathname: '/models', params: { host: '@phone' } })
    configured = true
    client = connection()
    box()
    await tick()
    assert.equal(project().value, '笔记')
    assert.equal(box().draft, 'start')
    assert.equal(creates.length, 0)
    box().onSend()
    await tick()
    assert.equal(creates.length, 1)
    assert.equal(creates[0].input.workDir, '/private/project/笔记')
    assert.deepEqual(posting, [true])
    creates[0].resolve({ sessionId: 'first' })
    await tick()
    assert.deepEqual(posting, [true, false])
    assert.equal(peekPendingTask('@phone', 'first').content, 'start')
    assert.deepEqual(navigation, [{ pathname: '/chat/[id]', params: { id: 'first', host: '@phone' } }])
    page.dispose()
  `)
})

test('returning to the phone restores the draft project until the task is created', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    view('FieldRow').onChangeText('周末计划')
    box().onDraft('整理纪要')
    page.render()
    page.dispose()

    route.dir = ''
    const home = () => {
      const tree = NewSession()
      return tree.type(tree.props)
    }
    const resumed = screen(home)
    const project = () => find(resumed.render(), 'FieldRow').props
    const compose = () => find(resumed.render(), 'ChatComposer').props
    assert.equal(compose().draft, '整理纪要')
    assert.equal(project().value, '周末计划')
    await tick()
    compose().onSend()
    await tick()
    assert.equal(creates.length, 1)
    assert.equal(creates[0].input.workDir, '/private/project/周末计划')
    creates[0].resolve({ sessionId: 'saved' })
    await tick()
    resumed.dispose()
    const next = screen(home)
    assert.equal(find(next.render(), 'FieldRow').props.value, '')
    assert.equal(find(next.render(), 'ChatComposer').props.draft, '')
    next.dispose()
  `)
})

test('a local user draft opens normal chat with the configured model and a persistent named project', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    view('FieldRow').onChangeText('旅行计划')
    box().onDraft('帮我规划三天的行程')
    assert.equal(box().disabled, false)
    box().onSend()
    await tick()
    assert.deepEqual(authChecks, ['/api/providers/auth-status?providerId=mine'])
    assert.equal(reads.length, 0)
    assert.equal(creates.length, 1)
    assert.equal(creates[0].input.workDir, '/private/project/旅行计划')
    creates[0].resolve({ sessionId: 'mine' })
    await tick()
    assert.deepEqual(navigation, [{ pathname: '/chat/[id]', params: { id: 'mine', host: '@phone' } }])
    const task = peekPendingTask('@phone', 'mine')
    assert.equal(task.content, '帮我规划三天的行程')
    assert.equal(task.runtime.providerId, 'mine')
    assert.equal(task.runtime.modelId, 'model')
    page.dispose()
  `)
})

test('failed or stale credential checks keep the task and never prompt for a new key', () => {
  phoneScreen("route.host = '@phone'\n" + setup + `
    const get = client.get
    client.get = (path, options) => path.startsWith('/api/providers/auth-status')
      ? Promise.reject(new Error('读取失败')) : get(path, options)
    box().onSend()
    await tick()
    assert.match(view('InlineError').text, /读取失败/)
    let reply
    client.get = () => new Promise(resolve => { reply = resolve })
    box().onSend()
    client = connection()
    box()
    reply({ hasAuth: true })
    await tick()
    assert.equal(alerts.length, 0)
    assert.equal(creates.length, 0)
    assert.equal(box().draft, 'start')
    page.dispose()
  `)
})
