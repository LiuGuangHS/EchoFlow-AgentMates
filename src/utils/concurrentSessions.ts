import { feature } from 'bun:bundle'
import { chmod, mkdir, readdir, readFile, rm, unlink } from 'fs/promises'
import { join } from 'path'
import {
  getOriginalCwd,
  getSessionId,
  onSessionSwitch,
} from '../bootstrap/state.js'
import { registerCleanup } from './cleanupRegistry.js'
import { logForDebugging } from './debug.js'
import { getClaudeConfigHomeDir } from './envUtils.js'
import { errorMessage, isFsInaccessible } from './errors.js'
import { isProcessRunning } from './genericProcessUtils.js'
import { replaceLockedFile } from './lockfile.js'
import { getPlatform } from './platform.js'
import { jsonParse, jsonStringify } from './slowOperations.js'
import { getAgentId } from './teammate.js'
import { validateUuid } from './uuid.js'

export type SessionKind = 'interactive' | 'bg' | 'daemon' | 'daemon-worker'
export type SessionStatus = 'busy' | 'idle' | 'waiting'

function getSessionsDir(): string {
  return join(getClaudeConfigHomeDir(), 'sessions')
}

function isBackgroundKind(kind: unknown): kind is Exclude<SessionKind, 'interactive'> {
  return kind === 'bg' || kind === 'daemon' || kind === 'daemon-worker'
}

/**
 * Kind override from env. Set by the spawner (`claude --bg`, daemon
 * supervisor) so the child can register without the parent having to
 * write the file for it — cleanup-on-exit wiring then works for free.
 * Gated so the env-var string is DCE'd from external builds.
 */
function envSessionKind(): SessionKind | undefined {
  if (feature('BG_SESSIONS')) {
    const kind = process.env.CLAUDE_CODE_SESSION_KIND
    if (isBackgroundKind(kind)) return kind
  }
  return undefined
}

/**
 * True when this REPL is running inside a `claude --bg` tmux session.
 * Exit paths (/exit, ctrl+c, ctrl+d) should detach the attached client
 * instead of killing the process.
 */
export function isBgSession(): boolean {
  return envSessionKind() === 'bg'
}

// A PID has one writer. Order the entire read/merge/replace with initial
// publication and removal, even if shutdown overlaps a new registration.
let registration: { pidFile: string, initial: Promise<void> } | undefined
let pidWrites = Promise.resolve()

function enqueuePidWrite(write: () => Promise<void>): Promise<void> {
  pidWrites = pidWrites.then(write).catch(error => {
    logForDebugging(`[concurrentSessions] PID write failed: ${errorMessage(error)}`)
  })
  return pidWrites
}

function boundSocketPath(): string | undefined {
  if (!feature('UDS_INBOX')) return
  // An inherited environment variable can point at the parent's inbox.
  const inbox: {
    __stubMissing?: boolean
    getUdsMessagingSocketPath?: () => string | undefined
  } = require('./udsMessaging.js')
  if (inbox.__stubMissing || typeof inbox.getUdsMessagingSocketPath !== 'function') {
    return
  }
  return inbox.getUdsMessagingSocketPath() || undefined
}

function publishPidFile(path: string, fields: Record<string, unknown>) {
  // Refresh live fields on every publication, including after a failed switch.
  return replaceLockedFile(
    path,
    jsonStringify({
      ...fields,
      sessionId: getSessionId(),
      messagingSocketPath: boundSocketPath(),
    }),
  )
}

async function readPidFile(
  path: string,
  pid: number,
): Promise<Record<string, unknown> | undefined> {
  const row: unknown = jsonParse(await readFile(path, 'utf8'))
  if (row && typeof row === 'object' && 'pid' in row && row.pid === pid) {
    return row
  }
}

/**
 * Write a PID file for this session and register cleanup.
 *
 * Registers all top-level sessions — interactive CLI, SDK (vscode, desktop,
 * typescript, python, -p), bg/daemon spawns — so `claude ps` sees everything
 * the user might be running. Skips only teammates/subagents, which would
 * conflate swarm usage with genuine concurrency and pollute ps with noise.
 *
 * Returns true if registered, false if skipped.
 * Errors logged to debug, never thrown.
 */
export async function registerSession(): Promise<boolean> {
  if (getAgentId() != null) return false
  if (!registration) registration = startRegistration()
  const current = registration
  await current.initial
  // Include resumes and metadata changes queued during the first write.
  await pidWrites
  return registration === current
}

function startRegistration() {
  const kind: SessionKind = envSessionKind() ?? 'interactive'
  const dir = getSessionsDir()
  const pidFile = join(dir, `${process.pid}.json`)
  const current = { pidFile, initial: enqueuePidWrite(initialize) }
  const unsubscribe = onSessionSwitch(() => {
    void updatePidFile()
  })
  const unregister = registerCleanup(async () => {
    detach()
    await enqueuePidWrite(() => rm(pidFile, { force: true }))
  })
  return current

  function detach() {
    unsubscribe()
    unregister()
    if (registration === current) registration = undefined
  }

  async function initialize() {
    if (registration !== current) return
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await chmod(dir, 0o700)
      await publishPidFile(pidFile, {
        pid: process.pid,
        cwd: getOriginalCwd(),
        startedAt: Date.now(),
        kind,
        entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT,
        ...(feature('BG_SESSIONS')
          ? {
              name: process.env.CLAUDE_CODE_SESSION_NAME,
              logPath: process.env.CLAUDE_CODE_SESSION_LOG,
              agent: process.env.CLAUDE_CODE_AGENT,
            }
          : {}),
      })
    } catch (error) {
      detach()
      throw error
    }
  }
}

