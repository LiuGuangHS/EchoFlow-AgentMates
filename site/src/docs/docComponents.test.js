import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'postcss'
import { createServer } from 'vite'

test('long English shortcuts can use the full desktop sidebar without squeezing the drawer', async () => {
  const styles = parse(await readFile(new URL('./doc-wandor.css', import.meta.url), 'utf8'))
  const columns = new Map()
  styles.walkRules(rule => {
    rule.walkDecls('grid-template-columns', declaration => columns.set(rule.selector, declaration.value))
  })
  assert.equal(columns.get('.docs-site .doc-nav__shortcuts'), 'repeat(2, minmax(0, 1fr))')
  assert.equal(columns.get('.doc-layout > .doc-nav:lang(en) .doc-nav__shortcuts'), 'minmax(0, 1fr)')
})

test('narrow step paragraphs wrap long model names inside the text column', async () => {
  const styles = parse(await readFile(new URL('./doc-wandor.css', import.meta.url), 'utf8'))
  const wrapping = []
  styles.walkRules('.docs-site .doc-steps > ol > li > p', rule => {
    rule.walkDecls('overflow-wrap', declaration => {
      wrapping.push([rule.parent.name, rule.parent.params, declaration.value])
    })
  })
  assert.deepEqual(wrapping, [['media', '(max-width: 620px)', 'anywhere']])
})

test('document cards use SPA navigation only for internal routes', async t => {
  const vite = await createServer({
    root: fileURLToPath(new URL('../../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  t.after(() => vite.close())
  const { DocCardGroup } = await vite.ssrLoadModule('/src/docs/DocCardGroup.tsx')
  const navigated = []
  const cards = [
    { href: '/start/models', route: '/start/models', title: 'Models' },
    { href: '/start/diagram.html', title: 'Static diagram' },
    { href: '#section', title: 'Section' },
    { href: 'https://example.test', title: 'External', external: true },
  ]
  const group = DocCardGroup({ label: 'Related documentation', cards, onNavigate: route => navigated.push(route) })
  const anchors = group.props.children
  const event = () => ({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true } })

  const internal = event()
  anchors[0].props.onClick(internal)
  assert.equal(internal.defaultPrevented, true)
  assert.deepEqual(navigated, ['/start/models'])
  for (const anchor of anchors.slice(1)) {
    const click = event()
    anchor.props.onClick(click)
    assert.equal(click.defaultPrevented, false)
  }
  const modified = { ...event(), ctrlKey: true }
  anchors[0].props.onClick(modified)
  assert.equal(modified.defaultPrevented, false)
  assert.deepEqual(navigated, ['/start/models'])
  assert.equal(anchors[3].props.target, '_blank')
})
