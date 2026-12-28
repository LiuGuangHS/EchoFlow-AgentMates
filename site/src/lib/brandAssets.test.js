import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'
import product from '../../../brand/product.json' with { type: 'json' }

const read = (relative) => readFile(new URL(relative, import.meta.url))

test('the shared wordmark link reads as the official name in both languages', async t => {
  const vite = await createServer({
    root: fileURLToPath(new URL('../../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true }
  })
  t.after(() => vite.close())
  const { Brand } = await vite.ssrLoadModule('/src/components/navigation/Brand.tsx')
  for (const href of ['/', '/en']) {
    const html = renderToStaticMarkup(createElement(Brand, { href }))
    assert.equal(html.replace(/<[^>]+>/g, ''), product.name)
    assert.ok(html.includes(`href="${href}"`))
    assert.ok(html.includes(`<span>${product.wordmark.accent}</span>`))
  }
})

test('public brand icon and social metadata use the official desktop identity', async () => {
  assert.equal(
    (await read('../../../docs/images/app-icon.png')).equals(await read('../../../desktop/public/app-icon.png')),
    true,
    'Refresh the docs compatibility icon from desktop/public/app-icon.png'
  )
  assert.equal(
    String(await read('../../../docs/images/app-icon.svg')),
    String(await read('../../../brand/echoflow-logo.svg')),
    'Regenerate docs/images/app-icon.svg from brand/echoflow-logo.svg'
  )
  const shell = String(await read('../../index.html'))
  assert.ok(shell.includes(`property="og:site_name" content="${product.name}"`))
  assert.match(shell, /rel="icon" href="\/images\/app-icon\.svg"/)
  assert.match(shell, /property="og:image" content="https:\/\/agentmates\.echoflow\.cn\/images\/app-icon\.png"/)
  assert.match(shell, /name="twitter:card" content="summary"/)
})
