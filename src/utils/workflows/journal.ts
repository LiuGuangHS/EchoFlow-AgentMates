import { appendFile, mkdir, readFile } from 'fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { dirname } from 'path'
import { logForDebugging } from '../debug.js'
import { errorMessage, isENOENT } from '../errors.js'
import { getWorkflowJournalPath } from './paths.js'

/**
 * One line per agent lifecycle transition, appended as the run progresses.
 *
 * `started` is queued when the agent reports its id and `result` after it
 * returns. Concurrent starts need not arrive in call order. A start alone
 * cannot tell us whether the agent already performed work.
 */
export type WorkflowJournalEntry =
  | { type: 'started'; key: string; agentId: string }
  | { type: 'result'; key: string; agentId: string; result: unknown }

export type WorkflowJournalSnapshot = {
  /** key → the cached return value of a completed agent. */
  results: Map<string, { agentId: string; result: unknown }>
  /** key → starts still unconfirmed, including those displaced by edits. */
  started: Map<string, string[]>
  /** Complete per-agent pairs only. A legacy split chain also needs verified worker positions. */
  callsInStartOrder?: Extract<WorkflowJournalEntry, { type: 'result' }>[]
  /** In-memory replay evidence only. Keys include the entire preceding chain. */
  chain?: string[]
  invalidated?: Set<string>
  incomplete?: boolean
}

// A pause publishes its terminal state synchronously. The next task can open
// another journal instance for this path before the old VM finishes flushing.
const pendingWrites = new Map<string, Promise<void>>()

/**
 * Append-only record of a run's agent results, used to replay a resumed run.
 *
 * Writes are serialized through a promise chain: `agent()` calls resolve
 * concurrently, and two overlapping appends to the same file can interleave
 * partial lines.
 */
export class WorkflowJournal {
  private readonly path: string
  // Include superseded attempts and starts whose write may still fail. A
  // shorter file must not authorize repeating an agent we already dispatched.
  readonly agentIds = new Set<string>()
  private writeChain: Promise<void> = Promise.resolve()
  private dirReady = false
  private needsSeparator = false

  /** Takes an absolute path so tests never resolve against the real session dir. */
  constructor(path: string) {
    this.path = path
  }

  get filePath(): string {
    return this.path
  }

  /**
   * Wait for every queued append to hit disk.
   *
   * Appends are fired without awaiting so an agent's result reaches the script
   * immediately; the run must flush before it settles or the last result can
   * be missing from a resume.
   */
  async flush(): Promise<void> {
    await this.writeChain
  }

  async append(entry: WorkflowJournalEntry): Promise<void> {
    this.agentIds.add(entry.agentId)
    const line = `${safeStringify(entry)}\n`
    const previous = pendingWrites.get(this.path) ?? this.writeChain
    const write = previous.then(async () => {
      if (!this.dirReady) {
        await mkdir(dirname(this.path), { recursive: true })
        this.dirReady = true
      }
      await appendFile(this.path, this.needsSeparator ? '\n' + line : line, 'utf8')
      this.needsSeparator = false
    })
    this.writeChain = write
    pendingWrites.set(this.path, write)
    try {
      await write
    } finally {
      if (pendingWrites.get(this.path) === write) pendingWrites.delete(this.path)
    }
  }

