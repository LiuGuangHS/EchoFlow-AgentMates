import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import searchIndex from '../generated/search-index.js'
import { highlightParts, queryTerms, searchEntries, shouldOpenSearchResult } from './searchResults.js'

const index = [
  { l: 'en', p: '/en/body', t: 'Overview', x: 'Configure desktop agents and models.' },
  { l: 'en', p: '/en/title', t: 'Desktop agents', d: 'Configure a model.' },
  { l: 'zh', p: '/zh', t: 'Desktop agents' },
  { l: 'en', p: '/en/partial', t: 'Desktop' }
]

test('search keeps locale, requires every term and ranks title matches above body', () => {
  const result = searchEntries(index, 'en', queryTerms('  Desktop agents desktop  '), 1)
  assert.equal(result.total, 2)
  assert.equal(result.results.length, 1)
  assert.equal(result.results[0].path, '/en/title')
  assert.deepEqual(searchEntries(index, 'en', []), { results: [], total: 0 })
})

test('body-only matches expose the matched context without an unnecessary trailing ellipsis', () => {
  const result = searchEntries(index, 'en', ['models'])
  assert.equal(result.results[0].excerpt, 'Configure desktop agents and models.')
})

test('highlights literal punctuation, preserves case and merges overlapping terms', () => {
  assert.deepEqual(highlightParts('Use C++ and desktop agents.', ['c++', 'desktop', 'desktop agents']), [
    { text: 'Use ', match: false },
    { text: 'C++', match: true },
    { text: ' and ', match: false },
    { text: 'desktop agents', match: true },
    { text: '.', match: false }
  ])
  assert.equal(highlightParts('<script>安全</script>', ['安全']).map((part) => part.text).join(''), '<script>安全</script>')
})

test('Enter opens selected results only from the combobox or an option, never close or clear controls', () => {
  const target = (role) => ({ getAttribute: () => role })
  assert.equal(shouldOpenSearchResult('Enter', target('combobox')), true)
  assert.equal(shouldOpenSearchResult('Enter', target('option')), true)
  assert.equal(shouldOpenSearchResult('Enter', target('listbox')), false)
  assert.equal(shouldOpenSearchResult('Enter', target('button')), false)
  assert.equal(shouldOpenSearchResult('Enter', target(null)), false)
  assert.equal(shouldOpenSearchResult('Escape', target('combobox')), false)
})

test('typing a space or confirming an IME composition keeps the search open', () => {
  const input = { getAttribute: () => 'combobox' }
  assert.equal(shouldOpenSearchResult(' ', input), false)
  assert.equal(shouldOpenSearchResult('Enter', input, true), false)
})

test('search yields focus only after navigating to a different document', async t => {
  const { createServer } = await import('vite')
  const vite = await createServer({
    root: fileURLToPath(new URL('../../', import.meta.url)),
    base: '/preview/',
    configFile: false,
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    plugins: [{
      name: 'capture-search-modal',
      enforce: 'pre',
      load(id) {
        if (id.endsWith('/ui/Modal.tsx')) return `
          export let dialog
          export function Modal(props) {
            dialog = props
            return null
          }
        `
      }
    }]
  })
  t.after(() => vite.close())
  const { default: SearchDialog } = await vite.ssrLoadModule('/src/components/SearchDialog.jsx')
  const modal = await vite.ssrLoadModule('/src/components/ui/Modal.tsx')
  const location = new URL('https://docs.invalid/')
  const history = { pushState(_, title, href) { location.href = new URL(href, location).href } }
  const browser = Object.assign(new EventTarget(), { location, history })
  for (const [name, value] of Object.entries({ window: browser, PopStateEvent: Event })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous)
      else delete globalThis[name]
    })
  }

  function restoresFocus(from, target) {
    location.href = new URL(from, location).href
    const onClose = t.mock.fn()
    renderToStaticMarkup(createElement(SearchDialog, { onClose }))
    const { children, finalFocus = true } = modal.dialog
    if (target) {
      const list = children.props.children.find(child => typeof child.props.children === 'function')
      list.props.children({ path: target, title: 'Result' }, 0).props.onClick()
    } else {
      modal.dialog.onClose()
    }
    assert.equal(onClose.mock.callCount(), 1)
    return typeof finalFocus === 'function' ? finalFocus('keyboard') : finalFocus
  }

  assert.equal(restoresFocus('/preview/im'), true, 'dismissal')
  assert.equal(restoresFocus('/preview/im', '/im'), true, 'same result')
  assert.equal(restoresFocus('/preview/im/?q=old#start', '/im#other'), true, 'same document')
  assert.equal(restoresFocus('/preview/im', '#section'), true, 'anchor only')
  assert.equal(restoresFocus('/preview/', '/im'), true, 'outside the docs')
  assert.equal(restoresFocus('/preview/im', '/missing'), true, 'unknown result')
  for (const redirect of ['/preview/im', '/preview/start']) {
    browser.addEventListener('popstate', () => { location.pathname = redirect }, { once: true })
    assert.equal(restoresFocus('/preview/im', '/desktop/schedule'), true, 'selected result was not reached')
  }
  assert.equal(restoresFocus('/preview/im', '/desktop/schedule'), false)
  assert.equal(restoresFocus('/preview/en/desktop/schedule', '/en/im'), false)
})

