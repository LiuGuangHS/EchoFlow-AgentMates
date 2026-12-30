import { Marked } from 'marked'
import { cjkAwareAutolink } from './markdownAutolink'
import { toolResultBlockText } from './toolResultContent'
import { MAX_REVIEW_REPLY_CHARS, TRUNCATED_REVIEW_LINE, pairedTurnTools, type ExpertiseTurn } from './turnCompletion'
import { splitTextByUrls } from './urlBoundary'

type Source =
  | { type: 'prompt' | 'search' | 'web' }
  | { type: 'file'; path: string; line: number }

export type ResearchCitation = {
  kind: 'doi' | 'url'
  value: string
  /** Present when a Markdown link displays a different DOI from its target. */
  labelDoi?: string
  source?: Source
  suggestion?: { value: string; source: Source }
}

type Review = { citations: ResearchCitation[]; partial: boolean; materialOnly?: true }
type Call = Extract<ExpertiseTurn['tools'][number], { type: 'tool_use' }>

// This runs synchronously for visible, completed replies. A skipped source
// must not turn a missing match into a definitive finding.
const MAX_SOURCE_CHARS = 512 * 1024
const MAX_CITATIONS = 80
const MAX_COMPARISON_DOIS = 512
const markdown = new Marked({ gfm: true, breaks: true }, cjkAwareAutolink)
const HAS_REFERENCE = /https?:\/\/|10\.\d{4,9}\//i

// Common modern DOI suffixes. A sentence-ending period and the closing
// bracket in "(see 10.…)" are prose, but "(09)" may be part of a DOI.
export function isResearchDoi(value: string) {
  return value.length <= 255 && /^10\.\d{4,9}\/[-._;()/:a-z0-9]+$/i.test(value)
}

function doiInProse(raw: string): string | undefined {
  if (raw.length > 260) return
  let doi = raw.replace(/[.;:]+$/, '')
  const opened = doi.match(/\(/g)?.length ?? 0
  let closed = doi.match(/\)/g)?.length ?? 0
  while (closed > opened && doi.endsWith(')')) {
    doi = doi.slice(0, -1).replace(/[.;:]+$/, '')
    closed--
  }
  if (isResearchDoi(doi)) return doi.toLowerCase()
}

