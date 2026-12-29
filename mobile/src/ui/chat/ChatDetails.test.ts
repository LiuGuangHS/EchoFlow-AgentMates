import { test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { phoneScreen } from '../test/phoneScreen'

test('an open Git sheet replaces individual checks after a reconnect and degrades to a legacy branch', () => {
  phoneScreen(`
    mock.module('expo-clipboard', () => ({}))
    const { GitSheet, useChatGit } = require('./src/ui/chat/ChatDetails')
    const { ApiError } = require('./src/core/client')
    const head = { state: 'ok', repository: 'org/repo', branch: 'main', headSha: 'a'.repeat(40), revision: 'b'.repeat(64) }
    const pr = { state: 'ok', number: 6, review: 'approved', merge: 'ready',
      checks: { passed: 0, pending: 0, failed: 1, unknown: 0 },
      checkDetails: [{ name: 'Android', status: 'failed', url: 'https://example.org/log' }] }
    let legacy = false
    const client = { async get(path) {
      if (path.endsWith('git-info')) return { branch: 'legacy' }
      if (legacy) throw new ApiError('unsupported', 404)
      return path.includes('?pr=') ? { ...head, pr } : head
    } }
    const source = { client, sessionId: 's', syncEpoch: 1, details: true }
    const page = screen(useChatGit)
    const sheet = screen(GitSheet)
    const show = () => JSON.stringify(sheet.render({ ...source, ...page.render(source), onClose() {} }))
    show()
    await tick()
    assert.match(show(), /CI 1 · 失败.*Android.*example.org/)
    source.client = null
    const offline = show()
    assert.match(offline, /等待重新连接/)
    assert.match(offline, /Android.*example.org/)
    assert.doesNotMatch(offline, /打开日志|复制修复说明/)
    legacy = true
    source.client = client
    source.syncEpoch++
    assert.doesNotMatch(show(), /Android/)
    await tick()
    assert.match(show(), /legacy.*请更新电脑端/)
    assert.doesNotMatch(show(), /打开日志|复制修复说明/)
    sheet.dispose()
    page.dispose()
  `)
})

test('log and clipboard failures leave selectable text, and refreshing or switching owner retires old actions', () => {
  phoneScreen(`
    const opened = [], copied = []
    let allow = false
    mock.module('react-native', () => ({
      View: 'View', Pressable: 'Pressable', Platform: { OS: 'ios' },
      Linking: { async openURL(url) { opened.push(url); if (!allow) throw Error('unavailable') } },
    }))
    mock.module('expo-clipboard', () => ({ async setStringAsync(text) {
      copied.push(text)
      if (copied.length === 2) throw Error('denied')
      return allow
    } }))
    const { GitSheet, useChatGit } = require('./src/ui/chat/ChatDetails')
    const head = { state: 'ok', repository: 'org/repo', branch: 'topic', headSha: 'a'.repeat(40), revision: 'b'.repeat(64) }
    const pr = { state: 'ok', number: 6, review: 'approved', merge: 'ready',
      checks: { passed: 0, pending: 0, failed: 2, unknown: 0 },
      checkDetails: [
        { name: 'no log', status: 'failed', url: 'http://example.org' },
        { name: 'build', status: 'failed', url: 'https://ci.example.org/log' },
      ] }
    let checkout = head
    let prReads = 0
    let delayed
    const client = { async get(path, { signal }) {
      if (path.endsWith('/git-info')) return {}
      if (path.includes('?pr=')) {
        prReads++
        return { ...checkout, pr }
      }
      if (delayed) return new Promise(resolve => Object.assign(delayed, { resolve, signal }))
      return checkout
    } }
    const source = { client, sessionId: 'one', syncEpoch: 1, details: true }
    const page = screen(useChatGit)
    const sheet = screen(GitSheet)
    const show = () => sheet.render({ ...source, ...page.render(source), onClose() {} })
    const copy = () => find(show(), 'Button', '复制修复说明')?.props.onPress
    const log = () => find(show(), 'Pressable')?.props
    show()
    await tick()
    assert.equal(log()?.accessibilityRole, 'link')
    assert.match(log().accessibilityLabel, /build/)
    assert.doesNotMatch(JSON.stringify(show()), /http:\\/\\/example/)
    await log().onPress()
    assert.match(JSON.stringify(show()), /无法打开|打开失败/)
    assert.deepEqual(opened, ['https://ci.example.org/log'])
    for (let attempt = 0; attempt < 2; attempt++) {
      await copy()()
      const fallback = JSON.stringify(show())
      assert.match(fallback, /复制失败|无法复制/)
      assert.ok(fallback.includes(JSON.stringify(copied[attempt])))
    }
    allow = true
    await copy()()
    assert.match(JSON.stringify(show()), /已复制/)
    assert.doesNotMatch(JSON.stringify(show()), /复制失败|无法复制/)
    const oldCopy = copy()
    const oldLog = log().onPress
    checkout = { ...head, branch: 'new' }
    await oldCopy()
    const changed = JSON.stringify(show())
    assert.doesNotMatch(changed, /topic|已复制|no log|复制修复说明|打开日志/)
    assert.match(changed, /new.*工作区已切换/)
    await tick()
    assert.equal(prReads, 1)
    await oldLog()
    assert.equal(opened.length, 1)
    assert.equal(copied.length, 3)
    show().props.right.props.onPress()
    show()
    await tick()
    for (const change of [() => { source.sessionId = 'two' }, () => { source.client = { ...client } },
      () => show().props.right.props.onPress()]) {
      const previous = copy()
      delayed = {}
      const pending = previous()
      previous()
      const request = delayed
      delayed = null
      change()
      assert.doesNotMatch(JSON.stringify(show()), /复制修复说明|打开日志/)
      assert.equal(request.signal.aborted, true)
      request.resolve(checkout)
      await pending
      await tick()
      assert.equal(typeof copy(), 'function')
      await previous()
      assert.equal(copied.length, 3)
    }
    const detached = sheet.render({ git: page.render(source).git, onClose() {}, reload() {} })
    assert.match(JSON.stringify(detached), /no log.*build/)
    assert.doesNotMatch(JSON.stringify(detached), /复制修复说明|打开日志/)
    sheet.dispose()
    page.dispose()
  `)
})

test('H5 verifies once before offering a real log link, with manual copy, retry and cancellation', () => {
  phoneScreen(`
    const { renderToStaticMarkup } = require('react-dom/server')
    const { Text: WebText } = require('react-native-web')
    const opened = [], requests = [], copies = []
    globalThis.window = { open: (...args) => opened.push(args) }
    mock.module('react-native', () => ({
      View: 'View', Pressable: 'Pressable', Platform: { OS: 'web' },
      Linking: { openURL: url => opened.push(url) },
    }))
    mock.module('expo-clipboard', () => ({
      setStringAsync: text => new Promise((resolve, reject) => copies.push({ text, resolve, reject })),
    }))
    const { GitSheet } = require('./src/ui/chat/ChatDetails')
    const url = 'https://ci.example.org/build/7'
    const head = { state: 'ok', branch: 'main', headSha: 'a'.repeat(40), revision: 'b'.repeat(64), repository: 'org/repo' }
    const git = { ...head, pr: { state: 'ok', number: 6, review: 'pending', merge: 'blocked',
      checks: { passed: 1, pending: 0, failed: 1, unknown: 0 },
      checkDetails: [{ name: 'build', status: 'failed', url }, { name: 'other', status: 'passed', url: 'javascript:alert(1)' }] } }
    const client = { get(path, { signal }) {
      if (path.endsWith('git-info')) return Promise.resolve({})
      assert.ok(path.endsWith('/workspace/git'))
      return new Promise((resolve, reject) => requests.push({ signal, resolve, reject }))
    } }
    const sheet = screen(GitSheet)
    const input = { git, client, sessionId: 'one', onClose() {}, reload() {} }
    const show = () => sheet.render(input)
    const check = () => find(show(), 'Pressable').props.onPress
    const copy = () => find(show(), 'TextButton', '复制链接')?.props.onPress
    const start = check()
    const failed = start()
    await start()
    assert.equal(requests.length, 1)
    assert.doesNotMatch(JSON.stringify(show()), /href|javascript:|复制链接/)
    requests[0].reject(Error('offline'))
    await failed
    assert.match(JSON.stringify(show()), /无法核对/)
    assert.equal(copy(), undefined)
    const ready = check()()
    requests[1].resolve(head)
    await ready
    assert.deepEqual(opened, [])
    assert.deepEqual(copies, [])
    const links = []
    function collect(node) {
      if (node?.type === 'Text' && node.props.href) links.push(node.props)
      for (const child of [node?.props?.children].flat(Infinity)) if (child?.props) collect(child)
    }
    collect(show())
    assert.equal(links.length, 1)
    const html = renderToStaticMarkup(React.createElement(WebText, links[0]))
    assert.ok(html.startsWith('<a ') && html.includes('href="' + url + '"'))
    assert.ok(html.includes('target="_blank"') && html.includes('rel="noopener noreferrer"'))
    const copyLink = copy()
    const denied = copyLink()
    await copyLink()
    assert.equal(copies.length, 1)
    assert.equal(copies[0].text, url)
    assert.equal(requests.length, 2)
    copies[0].reject(Error('denied'))
    await denied
    assert.match(JSON.stringify(show()), /长按.*链接/)
    const retry = copy()()
    copies[1].resolve(true)
    await retry
    assert.match(JSON.stringify(show()), /已复制.*链接/)
    const pending = copy()()
    input.sessionId = 'two'
    show()
    copies[2].resolve(false)
    await pending
    await copyLink()
    assert.equal(copies.length, 3)
    assert.doesNotMatch(JSON.stringify(show()), /href|复制链接|已复制|长按/)
    const closing = check()()
    show().props.onClose()
    assert.equal(requests[2].signal.aborted, true)
    requests[2].resolve(head)
    await closing
    assert.doesNotMatch(JSON.stringify(show()), /href|复制链接/)
    assert.deepEqual(opened, [])
    sheet.dispose()
  `)
})

test('the Git sheet distinguishes pending and active worktrees and removes old paths on owner change', () => {
  phoneScreen(`
    mock.module('expo-clipboard', () => ({}))
    const { GitSheet } = require('./src/ui/chat/ChatDetails')
    const requests = []
    const client = { get: (path, {signal}) => new Promise(resolve => requests.push({ path, signal, resolve })) }
    const page = screen(GitSheet)
    const input = { client, sessionId: 'git-1', git: { state: 'ok', branch: 'main' }, onClose() {}, reload() {} }
    const data = { workDir: '/base', worktree: { enabled: true, path: null, plannedPath: '/tree', sourceWorkDir: '/base', branch: 'feature' } }
    page.render(input)
    assert.equal(requests[0].path, '/api/sessions/git-1/git-info')
    requests[0].resolve(data)
    await tick()
    const planned = JSON.stringify(page.render(input))
    assert.match(planned, /待创建/)
    assert.match(planned, /feature/)
    assert.match(planned, /\\/base/)
    const next = { ...input, client: { ...client } }
    assert.doesNotMatch(JSON.stringify(page.render(next)), /feature/)
    assert.ok(requests[0].signal.aborted)
    requests[1].resolve({ ...data, workDir: '/tree', worktree: { ...data.worktree, path: '/tree' } })
    await tick()
    assert.match(JSON.stringify(page.render(next)), /当前工作树/)
    assert.match(JSON.stringify(page.render({ ...next, client: null })), /等待重新连接.*当前工作树/)
    assert.doesNotMatch(JSON.stringify(page.render({ ...next, client: null, sessionId: 'git-2' })), /当前工作树/)
    page.dispose()
  `)
})

test('context detail uses matching successful trajectory requests when an older host only exposes a TTFT sum', () => {
  phoneScreen(`
    const { useContextInspection, ContextSheet } = require('./src/ui/chat/ContextSheet')
    const requests = []
    const client = { async get(path) {
      requests.push(path)
      if (path.endsWith('/trajectory')) return {
        rows: [
          { kind: 'assistant', requestId: 'a', ttftMs: 0, toolOnly: true },
          { kind: 'assistant', requestId: 'b' }, { kind: 'assistant', requestId: 'b' },
          { kind: 'assistant', requestId: 'failed', isError: true, ttftMs: 700 },
          { kind: 'assistant', ttftMs: 4000 },
        ],
        requestMetrics: [{ requestId: 'b', ttftMs: 150 }, { requestId: 'other', ttftMs: 800 }],
      }
      return { usage: { totalOutputTokens: 10, totalTtftDuration: 4100 } }
    } }
    const page = screen(useContextInspection)
    const input = { client, sessionId: 'same', active: true, requestMetrics: true }
    page.render(input)
    await tick()
    page.render(input)
    await tick()
    const result = page.render(input)
    assert.deepEqual(result.stats.latency, { average: 75, count: 2, last: 150, recent: true })
    assert.equal(requests.filter(path => path.includes('trajectory')).length, 1)
    const sheet = ContextSheet({ ...result, visible: true, summary: { source: null } })
    assert.match(JSON.stringify(sheet), /75 ms/)
    assert.match(JSON.stringify(sheet), /150 ms/)
    assert.equal(page.render({ ...input, sessionId: 'other' }).stats, null)
    page.dispose()
  `)
})

test('workflow details show the slot, skip, interruption and actual failure independently', () => {
  phoneScreen(`
    mock.module('expo-clipboard', () => ({}))
    const { WorkflowSheet } = require('./src/ui/chat/ChatDetails')
    const { workflowEvent } = require('./src/core/chatWorkflows')
    const sheet = screen(WorkflowSheet)
    const task = { taskId: 'task', workflowRunId: 'wf_1', workflowName: '检查' }
    const agent = { type: 'workflow_agent', state: 'start', queuedAt: 10 }
    const progress = [
      { ...agent, index: 1, label: '格式' },
      { ...agent, index: 2, label: '清单', state: 'progress', startedAt: 20 },
      { ...agent, index: 3, label: '跳读', state: 'error', skipped: true, error: 'skipped by user' },
      { ...agent, index: 4, label: '编译', state: 'error', error: 'compile error' },
      { ...agent, index: 5, label: '上次', state: 'done', cached: true },
    ]
    const live = workflowEvent([], 'task_progress', { ...task, workflowProgress: progress })
    const render = runs => {
      const node = sheet.render({ sessionId: 's', runs, backgroundKey: '', syncEpoch: 1 })
      const item = node.props.children.flat().find(child => child?.props?.run)
      const card = screen(item.type)
      const output = card.render(item.props)
      card.dispose()
      return output
    }
    const waiting = JSON.stringify(render(live))
    assert.match(waiting, /格式 · 排队中/)
    assert.match(waiting, /清单 · 运行中/)
    const stopped = render(workflowEvent(live, 'task_notification', { ...task, status: 'stopped', summary: '整轮停止' }))
    const output = JSON.stringify(stopped)
    for (const label of ['格式 · 未启动', '清单 · 已中断', '跳读 · 已跳过', '编译 · 失败', 'compile error', '上次 · 已缓存']) {
      assert.ok(output.includes(label), label)
    }
    assert.doesNotMatch(output, /skipped by user|查看成员记录/)
    assert.equal(find(stopped, 'Callout').props.tone, 'info')
    sheet.dispose()
  `)
})

test('the chat hooks ignore late results across hosts, recover after refresh and dispose in-flight reads', () => {
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    const React = require('react')
    let cursor, slots = [], effects, cleanup = []
    const unchanged = (previous, deps) => previous && deps.every((value, index) => Object.is(previous[index], value))
    mock.module('react', () => ({
      ...React, default: React,
      useState(initial) {
        const index = cursor++
        if (!(index in slots)) slots[index] = initial
        return [slots[index], next => slots[index] = typeof next === 'function' ? next(slots[index]) : next]
      },
      useEffect: (run, deps) => effects.push({ run, deps }),
      useLayoutEffect: (run, deps) => effects.push({ run, deps }),
      useRef(initial) {
        const index = cursor++
        return slots[index] ??= { current: initial }
      },
      useMemo(fn, deps) {
        const index = cursor++
        if (!unchanged(slots[index]?.deps, deps)) slots[index] = { deps, value: fn() }
        return slots[index].value
      },
      useCallback: fn => fn,
    }))
    mock.module('react-native', () => ({ View: 'View', Pressable: 'Pressable' }))
    mock.module('expo-clipboard', () => ({}))
    mock.module('./src/ui/Text', () => ({ Text: 'Text' }))
    mock.module('./src/ui/DetentSheet', () => ({ DetentSheet: 'DetentSheet' }))
    mock.module('./src/ui/kit', () => ({
      useColors: () => ({}), Sheet: 'Sheet', Card: 'Card', TextButton: 'TextButton', Mono: 'Mono',
      Spinner: 'Spinner', Icon: 'Icon', Callout: 'Callout', Button: 'Button',
    }))
    const { useChatGit, WorkflowSheet, GitSheet } = require('./src/ui/chat/ChatDetails')
    const { useContextInspection, ContextSheet } = require('./src/ui/chat/ContextSheet')
    const { contextSummary } = require('./src/ui/chat/contextUsage')
    const requests = []
    function host(id) {
      return { host: { id, auth: 'lan' }, get: (path, { signal }) => new Promise(resolve => requests.push({ id, path, signal, resolve })) }
    }
    function render(client) {
      cursor = 0
      effects = []
      const target = { client, sessionId: 'same', syncEpoch: 1 }
      const git = useChatGit({ ...target, details: true })
      const context = useContextInspection({ ...target, active: true, runtimeUsage: { runId: 'run', seq: 1 } })
      const workflow = WorkflowSheet({ ...target, backgroundKey: '', onClose() {} })
      cleanup = effects.map(({ run, deps }, index) => {
        const previous = cleanup[index]
        if (unchanged(previous?.deps, deps)) return previous
        previous?.dispose?.()
        return { deps, dispose: run() }
      })
      return { git, context, workflow }
    }
    const a = host('a'), b = host('b')
    const head = { state: 'ok', branch: 'main', headSha: 'a'.repeat(40), revision: '1'.repeat(64), repository: 'org/project' }
    const get = (id, fragment) => requests.findLast(item => item.id === id && item.path.includes(fragment))
    const row = (id, name) => ({ runs: [{ runId: 'wf_1', workflowName: name, taskId: 't', status: 'completed' }] })
    const data = n => ({ runtimeUsage: {
      contextUsed: n, contextSize: 100, cost: { amount: 0.03, currency: 'EUR' },
      sessionUsage: { inputTokens: 25, outputTokens: 32 },
    } })
    const tick = () => Bun.sleep(0)
    render(a)
    assert.equal(requests.length, 3, 'native context and counters come from one inspection')
    get('a', 'workspace/git').resolve(head)
    await tick()
    const late = get('a', '?pr=')
    assert.ok(late)
    const switching = render(b)
    assert.ok(requests.filter(request => request.id === 'a').every(request => request.signal.aborted))
    assert.equal(switching.context.snapshot, null)
    assert.equal(switching.git.branch, null)
    get('b', 'workspace/git').resolve({ ...head, branch: 'release', repository: null })
    get('b', 'inspection').resolve(data(20))
    get('b', 'session-runs').resolve(row('b', 'Current'))
    await tick()
    late.resolve({ ...head, pr: { state: 'offline' } })
    get('a', 'inspection').resolve(data(99))
    get('a', 'session-runs').resolve(row('a', 'Stale'))
    await tick()
    const active = render(b)
    assert.equal(active.context.snapshot.used, 20)
    assert.equal(active.context.stats.cost, '0.03 EUR')
    assert.equal(active.git.branch, 'release')
    assert.match(JSON.stringify(GitSheet({ ...active.git, onClose() {} })), /release/)
    assert.match(JSON.stringify(active.workflow), /Current/)
    assert.doesNotMatch(JSON.stringify(active.workflow), /Stale/)
    const sheet = ContextSheet({ ...active.context, summary: contextSummary(active.context), visible: true, onClose() {} })
    assert.match(JSON.stringify(sheet), /0.03 EUR/)
    active.git.reload()
    active.context.reload()
    active.workflow.props.right.props.onPress()
    render(b)
    const pending = requests.slice(-3)
    assert.ok(pending.every(request => !request.signal.aborted))
    for (const effect of cleanup) effect.dispose?.()
    assert.ok(pending.every(request => request.signal.aborted))
  `
  execFileSync(process.execPath, ['--no-env-file', '-e', script], {
    cwd: new URL('../../../', import.meta.url), stdio: ['ignore', 'pipe', 'inherit'],
  })
})