async function updatePidFile(patch: Record<string, unknown> = {}): Promise<void> {
  const current = registration
  if (!current) return
  await enqueuePidWrite(async () => {
    if (registration !== current) return
    const data = await readPidFile(current.pidFile, process.pid)
    if (data) await publishPidFile(current.pidFile, { ...data, ...patch })
  })
}

/**
 * Update this session's name in its PID registry file so ListPeers
 * can surface it. Best-effort: silently no-op if name is falsy, the
 * file doesn't exist (session not registered), or read/write fails.
 */
export async function updateSessionName(
  name: string | undefined,
): Promise<void> {
  if (!name) return
  await updatePidFile({ name })
}

/**
 * Record this session's Remote Control session ID so peer enumeration can
 * dedup: a session reachable over both UDS and bridge should only appear
 * once (local wins). Cleared on bridge teardown so stale IDs don't
 * suppress a legitimately-remote session after reconnect.
 */
export async function updateSessionBridgeId(
  bridgeSessionId: string | null,
): Promise<void> {
  await updatePidFile({ bridgeSessionId })
}

/**
 * Push live activity state for `claude ps`. Fire-and-forget from REPL's
 * status-change effect — a dropped write just means ps falls back to
 * transcript-tail derivation for one refresh.
 */
export async function updateSessionActivity(patch: {
  status?: SessionStatus
  waitingFor?: string
}): Promise<void> {
  if (!feature('BG_SESSIONS')) return
  await updatePidFile({ ...patch, updatedAt: Date.now() })
}

// Some builds support --bg without UDS discovery. Read the registry without
// sweeping stale files, since the directory may be shared with another host.
async function registeredBackgroundSessions(): Promise<Set<string>> {
  const dir = getSessionsDir()
  const active = new Set<string>()
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isFile() || !/^[1-9]\d*\.json$/.test(entry.name)) continue
    const pid = Number(entry.name.slice(0, -5))
    if (!Number.isSafeInteger(pid) || !isProcessRunning(pid)) continue
    try {
      const row = await readPidFile(join(dir, entry.name), pid)
      if (!row || !isBackgroundKind(row.kind)) continue
      const id = validateUuid(row.sessionId)
      if (id) active.add(id)
    } catch {
      // One incomplete or concurrently removed entry must not hide other writers.
    }
  }
  return active
}

export async function getActiveBackgroundSessionIds(): Promise<Set<string>> {
  if (!feature('BG_SESSIONS')) return new Set()
  await pidWrites
  try {
    const client: {
      __stubMissing?: boolean
      listAllLiveSessions?: () => Promise<{ kind?: SessionKind, sessionId?: string }[]>
    } = await import('./udsClient.js')
    if (!client.__stubMissing && typeof client.listAllLiveSessions === 'function') {
      const live = await client.listAllLiveSessions()
      return new Set(
        live.flatMap(session =>
          session.kind && session.kind !== 'interactive' && session.sessionId
            ? [session.sessionId]
            : [],
        ),
      )
    }
  } catch (error) {
    logForDebugging(`[concurrentSessions] discovery failed: ${errorMessage(error)}`)
  }
  return registeredBackgroundSessions()
}

/**
 * Count live concurrent CLI sessions (including this one).
 * Filters out stale PID files (crashed sessions) and deletes them.
 * Returns 0 on any error (conservative).
 */
export async function countConcurrentSessions(): Promise<number> {
  const dir = getSessionsDir()
  let files: string[]
  try {
    files = await readdir(dir)
  } catch (e) {
    if (!isFsInaccessible(e)) {
      logForDebugging(`[concurrentSessions] readdir failed: ${errorMessage(e)}`)
    }
    return 0
  }

  let count = 0
  for (const file of files) {
    // Strict filename guard: only `<pid>.json` is a candidate. parseInt's
    // lenient prefix-parsing means `2026-03-14_notes.md` would otherwise
    // parse as PID 2026 and get swept as stale — silent user data loss.
    // See anthropics/claude-code#34210.
    if (!/^\d+\.json$/.test(file)) continue
    const pid = parseInt(file.slice(0, -5), 10)
    if (pid === process.pid) {
      count++
      continue
    }
    if (isProcessRunning(pid)) {
      count++
    } else if (getPlatform() !== 'wsl') {
      // Stale file from a crashed session — sweep it. Skip on WSL: if
      // ~/.claude/sessions/ is shared with Windows-native Claude (symlink
      // or CLAUDE_CONFIG_DIR), a Windows PID won't be probeable from WSL
      // and we'd falsely delete a live session's file. This is just
      // telemetry so conservative undercount is acceptable.
      void unlink(join(dir, file)).catch(() => {})
    }
  }
  return count
}