function webReference(href: string): ResearchCitation | undefined {
  if (href.length > 2048 || !/^https?:\/\//i.test(href)) return
  try {
    const url = new URL(href)
    if (url.username || url.password) return
    if ((url.host === 'doi.org' || url.host === 'dx.doi.org') && url.pathname.length > 1) {
      const doi = decodeURIComponent(url.pathname.slice(1))
      if (isResearchDoi(doi)) return { kind: 'doi', value: doi.toLowerCase() }
    }
    return { kind: 'url', value: url.href }
  } catch {
    return
  }
}

// The chat autolinker stops at the end of a hostname. Omit a credentialed
// URL first so its username cannot become a hostname or its path a DOI.
function withoutPrivateUrls(text: string): string {
  if (!text.includes('@')) return text
  return text.replace(/https?:\/\/[^\s/?#@<>"`，。；、！？]*@[^\s<>"`，。；、！？）】》]*/gi,
    url => url.endsWith(')') ? '#)' : '#')
}

function scanText(text: string, visit: (item: ResearchCitation) => void) {
  if (!HAS_REFERENCE.test(text)) return
  for (const segment of splitTextByUrls(withoutPrivateUrls(text))) {
    if (segment.type === 'url') {
      const item = webReference(segment.value)
      if (item) visit(item)
      continue
    }
    const prose = segment.value.replace(/;(?=10\.\d{4,9}\/)/g, ' ')
    for (const match of prose.matchAll(/\b10\.\d{4,9}\/[-._;()/:a-z0-9]+/gi)) {
      const value = doiInProse(match[0])
      if (value) visit({ kind: 'doi', value })
    }
  }
}

function scanReply(reply: string, visit: (item: ResearchCitation) => void) {
  // Only walk the fresh lexer output. An image alt text is not a citation,
  // and walking a link's children would count a bare URL a second time.
  markdown.walkTokens(markdown.lexer(withoutPrivateUrls(reply)), token => {
    if (token.type === 'image' || token.type === 'link') {
      if (token.type === 'link') {
        const ref = webReference(token.href)
        if (ref?.kind === 'doi') {
          const child = token.tokens?.length === 1 ? token.tokens[0] : undefined
          const displayed = child?.type === 'codespan' || child?.type === 'strong' || child?.type === 'em'
            ? child.text : token.text
          const label = displayed.trim().replace(/^doi:\s*/i, '').toLowerCase()
          const linkedLabel = label === token.href ? ref : webReference(label)
          const doi = linkedLabel?.kind === 'doi' ? linkedLabel.value : label
          if (doi !== ref.value && isResearchDoi(doi)) ref.labelDoi = doi
        }
        if (ref) visit(ref)
      }
      token.tokens = []
    } else if (token.type === 'text' && !token.tokens) {
      scanText(token.text, visit)
    } else if (token.type === 'codespan') {
      const text = token.text.trim()
      if (isResearchDoi(text)) visit({ kind: 'doi', value: text.toLowerCase() })
      else {
        const ref = webReference(text)
        if (ref) visit(ref)
      }
    }
  })
}

function scanSearchLinks(text: string, query: unknown, visit: (item: ResearchCitation) => void): boolean {
  // WebSearch echoes the query and can include model-written summaries.
  // Its structured result URLs are the only returned links we can attribute.
  if (typeof query !== 'string') return false
  const header = 'Web search results for query: "' + query + '"\n\n'
  if (!text.startsWith(header)) return false
  let complete = true
  for (const match of text.slice(header.length).matchAll(/^Links: (.+)$/gm)) {
    try {
      const links: unknown = JSON.parse(match[1]!)
      if (!Array.isArray(links)) return false
      for (const link of links) {
        if (typeof link?.url !== 'string') continue
        const ref = webReference(link.url)
        if (ref) visit(ref)
      }
    } catch {
      complete = false
    }
  }
  return complete
}

// The server may end a preview in the middle of an identifier. Discard
// that line rather than offering a lookup for the clipped version.
function completeLines(text: string, limit: number): string {
  const prefix = text.slice(0, limit)
  const marker = prefix.search(TRUNCATED_REVIEW_LINE)
  if (marker < 0 && prefix.length === text.length) return text
  const end = marker < 0 ? prefix.length : marker
  return prefix.slice(0, Math.max(0, prefix.lastIndexOf('\n', end - 1)))
}

type RecordSource = (item: ResearchCitation, source: Source) => void

function scanToolResult(call: Call, text: string, record: RecordSource): boolean {
  const { toolName, input } = call
  if (toolName === 'WebFetch') {
    if (!text.trimStart().startsWith('REDIRECT DETECTED:')) {
      scanText(text, item => record(item, { type: 'web' }))
    }
    return true
  }
  if (!input || typeof input !== 'object') return false
  if (toolName === 'WebSearch') {
    if (!('query' in input)) return false
    return scanSearchLinks(text, input.query, item => record(item, { type: 'search' }))
  }
  if (!('file_path' in input) || typeof input.file_path !== 'string' || !input.file_path) return false
  const path = input.file_path
  // The CLI returns numbered text in compact or cat -n format. PDF
  // metadata, reminder text and filenames alone are not file contents.
  let numbered = false
  for (const match of text.matchAll(/^ *(\d{1,10})[\t→](.*)$/gm)) {
    numbered = true
    const line = Number(match[1])
    scanText(match[2]!, item => record(item, { type: 'file', path, line }))
  }
  return numbered
}

function scanSources(turn: ExpertiseTurn, record: RecordSource): boolean {
  let remaining = MAX_SOURCE_CHARS
  let complete = true
  for (const pair of pairedTurnTools(turn.tools).values()) {
    if (!pair?.result || pair.result.isError || pair.call.isPending || pair.call.status === 'stopped') continue
    const { toolName } = pair.call
    if (toolName !== 'Read' && toolName !== 'WebSearch' && toolName !== 'WebFetch') continue
    const content = pair.result.content
    const text = typeof content === 'string' ? content
      : content && typeof content === 'object' ? toolResultBlockText(content, remaining) : undefined
    if (text === undefined || text.length > remaining || text.startsWith('<persisted-output>')) {
      complete = false
      continue
    }
    remaining -= text.length
    const visible = completeLines(text, text.length)
    if (!scanToolResult(pair.call, visible, record) || visible.length < text.length) complete = false
  }

  const prompt = completeLines(turn.prompt.content, remaining)
  scanText(prompt, item => record(item, { type: 'prompt' }))
  return complete && prompt.length === turn.prompt.content.length
}

// Suggest an observed spelling only when a single suffix character differs
// and there is one candidate. Similar identifiers can refer to distinct works.
function similarDoi(doi: string, candidates: Map<string, Source>) {
  const prefix = doi.slice(0, doi.indexOf('/') + 1)
  let match: ResearchCitation['suggestion']
  for (const [value, source] of candidates) {
    if (value.length !== doi.length || !value.startsWith(prefix)) continue
    let differences = 0
    for (let i = prefix.length; i < doi.length && differences < 2; i++) {
      if (value[i] !== doi[i]) differences++
    }
    if (differences !== 1) continue
    if (match) return
    match = { value, source }
  }
  return match
}

// If the reply has no links, the user can still locate papers that were
// actually read. Never count these candidates as references in the answer.
function materialDois(turn: ExpertiseTurn): Review {
  const papers = new Map<string, ResearchCitation>()
  let overflow = false
  const complete = scanSources(turn, (item, source) => {
    if (item.kind !== 'doi' || source.type === 'prompt') return
    const previous = papers.get(item.value)
    if (previous && (previous.source?.type === 'file' || source.type !== 'file')) return
    if (!previous && papers.size === MAX_CITATIONS) {
      overflow = true
      return
    }
    papers.set(item.value, { ...item, source })
  })
  if (!papers.size) return { citations: [], partial: false }
  return { citations: [...papers.values()], materialOnly: true, partial: !complete || overflow }
}

export function reviewResearchCitations(reply: string, turn: ExpertiseTurn): Review {
  const references = new Map<string, ResearchCitation>()
  const visible = completeLines(reply, MAX_REVIEW_REPLY_CHARS)
  let partial = visible.length !== reply.length
  if (!HAS_REFERENCE.test(visible)) {
    return !partial && turn.tools.length ? materialDois(turn) : { citations: [], partial }
  }
  try {
    scanReply(visible, item => {
      const previous = references.get(item.value)
      if (previous) {
        if (item.labelDoi) previous.labelDoi = item.labelDoi
        return
      }
      if (references.size < MAX_CITATIONS) references.set(item.value, item)
      else partial = true
    })
  } catch {
    // Malformed or deeply nested Markdown must never take down the transcript.
    return { citations: [], partial: true }
  }
  if (!references.size) return partial ? { citations: [], partial } : materialDois(turn)

  const candidates = new Map<string, Source>()
  function record(item: ResearchCitation, source: Source) {
    if (item.kind === 'doi' && candidates.size <= MAX_COMPARISON_DOIS &&
      (!candidates.has(item.value) || source.type === 'file')) {
      candidates.set(item.value, source)
    }
    const citation = references.get(item.value)
    if (!citation || citation.source?.type === 'file') return
    if (!citation.source || source.type === 'file') citation.source = source
  }

  if (!scanSources(turn, record)) partial = true

  if (!partial && candidates.size <= MAX_COMPARISON_DOIS) {
    for (const item of references.values()) {
      if (item.kind === 'doi' && !item.source && !item.labelDoi) {
        const suggestion = similarDoi(item.value, candidates)
        if (suggestion) item.suggestion = suggestion
      }
    }
  }
  return { citations: [...references.values()], partial }
}
