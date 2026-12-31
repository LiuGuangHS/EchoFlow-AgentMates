import { splitStreamingMarkdown, type StreamingMarkdownSegments } from '@/lib/streamingMarkdownSegments'
import { memo, useMemo, useCallback, useLayoutEffect, useRef } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { LoaderCircle } from 'lucide-react'
import DOMPurify from 'dompurify'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import { Lexer, Marked, Renderer, type Tokens } from 'marked'
// The `md-code-link` variant below is spelled out literally so Tailwind can see
// it; MarkdownRenderer.test.tsx asserts it against CODE_LINK_CLASS.
import {
  AUTHORED_FILE_LINK_ATTRIBUTE,
  cjkAwareAutolink,
  fileRefFromElement,
  fileLinkAttributes,
  FILE_LINK_CLASS,
  guessedFileLinkPaths,
  linkifyFilePaths,
  renderCodespan,
  unwrapFileLinks,
  unwrapGuessedFileLinks,
  type FileLinkVerifier,
} from '@/lib/markdownAutolink'
import { useFileLinkVerification } from '@/hooks/useFileLinkVerification'
import { parseFileActionHref } from '@/lib/filePathBoundary'
import { classifyPreviewLink, type PreviewLinkTarget } from '@/lib/previewLinkRouter'
import { isSafeMarkdownImageSource, normalizeMarkdownImageDestination } from '@/lib/markdownImages'
import { CodeViewer } from '../chat/CodeViewer'
import { MermaidRenderer } from '../chat/MermaidRenderer'
import { copyTextToClipboard } from '@/lib/clipboard'
import { normalizeAudioPaths, prepareMarkdownAudio } from './markdownAudio'
import { MarkdownHtml, originalMarkdownImageSource } from '@/components/markdown/MarkdownHtml'
import { t } from '../../i18n'

type Props = {
  content: string
  variant?: 'default' | 'document' | 'compact'
  className?: string
  cache?: boolean
  streaming?: boolean
  onLinkClick?: (href: PreviewLinkTarget, event: ReactMouseEvent<HTMLDivElement>) => boolean | void
  /** The caller handles context menus for explicitly named, non-previewable files. */
  fileActions?: boolean
  /**
   * Resolve every image source through a policy owned by the calling surface.
   * The workspace preview permits document-relative and remote sources, while
   * finalized assistant prose permits only session-sandboxed local paths.
   * Returning null strips the image. Without a resolver, only blob:/data:
   * sources survive.
   */
  resolveImageSrc?: (src: string) => string | null
  resolveAudioSrc?: (src: string) => string | null
  /**
   * Called when an image is clicked (not one inside a link, which belongs to the
   * link), with every image in the text in reading order — sources as they load,
   * so a viewer can show them — and the place of the one clicked. An authenticated
   * blob fallback also carries the resolved original source for stable identity.
   */
  onImageClick?: (click: MarkdownImageClick) => void
  /**
   * Check the file links guessed from code spans and prose before they look like
   * links. Until it answers they render as the plain code or text they came from,
   * and the ones it finds missing stay that way. Links the author wrote in
   * Markdown are taken at their word. Without a verifier every guess links.
   */
  fileLinkVerifier?: FileLinkVerifier
}

export type MarkdownImageClick = {
  images: Array<{ src: string; originalSrc?: string; alt: string }>
  index: number
}

type CodeBlock = {
  id: string
  code: string
  language: string | undefined
}

type MathBlock = {
  id: string
  tex: string
  displayMode: boolean
}

type HtmlPart = { content: string; guessedFilePaths: string[] }
type MathToken = Tokens.HTML & { tex: string; displayMode: boolean }

const NO_FILE_PATHS: string[] = []
const MERMAID_LANGUAGE = 'mermaid'
const PLAINTEXT_LANGUAGES = new Set(['', 'text', 'plaintext', 'plain'])
const MERMAID_DIAGRAM_START = /^(graph|flowchart|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|journey|gantt|pie|gitGraph|mindmap|timeline|requirementDiagram|quadrantChart|xychart-beta|sankey-beta|block-beta|packet-beta|architecture|kanban)\b/i
const MATH_RENDER_CACHE_LIMIT = 200
const mathRenderCache = new Map<string, string>()
const MARKDOWN_SANITIZE_CONFIG = {
  ADD_TAGS: ['use'],
  ADD_ATTR: ['xlink:href'],
  FORBID_TAGS: ['style'],
  FORBID_ATTR: ['style'],
  // Blob URLs are origin-bound object URLs. Remote network URLs are removed
  // below after sanitization, before the markup reaches the renderer.
  ALLOWED_URI_REGEXP: /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|blob):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
}

