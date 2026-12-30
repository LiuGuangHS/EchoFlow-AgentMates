import { test } from 'bun:test'
import { phoneScreen } from '../test/phoneScreen'

const setup = `
  let focused = true
  mock.module('expo-router', () => ({
    useFocusEffect: fn => effect(() => focused ? fn() : undefined, [focused, fn]),
  }))
  const { ApiError } = require('./src/core/client')
  const { useRemoteHostStatus } = require('./src/ui/computer/useRemoteHostStatus')
  const pending = []
  const client = {
    remoteHostStatus(signal) {
      const request = Promise.withResolvers()
      pending.push({ ...request, signal })
      return request.promise
    },
  }
  const check = { state: 'online', expiresAt: Date.now() + 60000 }
  const result = { im: true, extensions: true, running: ['wechat'], expiresAt: check.expiresAt }
  const page = screen(target => useRemoteHostStatus(target, check, Date.now()))
  const read = () => page.render(client)
  const visibility = state => {
    AppState.currentState = state
    listeners.get('change')?.(state)
  }
`

test('首进、连通轮询和未点击时的前后台切换均不握手，点击后失焦清空并在返回时重验', () => {
  phoneScreen(setup + `
    read()
    visibility('background')
    visibility('active')
    focused = false
    read()
    focused = true
    read()
    assert.equal(pending.length, 0)
    read().refresh()
    pending[0].resolve(result)
    await tick()
    check.checkedAt = Date.now()
    assert.equal(read().status, result)
    visibility('inactive')
    visibility('active')
    assert.equal(pending.length, 1)
    visibility('background')
    assert.equal(read().status, undefined)
    assert.ok(pending[0].signal.aborted)
    visibility('active')
    assert.equal(read().loading, true)
    assert.equal(pending.length, 2)
    focused = false
    read()
    assert.ok(pending[1].signal.aborted)
    assert.equal(read().loading, false)
    read().refresh()
    assert.equal(pending.length, 2)
    focused = true
    read()
    assert.equal(pending.length, 3)
    pending[2].resolve({ ...result, im: false, running: [] })
    pending[1].resolve(result)
    await tick()
    assert.equal(read().status.im, false)
    check.state = 'unauthorized'
    assert.equal(read().status, undefined)
    assert.ok(pending[2].signal.aborted)
    page.dispose()
    assert.equal(listeners.size, 0)
  `)
})

test('A→B→A、刷新和移除会中止旧代次，迟到的成功和撤权都不能覆盖新结果', () => {
  phoneScreen(setup + `
    const stale = read().refresh
    stale()
    page.render({ ...client })
    read()
    stale()
    assert.equal(pending.length, 1)
    assert.ok(pending[0].signal.aborted)
    read().refresh()
    read().refresh()
    assert.ok(pending[1].signal.aborted)
    const latest = { ...result, running: ['slack'] }
    pending[2].resolve(latest)
    pending[1].reject(new ApiError('old', 401))
    pending[0].resolve(result)
    await tick()
    assert.equal(read().status, latest)
    read().refresh()
    read().cancel()
    assert.ok(pending[3].signal.aborted)
    pending[3].resolve(result)
    await tick()
    assert.equal(read().status, undefined)
    page.dispose()
  `)
})

test('长配对分段计时，过期即隐藏数据并终止在途读取', () => {
  phoneScreen(setup + `
    let now = 1000
    Date.now = () => now
    const timers = new Map()
    globalThis.setTimeout = (fn, delay) => {
      timers.set(fn, delay)
      return fn
    }
    globalThis.clearTimeout = fn => timers.delete(fn)
    const advance = delay => {
      const [[fn, wait]] = timers
      assert.equal(wait, delay)
      timers.delete(fn)
      now += delay
      fn()
    }
    check.expiresAt = now + 2147483647 + 500
    const promise = read().refresh()
    pending[0].resolve({ ...result, expiresAt: check.expiresAt })
    await promise
    advance(2147483647)
    assert.ok(read().status)
    advance(500)
    assert.equal(read().status, undefined)
    assert.equal(read().expired, true)
    assert.equal(timers.size, 0)
    check.expiresAt = now + 80
    read().refresh()
    advance(80)
    assert.ok(pending[1].signal.aborted)
    pending[1].resolve(result)
    await tick()
    assert.equal(read().status, undefined)
    assert.equal(read().expired, true)
    page.dispose()
    assert.equal(timers.size, 0)
  `)
})

test('失效、拒绝、身份变化、旧主机、离线、超时、异常回执分开说明并丢弃旧值和服务端文本', () => {
  phoneScreen(setup + `
    for (const [status, code, message] of [
      [403, undefined, '不允许'], [409, undefined, '已变更'], [404, undefined, '版本不支持'],
      [426, undefined, '版本不支持'], [0, 'NETWORK_ERROR', '无法连接'], [0, 'TIMEOUT', '超时'],
      [200, 'INVALID_RESPONSE', '无效'], [401, undefined, '重新配对'],
    ]) {
      const success = read().refresh()
      pending.at(-1).resolve(result)
      await success
      assert.equal(read().status, result)
      const failure = read().refresh()
      assert.equal(read().status, undefined)
      pending.at(-1).reject(new ApiError('private', status, code))
      await failure
      assert.equal(read().status, undefined)
      assert.ok(read().error.includes(message))
      assert.ok(!read().error.includes('private'))
    }
    const count = pending.length
    visibility('background')
    visibility('active')
    assert.equal(pending.length, count)
    page.dispose()
  `)
})
