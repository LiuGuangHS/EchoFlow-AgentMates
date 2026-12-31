import { Marked } from 'marked'
import { cjkAwareAutolink } from './markdownAutolink'
import { isShellTool } from './shellOutput'
import { toolResultBlockText } from './toolResultContent'
import { MAX_REVIEW_REPLY_CHARS, TRUNCATED_REVIEW_LINE, pairedTurnTools, type ExpertiseTurn } from './turnCompletion'

type Ratio = { kind: 'ratio'; fraction: string; reported: string; expected?: string; exact?: boolean; issue: boolean }
type Limit = { kind: 'characters' | 'words'; limit: number }
type Command = { kind: 'command'; tool: string; command: string; failed: boolean; beforeEdit: boolean; issue: boolean }
export type ReplyCheck =
  | Ratio
  | (Limit & { count: number; issue: boolean })
  | Command
  | { kind: 'noCommand'; issue: true }

const markdown = new Marked({ gfm: true, breaks: true }, cjkAwareAutolink)

// Only compare explicit n/N (p%), n/N = p% and p% (n/N) pairs.
// Avoid matching the tail of a date, decimal, signed number or longer path.
const fractionPattern = '(\\d{1,12})[ \\t]*/[ \\t]*(\\d{1,12})'
const percentPattern = '(\\d{1,6}(?:\\.\\d{1,6})?)[ \\t]*%'
const ratioPattern = new RegExp(
  '(?:^|[^\\w.,/+−-])(?:' +
    fractionPattern + '[ \\t]*(?:\\([ \\t]*' + percentPattern + '[ \\t]*\\)|=[ \\t]*' + percentPattern + ')|' +
    percentPattern + '[ \\t]*\\([ \\t]*' + fractionPattern + '[ \\t]*\\))',
  'g',
)

function compareRatio(numerator: string, denominator: string, value: string): Ratio {
  const fraction = numerator + '/' + denominator
  const reported = value + '%'
  const divisor = BigInt(denominator)
  if (!divisor) return { kind: 'ratio', fraction, reported, issue: true }

  // Compare at the precision of the published percentage. At exactly half
  // a unit both neighboring roundings are defensible (e.g. 1/8 at 0 places).
  const places = value.split('.')[1]?.length ?? 0
  const scaled = BigInt(numerator) * 100n * 10n ** BigInt(places)
  const exact = scaled % divisor === 0n
  const delta = 2n * (scaled - BigInt(value.replace('.', '')) * divisor)
  const issue = delta > divisor || delta < -divisor
  if (!issue) return { kind: 'ratio', fraction, reported, expected: reported, exact, issue }

  const rounded = ((scaled + divisor / 2n) / divisor).toString().padStart(places + 1, '0')
  const expected = places ? rounded.slice(0, -places) + '.' + rounded.slice(-places) : rounded
  return { kind: 'ratio', fraction, reported, expected: expected + '%', exact, issue }
}

function checkRatios(text: string) {
  const normalized = text.replace(/（/g, '(').replace(/）/g, ')').replace(/％/g, '%').replace(/／/g, '/')
  const checks = new Map<string, Ratio>()
  for (const match of normalized.matchAll(ratioPattern)) {
    const [, n, d, inBrackets, afterEquals, first, reverseN, reverseD] = match
    const item = compareRatio((n ?? reverseN)!, (d ?? reverseD)!, (first ?? inBrackets ?? afterEquals)!)
    checks.set(item.fraction + '=' + item.reported, item)
  }
  return [...checks.values()]
}

// Recognize a single explicit upper bound. Relative or per-section requests
// cannot be compared with the length of the whole answer.
const localScope = /每一|[每各][个個]?(?:[段行节節篇项項句章条條页頁]|小[节節]|部分)|それぞれ|각 (?:문단|줄|절)|\b(?:each|per)\b/i
const limitValue = '([1-9]\\d{0,5})\\s*(?:个|個)?(字符|字元|文字|字(?![节節])|characters?\\b|words?\\b|단어|자)'
const upperLimit = new RegExp(
  '(?:不超[过過]|最多|上限[为為は]?|最大|최대|\\bno more than|\\bat most|\\bup to)\\s*' + limitValue +
  '|(?:^|[^\\d.,])' + limitValue + '\\s*(?:以[内內下]|이내|이하|max(?:imum)?\\b)',
  'gi',
)

function lengthLimit(prompt: string): Limit | undefined {
  if (prompt.length > 8192 || !/\d/.test(prompt)) return
  const instruction = prompt.replace(/`[^`\n]*`|“[^”]*”|「[^」]*」|"[^"\n]*"/g, ' ')
  if (/[`“”「」]/.test(instruction) || localScope.test(instruction)) return
  const limits = instruction.matchAll(upperLimit)
  const [first, second] = limits
  if (!first || second) return
  const unit = (first[2] ?? first[4])!
  const kind = /^(?:word|단어)/i.test(unit) ? 'words' : 'characters'
  return { kind, limit: Number(first[1] ?? first[3]) }
}