function normalizeCodeLanguage(language: string | undefined): string | undefined {
  const normalized = language?.trim().split(/\s+/)[0]?.toLowerCase()
  return normalized || undefined
}

function looksLikeMermaid(code: string): boolean {
  const firstMeaningfulLine = code
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean)

  return firstMeaningfulLine ? MERMAID_DIAGRAM_START.test(firstMeaningfulLine) : false
}

function shouldRenderAsMermaid(block: CodeBlock): boolean {
  const normalizedLanguage = normalizeCodeLanguage(block.language)

  if (normalizedLanguage === MERMAID_LANGUAGE) {
    return true
  }

  if (!PLAINTEXT_LANGUAGES.has(normalizedLanguage ?? '')) {
    return false
  }

  return looksLikeMermaid(block.code)
}

function MermaidStreamingPlaceholder() {
  return (
    <div
      data-testid="mermaid-streaming-placeholder"
      className="my-4 flex items-center justify-center rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface-container-low)] py-8"
    >
      <div className="flex items-center gap-2 text-xs text-[var(--color-text-tertiary)]">
        <LoaderCircle size={14} strokeWidth={1.75} className="animate-spin" aria-hidden="true" />
        {t('chat.generatingDiagram')}
      </div>
    </div>
  )
}

// Slot IDs only travel from marked to the inert, sanitized template. Authored
// HTML must not be able to claim a code block or formula by guessing its index.
function slotId(): string {
  return crypto.getRandomValues(new Uint32Array(4)).join('-')
}

class MarkdownBlockRenderer extends Renderer {
  constructor(private readonly fileActions: boolean) {
    super()
  }

  readonly codeBlocks: CodeBlock[] = []
  readonly mathBlocks: MathBlock[] = []

  code({ text, lang }: Tokens.Code) {
    const id = slotId()
    this.codeBlocks.push({ id, code: text, language: normalizeCodeLanguage(lang) })
    return `<div data-codeblock-id="${id}"></div>`
  }

  html(token: Tokens.HTML | Tokens.Tag | MathToken) {
    if (!('tex' in token)) return super.html(token)
    const id = slotId()
    this.mathBlocks.push({ id, tex: token.tex, displayMode: token.displayMode })
    const tag = token.block ? 'div' : 'span'
    return `<${tag} data-math-id="${id}"></${tag}>`
  }

  codespan = renderCodespan

  link(token: Tokens.Link) {
    // Explicit Markdown file URLs lose their href during sanitization. Preserve
    // validated local destinations as data, just like automatic file references.
    const path = this.fileActions && token.raw.startsWith('[') && parseFileActionHref(token.href)
    if (path) {
      const attrs = fileLinkAttributes({ raw: token.href, path })
      return `<a class="${FILE_LINK_CLASS} focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]" ${AUTHORED_FILE_LINK_ATTRIBUTE} data-file-actions aria-haspopup="menu" ${attrs}>${this.parser.parseInline(token.tokens)}</a>`
    }
    const target = classifyPreviewLink(token.href)
    if (target.path) {
      return `<a class="${FILE_LINK_CLASS}" ${AUTHORED_FILE_LINK_ATTRIBUTE} ${fileLinkAttributes({ raw: token.href, path: target.path, line: target.line, column: target.column })}>${this.parser.parseInline(token.tokens)}</a>`
    }
    return super.link(token)
  }

  image(token: Tokens.Image) {
    // Only the raw destination still carries the backslashes in a Windows path.
    const href = normalizeMarkdownImageDestination(token.href, token.raw)
    return super.image(href === token.href ? token : { ...token, href })
  }
}

function findUnescapedDelimiter(text: string, delimiter: string, fromIndex: number): number {
  let index = text.indexOf(delimiter, fromIndex)
  while (index !== -1) {
    let backslashCount = 0
    for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) {
      backslashCount += 1
    }
    if (backslashCount % 2 === 0) return index
    index = text.indexOf(delimiter, index + delimiter.length)
  }
  return -1
}

// A display can span several Markdown lines (including a standalone "=").
// Check only that candidate with marked's unextended block lexer so an open
// delimiter cannot swallow code inside a list, quote or indented continuation.
function containsCodeBlock(raw: string): boolean {
  const tokens = new Lexer({ gfm: true }).blockTokens(raw)
  let found = false
  markdown.walkTokens(tokens, (token) => {
    if (token.type === 'code') found = true
  })
  return found
}