  /** Preserve a readable prefix, but never turn missing evidence into a retry. */
  async load(): Promise<WorkflowJournalSnapshot> {
    // Only a missing read is compatible with a run that had no journal.
    // A rejected append (even ENOENT) leaves execution status unknown.
    const pending = pendingWrites.get(this.path)
    if (pending) await pending
    let raw: string
    try {
      raw = await readFile(this.path, 'utf8')
    } catch (error) {
      // Older runs and runs without agents may have no journal. Other read
      // failures leave us unable to tell which actions already completed.
      if (isENOENT(error)) return { results: new Map(), started: new Map() }
      throw new Error(`Failed to read workflow journal for resume: ${errorMessage(error)}`, {
        cause: error,
      })
    }
    const calls = new Map<string, WorkflowJournalEntry>()
    let paired = true
    this.needsSeparator = raw.length > 0 && !raw.endsWith('\n')
    const reducer = new WorkflowJournalReducer()
    const lines = raw.trimEnd().split('\n')
    for (const [index, line] of lines.entries()) {
      if (line.trim() === '') continue
      let entry: WorkflowJournalEntry
      try {
        entry = JSON.parse(line) as WorkflowJournalEntry
      } catch {
        logForDebugging(`workflow journal: malformed line in ${this.path}`)
        // A gap inside the journal can hide a superseding start for any key.
        const snapshot = reducer.snapshot()
        if (index !== lines.length - 1) snapshot.results.clear()
        snapshot.incomplete = true
        return snapshot
      }
      if (
        !entry || typeof entry.key !== 'string' || !entry.key ||
        typeof entry.agentId !== 'string' || !entry.agentId ||
        (entry.type !== 'started' && entry.type !== 'result') ||
        (entry.type === 'result' && !Object.hasOwn(entry, 'result'))
      ) {
        const snapshot = reducer.snapshot()
        snapshot.results.clear()
        snapshot.incomplete = true
        return snapshot
      }
      this.agentIds.add(entry.agentId)
      reducer.add(entry)
      // Older nested VMs started independent chains. Pair by id, preserving
      // start order even when completions arrive in reverse. Never guess
      // through an orphan, a duplicate, a mismatched key or an unfinished call.
      const prior = calls.get(entry.agentId)
      if (entry.type === 'started' ? prior !== undefined : prior?.type !== 'started' || prior.key !== entry.key) {
        paired = false
      }
      if (paired) calls.set(entry.agentId, entry)
    }
    const snapshot = reducer.snapshot()
    if (paired && calls.size > (snapshot.chain?.length ?? 0)) {
      const ordered = [...calls.values()]
      if (ordered.every(call => call.type === 'result')) snapshot.callsInStartOrder = ordered
    }
    return snapshot
  }
}

type JournalStep = { key: string; length: number }

/**
 * Fold records in append order. The streaming reader indexes only digests
 * and lengths, keeping a single current key for prefix comparisons.
 * Result-only history may show evidence that is insufficient to run again.
 */
export class WorkflowJournalReducer {
  private readonly steps: JournalStep[] = []
  private readonly results: WorkflowJournalSnapshot['results'] = new Map()
  private readonly started: WorkflowJournalSnapshot['started'] = new Map()
  private readonly attempts = new Map<string, string>()
  private readonly seenAgents = new Set<string>()
  private readonly invalidated = new Set<string>()
  private readonly unscopedRoots = new Set<string>()
  private chainTip = ''
  private integrity: 'complete' | 'incomplete' | 'invalid' = 'complete'

  constructor(private readonly historyDigest?: (key: string) => string) {}

  private keyOf(raw: string): string {
    return this.historyDigest ? this.historyDigest(raw) : raw
  }

  private startStep(raw: string, key: string): void {
    const { steps, results, attempts, invalidated } = this
    if (!this.chainTip) steps.sort((a, b) => a.length - b.length)
    // Calls build their keys before dispatch. A slower earlier call can
    // report its first id after its successor has already finished. Only
    // insert an actual, previously unseen prefix. Prompts can contain pipes.
    if (
      this.chainTip.startsWith(raw + '|') &&
      !attempts.has(key) && !results.has(key) && !invalidated.has(key)
    ) {
      const index = steps.findIndex(step => step.length > raw.length)
      steps.splice(index, 0, { key, length: raw.length })
      return
    }
    if (steps[0]?.key === key && attempts.has(key) && results.has(key)) {
      // A second completed root can also be an identically named child.
      this.unscopedRoots.add(key)
    }
    // A replacement invalidates the entire suffix, even if this attempt
    // never gets as far as the old summary.
    while (steps.length) {
      const last = steps.at(-1)!
      if (raw[last.length] === '|' && this.keyOf(raw.slice(0, last.length)) === last.key) break
      steps.pop()
      results.delete(last.key)
      invalidated.add(last.key)
    }
    this.chainTip = raw
    steps.push({ key, length: raw.length })
  }