test('Chinese tutorial aliases rank the intended guide first', () => {
  const queries = [
    ['账号', '/start/account'],
    ['帐号', '/start/account'],
    ['注册', '/start/account'],
    ['主站', '/start/account'],
    ['登录并使用福利', '/start/account'],
    ['手动绑定', '/start/account'],
    ['主站计费模型', '/start/account'],
    ['专线', '/start/account'],
    ['SiHub 令牌', '/start/account'],
    ['SiHub OAuth', '/start/account'],
    ['登录并使用', '/start/account'],
    ['切换账号', '/start/account'],
    ['登录失败', '/start/troubleshooting'],
    ['授权失败', '/start/troubleshooting'],
    ['401', '/start/troubleshooting'],
    ['403', '/start/troubleshooting'],
    ['API Key invalid', '/start/troubleshooting'],
    ['模型配置', '/start/models'],
    ['服务商', '/start/models'],
    ['API Key', '/start/models'],
    ['手机连接', '/mobile'],
    ['扫码', '/mobile'],
    ['H5', '/desktop/remote'],
    ['Lark', '/im/feishu'],
    ['Feishu', '/im/feishu'],
    ['飞书', '/im/feishu'],
    ['/stop', '/im'],
    ['独立部署', '/desktop/standalone'],
    ['独立服务', '/desktop/standalone'],
    ['技能', '/desktop/skills'],
    ['记忆', '/internals/memory']
  ]
  for (const [query, path] of queries) {
    const result = searchEntries(searchIndex, 'zh', queryTerms(query), 5)
    assert.ok(result.total > 0, query)
    assert.equal(result.results[0].path, path, query)
  }
})

test('English tutorial aliases mirror the Chinese ranking', () => {
  const queries = [
    ['account', '/en/start/account'],
    ['register', '/en/start/account'],
    ['SiHub Main', '/en/start/account'],
    ['Sign in for free models', '/en/start/account'],
    ['Manual binding', '/en/start/account'],
    ['Paid main models', '/en/start/account'],
    ['SiHub Dedicated', '/en/start/account'],
    ['SiHub tokens', '/en/start/account'],
    ['SiHub OAuth', '/en/start/account'],
    ['Sign in and start', '/en/start/account'],
    ['Switch account', '/en/start/account'],
    ['login failed', '/en/start/troubleshooting'],
    ['authorization failed', '/en/start/troubleshooting'],
    ['401', '/en/start/troubleshooting'],
    ['403', '/en/start/troubleshooting'],
    ['API Key invalid', '/en/start/troubleshooting'],
    ['model settings', '/en/start/models'],
    ['provider', '/en/start/models'],
    ['API Key', '/en/start/models'],
    ['phone connection', '/en/mobile'],
    ['scan QR', '/en/mobile'],
    ['H5', '/en/desktop/remote'],
    ['lArK', '/en/im/feishu'],
    ['Feishu', '/en/im/feishu'],
    ['飞书', '/en/im/feishu'],
    ['/stop', '/en/im'],
    ['standalone server', '/en/desktop/standalone'],
    ['skills', '/en/desktop/skills'],
    ['memory', '/en/internals/memory']
  ]
  for (const [query, path] of queries) {
    const result = searchEntries(searchIndex, 'en', queryTerms(query), 5)
    assert.ok(result.total > 0, query)
    assert.equal(result.results[0].path, path, query)
  }
})

test('authentication failure queries surface both account and troubleshooting guides', () => {
  for (const query of ['登录失败', '授权失败', '401', '403']) {
    const paths = searchEntries(searchIndex, 'zh', queryTerms(query)).results.map((result) => result.path)
    assert.ok(paths.includes('/start/account'), query)
    assert.ok(paths.includes('/start/troubleshooting'), query)
  }
  for (const query of ['login failed', 'authorization failed', '401', '403']) {
    const paths = searchEntries(searchIndex, 'en', queryTerms(query)).results.map((result) => result.path)
    assert.ok(paths.includes('/en/start/account'), query)
    assert.ok(paths.includes('/en/start/troubleshooting'), query)
  }
})

