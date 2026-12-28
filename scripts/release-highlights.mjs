import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { hasProductShorthand } from './product-name.mjs'

export const readmeLocales = { 'README.md': 'en', 'README.en.md': 'en', 'README.zh-CN.md': 'zh' }
const start = '<!-- release:start -->'
const end = '<!-- release:end -->'

export function readHighlights(root, version) {
  const read = file => readFileSync(path.join(root, file), 'utf8')
  const desktopVersion = version ?? JSON.parse(read('desktop/package.json')).version
  if (!/^\d+\.\d+\.\d+$/.test(desktopVersion)) throw new Error('Invalid desktop release version')

  const tag = `v${desktopVersion}`
  const file = `release-notes/${tag}.md`
  const source = read(file).replaceAll('\r\n', '\n')
  const [title, zh, en] = source.split(/^## /m, 1)[0].trimEnd().split(/\n[ \t]*\n+/)
  if (title !== `# EchoFlow AgentMates ${tag}`) throw new Error(`${file}: expected # EchoFlow AgentMates ${tag}`)
  if (!/\p{Script=Han}/u.test(zh ?? '') || !/[a-z]/i.test(en ?? '') || /\p{Script=Han}/u.test(en)
    || [zh, en].some(line => /[\n`*<>\[\]]/.test(line))) {
    throw new Error(`${file}: start with two plain-text paragraphs, Chinese first and English second`)
  }
  if ([zh, en].some(hasProductShorthand)) {
    throw new Error(`${file}: use EchoFlow AgentMates in both summaries when naming the product`)
  }
  return { tag, file, zh, en }
}

// Validate every destination before writing, and keep the surrounding hand-edited text byte for byte.
export function readmeUpdates(root, release) {
  const updates = []
  for (const [file, locale] of Object.entries(readmeLocales)) {
    const original = readFileSync(path.join(root, file), 'utf8')
    const from = original.indexOf(start)
    const to = original.indexOf(end)
    if (from < 0 || to < from || from !== original.lastIndexOf(start) || to !== original.lastIndexOf(end)) {
      throw new Error(`${file}: expected exactly one ${start} … ${end} block`)
    }
    const label = locale === 'zh' ? '更新日志' : 'Release notes'
    const highlight = `> **[${release.tag} · ${label}](${release.file})** — ${release[locale]}`
    const newline = original.includes('\r\n') ? '\r\n' : '\n'
    const content = original.slice(0, from + start.length) + newline + highlight + newline + original.slice(to)
    if (content !== original) updates.push({ path: file, content })
  }
  return updates
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const release = readHighlights(root)
  const updates = readmeUpdates(root, release)
  if (process.argv[2] === '--write') {
    for (const file of updates) writeFileSync(path.join(root, file.path), file.content)
  } else if (updates.length) {
    throw new Error(`Outdated ${release.tag} highlights in ${updates.map(file => file.path).join(', ')}. Run bun run sync:release`)
  }
  console.log(`${release.tag} release highlights in sync.`)
}