  add(entry: WorkflowJournalEntry): void {
    if (this.integrity === 'invalid') return
    const { attempts, results, started, invalidated, seenAgents } = this
    const { key: raw, agentId } = entry
    const key = this.keyOf(raw)
    // Old opaque history keys have no encoded dependency on one another.
    const chained = !this.historyDigest || (raw.startsWith('|') && hasWorkflowOptions(raw, 0))
    if (entry.type === 'started') {
      if (chained) this.startStep(raw, key)
      results.delete(key)
      invalidated.delete(key)
      if (seenAgents.has(agentId)) invalidated.add(key)
      seenAgents.add(agentId)
      attempts.set(key, agentId)
      started.set(key, [agentId])
      return
    }
    if (invalidated.has(key)) return
    const current = attempts.get(key)
    if (current !== undefined) {
      if (current !== agentId || !started.has(key)) return
      started.delete(key)
    } else {
      const previous = results.get(key)
      if (previous) {
        if (this.historyDigest) {
          results.set(key, { agentId, result: entry.result })
        } else if (previous.agentId !== agentId || !isDeepStrictEqual(previous.result, entry.result)) {
          results.delete(key)
          invalidated.add(key)
        }
        return
      }
      if (chained && this.chainTip) {
        // An unpaired completion after tracked starts may be a late receipt.
        invalidated.add(key)
        this.integrity = 'incomplete'
        return
      }
      if (!this.historyDigest && seenAgents.has(agentId)) {
        results.clear()
        this.integrity = 'invalid'
        return
      }
      if (chained) this.steps.push({ key, length: raw.length })
      seenAgents.add(agentId)
    }
    results.set(key, { agentId, result: entry.result })
  }

  snapshot(): WorkflowJournalSnapshot {
    const { results, started, invalidated } = this
    if (!this.chainTip) this.steps.sort((a, b) => a.length - b.length)
    const chain = this.steps.map(step => step.key)
    if (this.historyDigest) return { results, started, chain, invalidated }
    // An existing empty file may be a torn first append. Only ENOENT is the
    // legacy case with no journal at all.
    let incomplete = this.integrity !== 'complete' || !chain.length
    if (chain.length && this.unscopedRoots.has(chain[0]!)) invalidated.add(chain[0]!)
    for (const [index, key] of chain.entries()) {
      const previous = chain[index - 1] ?? ''
      if (!key.startsWith(previous + '|')) {
        // Different legacy branches have no starts to establish which won.
        results.clear()
        incomplete = true
        break
      }
      if (invalidated.has(key) || !hasWorkflowOptions(key, previous.length)) {
        incomplete = true
      }
    }
    return { results, started, chain, invalidated, incomplete }
  }
}

/** Only a recognizable chain can distinguish a script edit from lost data. */
function hasWorkflowOptions(key: string, previousLength: number): boolean {
  if (key.endsWith('|null')) return key.length > previousLength + 5
  if (key.endsWith('|{}')) return key.length > previousLength + 3
  // Both prompts and option values can contain "|{". Only a complete JSON
  // object after a separator can end an agent key.
  let separator = key.lastIndexOf('|{')
  while (separator > previousLength) {
    try {
      JSON.parse(key.slice(separator + 1))
      return true
    } catch {
      separator = key.lastIndexOf('|{', separator - 1)
    }
  }
  return false
}

/** The journal for a run, resolved against the current session's directory. */
export function createRunJournal(runId: string): WorkflowJournal {
  return new WorkflowJournal(getWorkflowJournalPath(runId))
}

/**
 * Cache key for one `agent()` call.
 *
 * Chained through the previous key so position in the call order is part of
 * the identity: two identical `agent('review')` calls in a loop must not share
 * a cache entry, and inserting a call ahead of them must invalidate both.
 */
export function workflowCacheKey(
  prompt: string,
  opts: unknown,
  previousKey: string,
): string {
  return `${previousKey}|${prompt}|${safeStringify(opts ?? null)}`
}

function safeStringify(value: unknown): string {
  const seen = new WeakSet<object>()
  return (
    JSON.stringify(value, (_key, val) => {
      if (typeof val === 'bigint') return val.toString()
      if (typeof val === 'function') return undefined
      if (val !== null && typeof val === 'object') {
        if (seen.has(val as object)) return '[Circular]'
        seen.add(val as object)
      }
      return val
    }) ?? 'null'
  )
}
