import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { parse } from 'postcss'

const header = parse(await readFile(new URL('./header.css', import.meta.url), 'utf8'))

test('the brand can give space to header controls on both sides of the menu breakpoints', () => {
  for (const width of [320, 360, 620, 621, 900, 901]) {
    const style = {}
    header.walkRules('.site-brand', rule => {
      const max = rule.parent.params?.match(/max-width:\s*(\d+)px/)
      if (max && width > Number(max[1])) return
      rule.walkDecls(({ prop, value }) => { style[prop] = value })
    })
    assert.notEqual(style['flex-shrink'] ?? (style.flex === 'none' ? '0' : '1'), '0', String(width))
    assert.equal(style['flex-wrap'], 'wrap', String(width))
  }
})