test('SiHub keeps registration and token aliases alongside both sign-in methods', () => {
  for (const [locale, path, aliases] of [
    ['zh', '/start/account', ['注册', '令牌', 'token', 'api key invalid', '主站', '专线', '福利模型']],
    ['en', '/en/start/account', ['register', 'token', 'tokens', 'main site', 'dedicated', 'free models']]
  ]) {
    const entry = [{ l: locale, p: path, t: 'EchoFlow SiHub' }]
    for (const query of [...aliases, 'desktop-auth', 'oauth', 'pkce']) {
      assert.equal(searchEntries(entry, locale, queryTerms(query)).results[0]?.path, path, query)
    }
    for (const query of ['browser', '浏览器']) {
      assert.equal(searchEntries(entry, locale, [query]).total, 0)
    }
  }
})

test('alias searches keep multi-word requirements, limit, total and excerpt', () => {
  assert.equal(searchEntries(searchIndex, 'zh', queryTerms('模型配置 服务商')).results[0].path, '/start/models')
  assert.equal(searchEntries(searchIndex, 'zh', queryTerms('手机连接 扫码')).results[0].path, '/mobile')
  assert.equal(searchEntries(searchIndex, 'en', queryTerms('model settings provider')).results[0].path, '/en/start/models')
  assert.deepEqual(searchEntries(searchIndex, 'zh', queryTerms('登录失败 区块链')), { results: [], total: 0 })

  const all = searchEntries(searchIndex, 'zh', queryTerms('登录失败'))
  const limited = searchEntries(searchIndex, 'zh', queryTerms('登录失败'), 1)
  assert.ok(all.total >= 2)
  assert.equal(limited.total, all.total)
  assert.equal(limited.results.length, 1)
  assert.equal(limited.results[0].path, '/start/troubleshooting')
  assert.ok(limited.results[0].excerpt.length > 0)
})

test('literal title matches still outrank alias matches', () => {
  assert.equal(searchEntries(searchIndex, 'zh', queryTerms('H5')).results[0].path, '/desktop/remote')
  assert.equal(searchEntries(searchIndex, 'en', queryTerms('H5')).results[0].path, '/en/desktop/remote')
  assert.equal(searchEntries(searchIndex, 'zh', queryTerms('技能')).results[0].path, '/desktop/skills')
  assert.equal(searchEntries(searchIndex, 'en', queryTerms('memory')).results[0].path, '/en/internals/memory')
})

test('aliases stay inside the requested locale and unrelated words do not match', () => {
  assert.ok(searchEntries(searchIndex, 'zh', queryTerms('账号')).results.every((result) => !result.path.startsWith('/en')))
  assert.ok(searchEntries(searchIndex, 'en', queryTerms('account')).results.every((result) => result.path.startsWith('/en')))
  assert.equal(searchEntries(searchIndex, 'en', queryTerms('帐号')).total, 0)
  assert.equal(searchEntries(searchIndex, 'zh', queryTerms('authorization failed')).total, 0)
  for (const [locale, query] of [['zh', '区块链'], ['zh', '量子计算'], ['en', 'blockchain'], ['en', 'quantum computing']]) {
    assert.deepEqual(searchEntries(searchIndex, locale, queryTerms(query)), { results: [], total: 0 }, query)
  }
})

test('connection aliases rank the page that owns the topic', () => {
  assert.equal(searchEntries(searchIndex, 'zh', queryTerms('远程连接')).results[0].path, '/desktop/remote')
  assert.equal(searchEntries(searchIndex, 'en', queryTerms('remote')).results[0].path, '/en/desktop/remote')
  assert.equal(searchEntries(searchIndex, 'zh', queryTerms('手机连接')).results[0].path, '/mobile')
  assert.equal(searchEntries(searchIndex, 'en', queryTerms('phone connection')).results[0].path, '/en/mobile')
  assert.equal(searchEntries(searchIndex, 'zh', queryTerms('im 接力')).results[0].path, '/desktop/remote')
  assert.equal(searchEntries(searchIndex, 'en', queryTerms('im relay')).results[0].path, '/en/desktop/remote')
})

test('trimmed aliases stop injecting unrelated tutorial pages', () => {
  for (const query of ['limit', 'image']) {
    const paths = searchEntries(searchIndex, 'en', queryTerms(query), 20).results.map((result) => result.path)
    assert.ok(!paths.includes('/en/desktop/remote'), query)
    assert.ok(!paths.includes('/en/desktop/skills'), query)
    assert.ok(!paths.includes('/en/internals/memory'), query)
  }
})

test('browser searches prioritize remote access and show the literal SiHub sign-in context', () => {
  const results = searchEntries(searchIndex, 'en', queryTerms('browser'), 20).results
  assert.equal(results[0].path, '/en/desktop/remote')
  const account = results.find(result => result.path === '/en/start/account')
  assert.match(account.excerpt, /system browser/i)
})