function extractReply(reply: string) {
  const prose: string[] = []
  const body: string[] = []
  const commands = new Set<string>()
  let countable = true
  markdown.walkTokens(markdown.lexer(reply), token => {
    if (token.type === 'code' || token.type === 'html' || token.type === 'table' || token.type === 'blockquote') {
      countable = false
    }
    if (token.type === 'table') {
      // Marked visits cell contents in sequence without a separator. Preserve
      // the cell boundaries so a row number cannot become part of a fraction.
      prose.push('\n')
      for (const row of [token.header, ...token.rows]) {
        for (const cell of row) {
          if (cell.tokens.length) cell.tokens.push({ type: 'space', raw: '\n' })
        }
      }
    } else if (token.type === 'del' || token.type === 'blockquote' || token.type === 'image') {
      token.tokens = []
      prose.push('\n')
    } else if (token.type === 'link') {
      prose.push('\n')
      if (token.text === token.href) {
        body.push(token.text)
        token.tokens = []
      }
    } else if ((token.type === 'text' && !token.tokens) || token.type === 'escape') {
      prose.push(token.text)
      body.push(token.text)
    } else if (token.type === 'codespan') {
      commands.add(token.text.trim())
      prose.push('\n')
      body.push(token.text)
    } else if (['heading', 'paragraph', 'list_item', 'br', 'space', 'code', 'hr'].includes(token.type)) {
      prose.push('\n')
      body.push('\n')
    }
  })
  return { prose: prose.join(''), body: countable ? body.join('') : '', commands }
}

const editTools = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const backgroundNotice = /(?:running in background|moved to the background|manually backgrounded by user) with ID:/

function checkCommands(commands: Set<string>, tools: ExpertiseTurn['tools']): ReplyCheck[] {
  let lastEdit = -1
  let lastShell = -1
  const pairs = pairedTurnTools(tools)
  const cited = new Map<string, { tool: string; command: string; failed: boolean; start: number }>()
  for (const [start, tool] of tools.entries()) {
    if (tool.type !== 'tool_use' || tool.parentToolUseId) continue
    const { toolName, input } = tool
    const pair = pairs.get(tool.toolUseId)
    const result = tool.isPending || tool.status === 'stopped' ? undefined : pair?.result
    if (editTools.has(toolName) && pair && result && !result.isError) lastEdit = Math.max(lastEdit, pair.end)
    if (!isShellTool(toolName)) continue
    lastShell = start
    if (!input || typeof input !== 'object' || !('command' in input) || typeof input.command !== 'string') continue
    const command = input.command.trim()
    if (!command || !commands.has(command)) continue
    const key = toolName + '\n' + command
    // The newest attempt supersedes earlier results. A background job's
    // acknowledgement is not evidence about its eventual outcome.
    cited.delete(key)
    if (!result || ('run_in_background' in input && input.run_in_background)) continue
    const content = result.content
    const text = typeof content === 'string' ? content
      : content && typeof content === 'object' ? toolResultBlockText(content, 64 * 1024) : undefined
    if (text === undefined || text.length > 64 * 1024 || backgroundNotice.test(text)) continue
    cited.set(key, { command, tool: toolName, start, failed: result.isError })
  }
  const checks: ReplyCheck[] = []
  for (const { tool, command, failed, start } of cited.values()) {
    const beforeEdit = start < lastEdit
    checks.push({ kind: 'command', tool, command, beforeEdit, failed, issue: failed || beforeEdit })
  }
  if (!checks.length && lastEdit > lastShell) {
    checks.push({ kind: 'noCommand', issue: true })
  }
  return checks
}

export function reviewReply(reply: string, turn: ExpertiseTurn): ReplyCheck[] {
  const ids = turn.prompt.expertise?.ids
  if (!ids?.length || reply.length > MAX_REVIEW_REPLY_CHARS || TRUNCATED_REVIEW_LINE.test(reply)) return []
  const ratios = ids.includes('data-analysis') && /[%％]/.test(reply) && /[/／]/.test(reply)
  const limit = ids.includes('writing') && lengthLimit(turn.prompt.content)
  const commands = ids.includes('coding') && turn.tools.length > 0
  if (!ratios && !limit && !commands) return []

  try {
    const text = extractReply(reply)
    const checks: ReplyCheck[] = ratios ? checkRatios(text.prose) : []
    if (limit && text.body.trim()) {
      const count = limit.kind === 'characters'
        ? Array.from(text.body.normalize('NFC').replace(/\s/gu, '')).length
        : text.body.match(/[\p{L}\p{N}]+(?:[.'’\-][\p{L}\p{N}]+)*/gu)?.length ?? 0
      checks.push({ ...limit, count, issue: count > limit.limit })
    }
    if (commands) checks.push(...checkCommands(text.commands, turn.tools))
    return checks
  } catch {
    // A malformed transcript or pathological Markdown cannot block chat rendering.
    return []
  }
}