function mathToken(src: string, block: boolean): MathToken | undefined {
  const match = block ? /^ {0,3}(\$\$|\\\[)/.exec(src) : /^(\$\$?|\\[[(])/.exec(src)
  if (!match) return

  const open = match[1]!
  const close = open === '\\[' ? '\\]' : open === '\\(' ? '\\)' : open
  const displayMode = open === '$$' || open === '\\['
  const start = match[0].length
  const end = findUnescapedDelimiter(src, close, start)
  if (end === -1) return

  const tex = src.slice(start, end)
  if (!tex.trim() || tex.includes('`')) return
  if (!displayMode && tex.includes('\n')) return
  if (open === '$' && tex !== tex.trim()) return

  const raw = src.slice(0, end + close.length)
  if (block && !/^[ \t]*(?:\n|$)/.test(src.slice(raw.length))) return
  if (block && tex.includes('\n') && containsCodeBlock(raw)) return

  // The text renderer (e.g. an image description) keeps the literal expression.
  // Only our HTML renderer turns this token into a sanitized math slot.
  return { type: 'html', block, raw, text: raw, pre: false, tex, displayMode }
}

const markdown = new Marked({
  breaks: true,
  gfm: true,
  extensions: [
    {
      name: 'displayMath',
      level: 'block',
      tokenizer(src) { return mathToken(src, true) },
    },
    {
      name: 'inlineMath',
      level: 'inline',
      // marked already breaks inline text at backslashes, escapes and code spans.
      start(src) { return src.indexOf('$') },
      tokenizer(src) {
        if (!this.lexer.state.inRawBlock) return mathToken(src, false)
      },
    },
  ],
}, cjkAwareAutolink)

function renderMath(block: MathBlock): string | null {
  const cacheKey = `${block.displayMode ? 'block' : 'inline'}\0${block.tex}`
  const cached = mathRenderCache.get(cacheKey)
  if (cached) return cached

  try {
    const rendered = katex.renderToString(block.tex, {
      displayMode: block.displayMode,
      output: 'html',
      throwOnError: false,
      strict: false,
      trust: false,
    })
    mathRenderCache.set(cacheKey, rendered)
    if (mathRenderCache.size > MATH_RENDER_CACHE_LIMIT) {
      const firstKey = mathRenderCache.keys().next().value
      if (firstKey) mathRenderCache.delete(firstKey)
    }
    return rendered
  } catch {
    return null
  }
}

/**
 * Cheap necessary condition for "this text could contain a reference", so prose
 * with none skips the DOM pass entirely, the way it did before #1146.
 *
 * Two alternatives because the two reference shapes look nothing alike: a path
 * needs an extension dot (`app.ts`), while `owner/repo#123` has no dot at all.
 */
const REFERENCE_HINT_RE = /\.[A-Za-z0-9]{1,10}(?![A-Za-z0-9])|\/[\w.-]+#\d/

/**
 * Which file references this render may turn into links.
 *
 * The two are gated differently on purpose: an inline-code reference is already
 * complete when it renders (an unclosed backtick is not a codespan), so it only
 * needs a click handler — while a bare path additionally has to wait for the text
 * to stop growing.
 */
type ReferenceLinking = { bare: boolean; inlineCode: boolean }

function enhanceMarkdownHtml(
  { html, codeBlocks, mathBlocks }: MarkdownParseResult,
  references: ReferenceLinking,
  resolveImageSrc?: (src: string) => string | null,
  resolveAudioSrc?: (src: string) => string | null,
): HtmlPart {
  const cleanHtml = DOMPurify.sanitize(normalizeAudioPaths(html), MARKDOWN_SANITIZE_CONFIG)

  const wantsFilePathLinks = references.bare && REFERENCE_HINT_RE.test(cleanHtml)
  // renderCodespan runs before we know whether this surface can handle a
  // click, so when it cannot, its anchors get stripped here.
  const wantsFileLinkStripping = !references.inlineCode && cleanHtml.includes(FILE_LINK_CLASS)
  const needsDomEnhancement = codeBlocks.length > 0 || mathBlocks.length > 0
    || /data-(?:codeblock|math)-id/i.test(cleanHtml)
    || wantsFilePathLinks
    || wantsFileLinkStripping
    || /<(?:a|table|img|source|audio|video|track)\b/i.test(cleanHtml)
  if (!needsDomEnhancement || typeof document === 'undefined') {
    return { content: cleanHtml, guessedFilePaths: [] }
  }

  // A detached div is not inert: assigning innerHTML can start image requests
  // before the loop below has a chance to reject unsafe sources. Template
  // contents stay inert until inserted into a live document, so filtering here
  // really does preserve the no-request boundary for assistant Markdown.
  const template = document.createElement('template')
  template.innerHTML = cleanHtml
  const container = template.content

  prepareMarkdownAudio(container, resolveAudioSrc)
  container.querySelectorAll<HTMLImageElement | HTMLSourceElement>('img, source').forEach((image) => {
    const src = image.getAttribute('src')
    if (resolveImageSrc) {
      // The caller maps permitted sources to loadable URLs (or null to strip).
      // Resolution happens here, after sanitization, so raw HTML <img> tags get
      // the same treatment as Markdown images.
      const resolved = src ? resolveImageSrc(src) : null
      if (resolved) image.setAttribute('src', resolved)
      else {
        image.remove()
        return
      }
    } else if (!isSafeMarkdownImageSource(src)) {
      // A source-less <img> still paints a broken placeholder/alt label and can
      // duplicate the sandboxed InlineImageGallery that owns assistant paths.
      // Removing the node keeps the no-request security boundary and leaves one
      // visual owner for the image.
      image.remove()
      return
    }
    // srcset can trigger several independent fetches and is never needed for
    // assistant Markdown. Keep it absent even when an img has a safe src.
    image.removeAttribute('srcset')
  })

  // Only validated slots receive stable indexes. The HTML stays identical when
  // just the code changes, so streaming updates can reuse the mounted viewer.
  const codeById = new Map(codeBlocks.map((block, index) => [block.id, index]))
  container.querySelectorAll<HTMLElement>('[data-codeblock-id]').forEach((placeholder) => {
    const id = placeholder.dataset.codeblockId!
    const index = codeById.get(id)
    if (index === undefined) placeholder.removeAttribute('data-codeblock-id')
    else {
      placeholder.dataset.codeblockId = String(index)
      codeById.delete(id)
    }
  })

  container.querySelectorAll('table').forEach((table) => {
    if (table.parentElement?.classList.contains('md-table-wrap')) return
    const wrapper = document.createElement('div')
    wrapper.className = 'md-table-wrap'
    table.parentNode?.insertBefore(wrapper, table)
    wrapper.appendChild(table)
  })

  container.querySelectorAll('a[href]').forEach((link) => {
    link.setAttribute('target', '_blank')
    link.setAttribute('rel', 'noreferrer noopener')
  })

  // Add file links after the target="_blank" pass on ordinary anchors.
  if (wantsFilePathLinks) linkifyFilePaths(container as unknown as HTMLElement)
  else if (wantsFileLinkStripping) unwrapFileLinks(container as unknown as HTMLElement)

  // Keep TeX out of prose link detection. On failure the source stays literal,
  // including markup and paths that would otherwise become active elements.
  const mathById = new Map(mathBlocks.map((block) => [block.id, block]))
  container.querySelectorAll<HTMLElement>('[data-math-id]').forEach((placeholder) => {
    const block = mathById.get(placeholder.dataset.mathId ?? '')
    placeholder.removeAttribute('data-math-id')
    if (!block) return

    placeholder.className = block.displayMode ? 'md-math-display' : 'md-math-inline'
    const rendered = renderMath(block)
    if (rendered === null) placeholder.textContent = block.tex
    else placeholder.innerHTML = rendered
  })

  return { content: template.innerHTML, guessedFilePaths: guessedFileLinkPaths(container) }
}

/** Unwrap the guessed file links `keep` turns down, on markup already sanitized. */
function filterGuessedFileLinks(part: HtmlPart, keep: (path: string) => boolean): HtmlPart {
  if (part.guessedFilePaths.every(keep) || typeof document === 'undefined') return part
  const template = document.createElement('template')
  template.innerHTML = part.content
  unwrapGuessedFileLinks(template.content, keep)
  return { ...part, content: template.innerHTML }
}

// A failed transform has no usable markup. Only React text may display the
// source, and a later render must be able to retry the original parse.
function tryMarkdown<T>(transform: () => T): T | null {
  try {
    return transform()
  } catch {
    return null
  }
}

function parseMarkdown(content: string, fileActions: boolean) {
  const renderer = new MarkdownBlockRenderer(fileActions)
  const html = markdown.parse(content, { renderer, async: false })
  return { html, codeBlocks: renderer.codeBlocks, mathBlocks: renderer.mathBlocks }
}

type MarkdownParseResult = ReturnType<typeof parseMarkdown>

type CacheEntry = {
  parsed: MarkdownParseResult
  chars: number
}

const FINALIZED_CACHE_MAX_ENTRIES = 200
const FINALIZED_CACHE_MAX_CHARS = 8_000_000
const STREAMING_CACHE_MAX_ENTRIES = 4

const finalizedMarkdownCache = new Map<string, CacheEntry>()
const streamingMarkdownCache = new Map<string, CacheEntry>()
let finalizedMarkdownCacheChars = 0

function fnv1aHash(value: string): number {
  let hash = 2166136261 >>> 0
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function buildMarkdownCacheKey(content: string): string {
  return `${content.length}:${fnv1aHash(content).toString(36)}`
}

function evictFinalizedMarkdownEntries(): void {
  while (
    finalizedMarkdownCache.size > FINALIZED_CACHE_MAX_ENTRIES ||
    finalizedMarkdownCacheChars > FINALIZED_CACHE_MAX_CHARS
  ) {
    const oldestKey = finalizedMarkdownCache.keys().next().value
    if (typeof oldestKey !== 'string') break
    const entry = finalizedMarkdownCache.get(oldestKey)
    finalizedMarkdownCache.delete(oldestKey)
    if (entry) finalizedMarkdownCacheChars -= entry.chars
  }
}

function evictStreamingMarkdownEntries(): void {
  while (streamingMarkdownCache.size > STREAMING_CACHE_MAX_ENTRIES) {
    const oldestKey = streamingMarkdownCache.keys().next().value
    if (typeof oldestKey !== 'string') break
    streamingMarkdownCache.delete(oldestKey)
  }
}

function getCachedMarkdownParse(content: string, streaming: boolean, fileActions = false): MarkdownParseResult {
  const cache = streaming ? streamingMarkdownCache : finalizedMarkdownCache
  const key = (fileActions ? 'actions:' : '') + buildMarkdownCacheKey(content)
  const cached = cache.get(key)
  if (cached) {
    cache.delete(key)
    cache.set(key, cached)
    return cached.parsed
  }

  const parsed = parseMarkdown(content, fileActions)
  const entry: CacheEntry = { parsed, chars: content.length }
  cache.set(key, entry)

  if (streaming) {
    evictStreamingMarkdownEntries()
  } else {
    finalizedMarkdownCacheChars += content.length
    evictFinalizedMarkdownEntries()
  }

  return parsed
}

/** The images finalized prose can render, without mounting rows or starting requests. */
export function extractResolvedMarkdownImageSources(
  content: string,
  resolveImageSrc?: (src: string) => string | null,
): string[] {
  // Most transcript rows have no pictures. Avoid parsing and sanitizing their
  // entire text when opening a conversation gallery over a long history.
  if ((!content.includes('![') && !/<(?:img|image)\b/i.test(content)) || typeof document === 'undefined') return []
  return tryMarkdown(() => {
    const parsed = getCachedMarkdownParse(content, false)
    const part = enhanceMarkdownHtml(parsed, { bare: false, inlineCode: false }, resolveImageSrc)
    const template = document.createElement('template')
    template.innerHTML = part.content
    return Array.from(template.content.querySelectorAll('img')).flatMap((image) => {
      const src = image.getAttribute('src')
      return src ? [src] : []
    })
  }) ?? []
}

export const __markdownParseCacheInternals = {
  finalizedSize: () => finalizedMarkdownCache.size,
  streamingSize: () => streamingMarkdownCache.size,
  finalizedChars: () => finalizedMarkdownCacheChars,
  hasFinalized: (content: string) => finalizedMarkdownCache.has(buildMarkdownCacheKey(content)),
  hasStreaming: (content: string) => streamingMarkdownCache.has(buildMarkdownCacheKey(content)),
  reset: () => {
    finalizedMarkdownCache.clear()
    streamingMarkdownCache.clear()
    finalizedMarkdownCacheChars = 0
  },
}

/**
 * `md-file-link` (#1146) is styled as a quieter sibling of a URL link: a dotted
 * underline instead of solid, which distinguishes "opens in the workbench" from
 * "leaves the app" without adding a third colour. It deliberately does NOT get
 * `font-mono` — a monospaced run of ASCII inside Chinese prose is both jarring
 * and wider, and the extra width was pushing long paths onto a second line. The
 * inline-code form still reads as monospace because `prose-code` styles the
 * `<code>` inside it.
 */
const BASE_PROSE_CLASSES = `markdown-prose prose prose-sm min-w-0 max-w-none break-words [overflow-wrap:anywhere] text-[var(--color-text-primary)]
  prose-headings:text-[var(--color-text-primary)] prose-headings:font-semibold prose-headings:font-[var(--font-headline)]
  prose-p:my-2 prose-p:leading-relaxed
  prose-p:break-words prose-p:[overflow-wrap:anywhere]
  prose-code:text-[13px] prose-code:text-[var(--color-code-fg)] prose-code:font-mono prose-code:font-normal prose-code:bg-[var(--color-surface-container)] prose-code:px-[5px] prose-code:py-px prose-code:rounded-[var(--radius-xs)] prose-code:before:hidden prose-code:after:hidden
  prose-pre:!bg-transparent prose-pre:!p-0 prose-pre:!shadow-none
  prose-a:text-[var(--color-text-accent)] prose-a:[overflow-wrap:anywhere]
  prose-a:underline prose-a:decoration-[1px] prose-a:underline-offset-[3px] prose-a:decoration-[var(--color-text-accent)] prose-a:hover:decoration-[2px]
  [&_a.md-code-link]:no-underline [&_a.md-code-link_code]:text-[var(--color-text-accent)] [&_a.md-code-link:hover_code]:underline
  [&_a.md-file-link]:cursor-pointer [&_a.md-file-link]:decoration-dotted [&_a.md-file-link:hover]:decoration-solid
  prose-strong:text-[var(--color-text-primary)]
  prose-ul:my-2 prose-ol:my-2 prose-ul:pl-5 prose-ol:pl-5 prose-ul:list-outside prose-ol:list-outside
  prose-li:my-0.5
  prose-table:my-0 prose-table:w-full prose-table:table-auto prose-table:text-[13px]
  prose-th:bg-[var(--color-surface-container)] prose-th:px-3 prose-th:py-2 prose-th:text-left prose-th:text-xs prose-th:font-semibold prose-th:text-[var(--color-text-secondary)] prose-th:whitespace-normal prose-th:break-words prose-th:align-top prose-th:border-b prose-th:border-[var(--color-border)]
  prose-td:px-3 prose-td:py-2 prose-td:border-b prose-td:border-[var(--color-border)] prose-td:whitespace-normal prose-td:break-words prose-td:align-top
  [&_.katex]:[white-space:nowrap] [&_.katex]:[overflow-wrap:normal] [&_.katex]:[word-break:normal]
  [&_.md-math-inline]:inline-flex [&_.md-math-inline]:max-w-full [&_.md-math-inline]:overflow-x-auto [&_.md-math-inline]:[vertical-align:-0.08em] [&_.md-math-inline_.katex]:text-[1.02em]
  [&_.md-math-display]:my-5 [&_.md-math-display]:flex [&_.md-math-display]:max-w-full [&_.md-math-display]:justify-center [&_.md-math-display]:overflow-x-auto [&_.md-math-display]:px-1 [&_.md-math-display]:py-2 [&_.md-math-display]:[scrollbar-width:thin]
  [&_.md-math-display_.katex-display]:m-0 [&_.md-math-display_.katex]:text-[1.14em] [&_.md-math-display_.katex-html]:min-w-max
  [&_.md-table-wrap]:my-4 [&_.md-table-wrap]:overflow-x-auto [&_.md-table-wrap]:rounded-[var(--radius-md)] [&_.md-table-wrap]:border [&_.md-table-wrap]:border-[var(--color-border)] [&_.md-table-wrap]:bg-[var(--color-surface-container-lowest)]`

const DOCUMENT_PROSE_CLASSES = `
  prose-p:text-[15px] prose-p:leading-7
  prose-headings:scroll-mt-6 prose-headings:tracking-[-0.01em]
  prose-h1:mb-4 prose-h1:text-[22px] prose-h1:font-semibold prose-h1:leading-tight
  prose-h2:mt-8 prose-h2:mb-3 prose-h2:border-b prose-h2:border-[var(--color-border)] prose-h2:pb-2 prose-h2:text-lg prose-h2:font-semibold
  prose-h3:mt-6 prose-h3:mb-2 prose-h3:text-[15px] prose-h3:font-semibold
  prose-h4:mt-5 prose-h4:mb-2 prose-h4:text-sm prose-h4:font-semibold
  prose-blockquote:my-4 prose-blockquote:border-l-2 prose-blockquote:border-[var(--color-outline)] prose-blockquote:pl-4 prose-blockquote:font-normal prose-blockquote:not-italic prose-blockquote:text-[var(--color-text-secondary)]
  prose-hr:my-6 prose-hr:border-[var(--color-border)]
  prose-img:rounded-[var(--radius-md)] prose-img:border prose-img:border-[var(--color-border)]
  prose-kbd:rounded-[var(--radius-xs)] prose-kbd:border prose-kbd:border-[var(--color-border)] prose-kbd:bg-[var(--color-surface-container-lowest)] prose-kbd:px-1 prose-kbd:py-0 prose-kbd:font-mono prose-kbd:text-[11px] prose-kbd:font-normal prose-kbd:text-[var(--color-text-tertiary)] prose-kbd:shadow-none
  prose-ul:pl-5 prose-ul:[&>li]:marker:text-[var(--color-text-tertiary)]
  prose-ol:pl-5 prose-ol:[&>li]:marker:text-[var(--color-text-tertiary)]
  prose-li:my-1.5
  prose-table:my-0
  [&_.md-math-display]:my-6 [&_.md-math-display_.katex]:text-[1.18em]`

const COMPACT_PROSE_CLASSES = `
  prose-p:my-1 prose-p:text-xs prose-p:leading-5 prose-p:text-[var(--color-text-secondary)]
  prose-headings:mt-2 prose-headings:mb-1 prose-headings:leading-snug
  prose-h1:text-[15px] prose-h2:text-sm prose-h3:text-xs prose-h4:text-xs
  prose-blockquote:my-2 prose-blockquote:border-l-2 prose-blockquote:border-[var(--color-outline)] prose-blockquote:pl-3 prose-blockquote:font-normal prose-blockquote:not-italic prose-blockquote:text-[var(--color-text-secondary)]
  prose-code:text-[12px]
  prose-ul:my-1 prose-ol:my-1 prose-ul:pl-4 prose-ol:pl-4
  prose-li:my-0.5 prose-li:text-xs prose-li:leading-5 prose-li:text-[var(--color-text-secondary)]
  prose-table:text-xs
  [&_.md-math-display]:my-2 [&_.md-math-display]:py-1 [&_.md-math-display_.katex]:text-[1.04em]
  [&_.md-table-wrap]:my-2`

function getProseClasses(variant: 'default' | 'document' | 'compact', className?: string, zoomableImages = false) {
  return [
    BASE_PROSE_CLASSES,
    variant === 'document' ? DOCUMENT_PROSE_CLASSES : '',
    variant === 'compact' ? COMPACT_PROSE_CLASSES : '',
    // Only where a click on the picture does something.
    zoomableImages ? '[&_img]:cursor-zoom-in' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')
}

function reportImageClick(
  target: HTMLElement | null,
  container: HTMLElement,
  onImageClick: (click: MarkdownImageClick) => void,
): void {
  const clicked = target?.closest<HTMLImageElement>('img')
  if (!clicked || !container.contains(clicked)) return
  const images = Array.from(container.querySelectorAll<HTMLImageElement>('img')).filter((image) => !image.hidden && image.getAttribute('src'))
  const index = images.indexOf(clicked)
  if (index < 0) return
  onImageClick({
    images: images.map((image) => {
      const src = image.getAttribute('src')!
      const originalSrc = originalMarkdownImageSource(image)
      return {
        src,
        ...(originalSrc && originalSrc !== src ? { originalSrc } : {}),
        alt: image.getAttribute('alt') ?? '',
      }
    }),
    index,
  })
}

export const MarkdownRenderer = memo(function MarkdownRenderer(props: Props) {
  const previous = useRef<StreamingMarkdownSegments>()
  const parts = props.streaming && props.content.length >= 2000
    ? splitStreamingMarkdown(props.content, previous.current)
    : undefined
  useLayoutEffect(() => { previous.current = parts }, [parts])
  // Final output is parsed as one document so reference links and block
  // structure always agree with the transcript after a reload.
  if (!parts?.settled.length) return <MarkdownSegment {...props} />
  return <>
    {parts.settled.map((content, index) => <MarkdownSegment key={index} {...props} content={content} />)}
    <MarkdownSegment {...props} content={parts.live} />
  </>
})

const MarkdownSegment = memo(function MarkdownSegment({ content, variant = 'default', className, cache = true, streaming = false, onLinkClick, fileActions = false, resolveImageSrc, resolveAudioSrc, onImageClick, fileLinkVerifier }: Props) {
  const parsed = useMemo(
    () => tryMarkdown(() => cache
      ? getCachedMarkdownParse(content, streaming, fileActions)
      : parseMarkdown(content, fileActions)),
    [cache, content, streaming, fileActions],
  )
  const proseClasses = useMemo(
    () => getProseClasses(variant, className, Boolean(onImageClick)),
    [variant, className, onImageClick],
  )

  const part = useMemo(() => {
    if (!parsed) return null
    // A reference may only become a link where a click can actually be handled.
    // Most of this component's callers (release notes, agent prompts, thinking
    // blocks, plan previews, the markdown file preview) pass no handler at all,
    // and a link there would look live and do nothing. This also closes the
    // streaming hole: MessageList's streaming renderer gets no sessionId, hence no
    // handler, so a paragraph the model finished before calling a tool stays plain
    // even though `chatState` has already moved off 'streaming'.
    //
    // Bare paths wait for the text to be final on top of that — a path has no
    // closing delimiter, so mid-stream `desktop/src/lib/foo.ts` is itself a valid
    // reference that changes again as `x` and `:42` arrive, flickering through
    // three targets on one line.
    const canOpenReferences = Boolean(onLinkClick)
    const references: ReferenceLinking = {
      bare: canOpenReferences && !streaming,
      inlineCode: canOpenReferences,
    }

    // Keep the entire list/quote tree intact through sanitization. The viewers
    // mount inside that tree, including when several blocks share one item.
    return tryMarkdown(() => enhanceMarkdownHtml(parsed, references, resolveImageSrc, resolveAudioSrc))
  }, [parsed, streaming, onLinkClick, resolveImageSrc, resolveAudioSrc])

  // A guessed link is a promise the file is there. Ask once the markup is final;
  // the guesses look like plain code until then, and stay so if the file is not.
  const missingFilePaths = useFileLinkVerification(fileLinkVerifier, part?.guessedFilePaths ?? NO_FILE_PATHS)
  const visible = useMemo(() => {
    if (!part || !fileLinkVerifier || part.guessedFilePaths.length === 0) return part
    return tryMarkdown(() => filterGuessedFileLinks(
      part,
      (path) => missingFilePaths !== null && !missingFilePaths.has(path),
    ))
  }, [fileLinkVerifier, missingFilePaths, part])

  const handleClick = useCallback(async (event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null
    // The viewer owns its actions, even inside authored HTML with a copy attribute.
    if (target?.closest('[data-codeblock-id]')) return
    const button = target?.closest<HTMLButtonElement>('[data-copy-code]')
    if (!button) {
      const link = target?.closest<HTMLAnchorElement>('a[href], a[data-file-path]')
      if (!link) {
        // A picture in a link is the link's; a bare one opens in the viewer.
        if (onImageClick) reportImageClick(target, event.currentTarget, onImageClick)
        return
      }
      if (!onLinkClick || link.hasAttribute('data-file-actions')) return

      const handled = onLinkClick(fileRefFromElement(link) ?? link.getAttribute('href') ?? '', event)
      if (handled) {
        event.preventDefault()
        event.stopPropagation()
      }
      return
    }

    const text = button.getAttribute('data-copy-code')
    if (!text) return

    const copied = await copyTextToClipboard(text)
    if (!copied) return

    const original = button.textContent
    button.textContent = t('common.copied')
    window.setTimeout(() => {
      button.textContent = original
    }, 1500)
  }, [onImageClick, onLinkClick])

  if (!parsed || !visible) {
    return <div className={`${proseClasses} whitespace-pre-wrap`}>{content}</div>
  }

  const codeBlocks = parsed.codeBlocks.map((block, index) => {
    if (shouldRenderAsMermaid(block)) {
      return streaming
        ? <MermaidStreamingPlaceholder key={index} />
        : <MermaidRenderer key={index} code={block.code} />
    }
    return (
      <div key={index} className="my-4">
        <CodeViewer code={block.code} language={block.language} />
      </div>
    )
  })

  return <MarkdownHtml className={proseClasses} html={visible.content} codeBlocks={codeBlocks} onClick={handleClick} />
})
