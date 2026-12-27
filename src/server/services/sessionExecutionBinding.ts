import { createHash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { NativeHistoryMismatchError } from '../runtime/contract.js'
import { nativeHistory } from './nativeDelivery.js'
import { isAbsolute, win32 } from 'node:path'
import { z } from 'zod/v4'
import { ApiError } from '../middleware/errorHandler.js'
import type { DriverId, EngineId, McpServerSpec, NewSessionInput, ResumeSessionInput, RuntimeInstallation, RuntimeSession } from '../runtime/contract.js'
import type { RuntimeHost } from '../runtime/controlPlane.js'
import type { BrowserSessions } from './browserSessions.js'
import type { AntigravityLocalTools } from './antigravityLocalTools.js'
import { getSideChat, isSideChatId } from './sideChatRegistry.js'
import { antigravityInstallation } from './antigravityLifecycle.js'
import type { SessionLaunchInfo, SessionService } from './sessionService.js'
import { verifyRuntimeWorkspace } from './repositoryLaunchService.js'
import type { ClaudeCodeRuntimeId } from './claudeCodeRuntimeService.js'

const engines = {
  'legacy-echoflow-runtime': 'echoflow-agent',
  'dsh-native': 'echoflow-agent',
  'claude-agent-sdk': 'claude-code',
  'antigravity-acp': 'antigravity',
  'codex-app-server': 'codex',
  'dsh-acp': 'dsh',
  'dsh-host': 'dsh',
} as const satisfies Record<DriverId, EngineId>

export function usesRuntimeTranscript(driverId: unknown): driverId is 'antigravity-acp' | 'dsh-native' {
  return driverId === 'antigravity-acp' || driverId === 'dsh-native'
}

// Keep the exact version read before opening off the wire and out of session metadata.
export const runtimeTranscriptVersion = Symbol('runtimeTranscriptVersion')

const identifier = z.string().min(1).max(512).regex(/^[^\u0000-\u001f\u007f]+$/).refine(value => value.trim() === value)
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/)

export function isRuntimeIdentifier(value: unknown): value is string {
  return identifier.safeParse(value).success
}

const absoluteWorkspace = (value: string) => isAbsolute(value) || win32.isAbsolute(value)
const bindingSchema = z.looseObject({
  schemaVersion: z.literal(1),
  driverId: z.enum(Object.keys(engines) as DriverId[]),
  engineId: z.enum(Object.values(engines)),
  installationId: identifier,
  nativeSessionId: identifier.optional(),
  providerId: identifier.optional(),
  modelId: identifier.optional(),
  reasoningEffort: identifier.optional(),
  accountFingerprint: fingerprint.optional(),
  installationFingerprint: fingerprint.optional(),
  sharedCheckoutOwnerId: z.uuid().optional(),
  cwd: z.string().max(32768).refine(value => !value.includes('\0') && absoluteWorkspace(value)),
}).refine(binding => engines[binding.driverId] === binding.engineId)
  .refine(binding => binding.driverId !== 'dsh-native' || Boolean(binding.providerId && binding.modelId &&
    binding.accountFingerprint && binding.installationFingerprint && !binding.sharedCheckoutOwnerId))

export type SessionExecutionBinding = z.infer<typeof bindingSchema>

// Only a handle verified by prepareRuntimeBinding can attest to its installation
// and provider. Neither is part of the public RuntimeSession interface.
const verifiedNativeOwners = new WeakMap<object, { sessionId: string; binding: SessionExecutionBinding }>()

export function ownsNativeBinding(sessionId: string, owner: object | undefined, binding: SessionExecutionBinding) {
  const verified = owner && verifiedNativeOwners.get(owner)
  return verified?.sessionId === sessionId && verified.binding.installationId === binding.installationId &&
    verified.binding.installationFingerprint === binding.installationFingerprint && verified.binding.cwd === binding.cwd &&
    verified.binding.providerId === binding.providerId && verified.binding.modelId === binding.modelId &&
    verified.binding.nativeSessionId === binding.nativeSessionId && verified.binding.accountFingerprint === binding.accountFingerprint
}

type Selection = { cliRuntimeId?: ClaudeCodeRuntimeId; executionBinding?: SessionExecutionBinding }

export type ExecutionMetadata = { cliRuntimeId?: ClaudeCodeRuntimeId; rawExecutionBinding?: unknown }

export function applyExecutionMetadata(state: ExecutionMetadata, record: Record<string, unknown>): void {
  if (record.executionBinding !== undefined) state.rawExecutionBinding = record.executionBinding
  const pin = record.cliRuntimeId
  if (pin !== 'installed' && pin !== 'bundled') return
  state.cliRuntimeId = pin
  // Older clients append only the CLI selection. Honor a later patch to a known CLI binding,
  // while leaving same-record conflicts, external engines and future schemas for validation on launch.
  if (record.executionBinding !== undefined || state.rawExecutionBinding === undefined) return
  const parsed = bindingSchema.safeParse(state.rawExecutionBinding)
  if (parsed.success && parsed.data.driverId === 'legacy-echoflow-runtime' &&
      (parsed.data.installationId === 'installed' || parsed.data.installationId === 'bundled')) {
    state.rawExecutionBinding = { ...parsed.data, installationId: pin }
  }
}

export function readExecutionBinding(sessionId: string, cwd: string, cliRuntimeId?: ClaudeCodeRuntimeId, raw?: unknown): Selection {
  if (raw === undefined && !cliRuntimeId) return {}
  // A legacy relative path cannot identify a workspace across restarts. Keep the old pin until launch resolves it.
  if (raw === undefined && !absoluteWorkspace(cwd)) return { cliRuntimeId }
  const parsed = bindingSchema.safeParse(raw === undefined ? {
    schemaVersion: 1, driverId: 'legacy-echoflow-runtime', engineId: 'echoflow-agent',
    installationId: cliRuntimeId, nativeSessionId: sessionId, cwd,
  } : raw)
  if (!parsed.success) throw ApiError.conflict('Unsupported or invalid session execution binding')
  const binding = parsed.data
  if (binding.driverId !== 'legacy-echoflow-runtime') {
    if (cliRuntimeId) throw ApiError.conflict('CLI selection conflicts with the session execution binding')
    if (binding.cwd !== cwd) throw ApiError.conflict('Workspace conflicts with the session execution binding')
    return { executionBinding: binding }
  }
  const installationId = binding.installationId
  if (!absoluteWorkspace(cwd) || (installationId !== 'installed' && installationId !== 'bundled') ||
      (cliRuntimeId && installationId !== cliRuntimeId) || binding.nativeSessionId !== sessionId) {
    throw ApiError.conflict('Invalid CLI execution binding for this session')
  }
  // CLI worktree initialization may move the transcript out of its launch directory.
  return { cliRuntimeId: installationId, executionBinding: { ...binding, cwd } }
}

export function updateExecutionBinding(
  sessionId: string,
  cwd: string,
  stored: (Selection & { transcriptMessageCount: number }) | null,
  requested: Selection,
): Selection {
  const previous = stored?.executionBinding
  if (previous && previous.driverId !== 'legacy-echoflow-runtime' && previous.cwd !== cwd) {
    throw ApiError.conflict('Cannot change the workspace of an external execution binding')
  }
  const cliRuntimeId = requested.cliRuntimeId === 'installed' || requested.cliRuntimeId === 'bundled'
    ? requested.cliRuntimeId : stored?.cliRuntimeId
  if (requested.executionBinding !== undefined) {
    const next = readExecutionBinding(sessionId, cwd, cliRuntimeId, requested.executionBinding).executionBinding!
    const changesOwner = previous && (previous.driverId !== next.driverId ||
      previous.installationId !== next.installationId ||
      (previous.driverId === 'dsh-native' && (previous.providerId !== next.providerId || previous.modelId !== next.modelId)) ||
      (previous.accountFingerprint && previous.accountFingerprint !== next.accountFingerprint) ||
      (previous.installationFingerprint && previous.installationFingerprint !== next.installationFingerprint) ||
      (previous.nativeSessionId && previous.nativeSessionId !== next.nativeSessionId))
    const claimsHistory = !previous && stored?.transcriptMessageCount && next.driverId !== 'legacy-echoflow-runtime'
    if (requested.executionBinding.cwd !== cwd || changesOwner || claimsHistory) {
      throw ApiError.conflict('Cannot replace an existing session execution binding')
    }
    return readExecutionBinding(sessionId, cwd, cliRuntimeId, { ...previous, ...next })
  }
  if (!previous) return readExecutionBinding(sessionId, cwd, cliRuntimeId)
  if (previous.driverId === 'legacy-echoflow-runtime') {
    return readExecutionBinding(sessionId, cwd, cliRuntimeId, { ...previous, installationId: cliRuntimeId, cwd })
  }
  return readExecutionBinding(sessionId, cwd, cliRuntimeId, previous)
}

export function clearedExecutionBinding(binding?: SessionExecutionBinding): SessionExecutionBinding | undefined {
  if (!binding || binding.driverId === 'legacy-echoflow-runtime') return binding
  const { nativeSessionId: _nativeSessionId, ...cleared } = binding
  return cleared
}

/** Children share the verified checkout, never the parent's native conversation or its write lease. */
export function inheritAntigravityBinding(parentId: string, info: SessionLaunchInfo) {
  const binding = info.executionBinding
  if (binding?.driverId !== 'antigravity-acp' || !binding.accountFingerprint || !binding.installationFingerprint) {
    throw ApiError.conflict('The bound runtime needs a verified account and installation')
  }
  const { nativeSessionId: _parent, ...child } = binding
  if (info.repository?.worktree) child.sharedCheckoutOwnerId ??= parentId
  return readExecutionBinding(parentId, info.workDir, undefined, child).executionBinding!
}

export type LocalRuntime = { host: RuntimeHost; browsers?: BrowserSessions; tools?: AntigravityLocalTools }

export async function connectAntigravity(host: RuntimeHost, cwd: string) {
  const executablePath = antigravityInstallation(host).executablePath
  if (!executablePath || !isAbsolute(executablePath)) throw ApiError.conflict('Antigravity is unavailable')
  const installationId = 'agy:' + createHash('sha256').update(cwd).digest('hex')
  const connection = await host.connect({ cwd, installation: {
    engineId: 'antigravity', driverId: 'antigravity-acp', installationId, executablePath,
    distribution: 'system', location: { kind: 'local' }, version: null,
  } })
  return { installationId, ...connection }
}

export async function startAntigravitySession(
  { host, browsers, tools }: LocalRuntime,
  sessionId: string,
  cwd: string,
  binding?: SessionExecutionBinding,
  modelId = binding?.modelId,
  permissionMode?: string,
  additionalDirectories?: string[],
) {
  const identity = antigravityInstallation(host)
  if (identity.accountFingerprint && binding?.accountFingerprint && identity.accountFingerprint !== binding.accountFingerprint) {
    throw ApiError.conflict('Restore the original account before resuming')
  }
  const { installationId, runId, connection } = await connectAntigravity(host, cwd)
  const request: NewSessionInput & { installationId: string } = {
    cwd, installationId, sessionId, model: modelId ? { provider: 'antigravity', model: modelId } : undefined,
    additionalDirectories,
    reasoningEffort: binding?.reasoningEffort,
    // Local auto-approval requires an explicit choice in the current session.
    permissionMode: permissionMode === 'bypassPermissions' ? 'default' : permissionMode,
  }
  try {
    const themeOnly = getSideChat(sessionId)?.purpose === 'theme'
    const current = (owner: RuntimeSession) => host.hasSession(sessionId) && host.getSession(sessionId) === owner
    const open = (mcpServers?: McpServerSpec[], systemPromptAppend?: string) => {
      if (themeOnly && !mcpServers?.some(server => server.name === 'echoflow-theme-diy')) {
        throw ApiError.conflict('Theme design requires an HTTP MCP connection')
      }
      const input = { ...request, mcpServers, systemPromptAppend }
      return binding?.nativeSessionId
        ? host.resumeSession({ ...input, nativeSessionId: binding.nativeSessionId })
        : host.openSession(input)
    }
    const mount = (browserSpecs: McpServerSpec[] = []) => tools
      ? tools.openRuntime(sessionId, connection.capabilities,
          (specs, append) => open([...browserSpecs, ...specs], append), current, themeOnly, cwd)
      : open(browserSpecs)
    return browsers && !themeOnly
      ? await browsers.openRuntime(sessionId, connection.capabilities, mount, current)
      : await mount()
  } catch (error) {
    await host.closeIdleConnection(installationId, runId)
    throw error
  }
}

export async function persistRuntimeConfiguration(
  sessions: SessionService, sessionId: string, owner: RuntimeSession, currentOwner: () => boolean,
) {
  const info = await sessions.getSessionLaunchInfo(sessionId)
  const binding = info?.executionBinding
  if (!info || binding?.driverId !== 'antigravity-acp' || binding.nativeSessionId !== owner.nativeSessionId ||
      binding.accountFingerprint !== owner.accountFingerprint || !currentOwner()) {
    throw ApiError.conflict('Runtime no longer owns this session')
  }
  const configuration = owner.snapshot?.configuration
  if (!configuration) return
  const { permissionMode } = configuration
  const reasoningEffort = configuration.effort?.current
  if (binding.modelId === owner.modelId && binding.reasoningEffort === reasoningEffort &&
      (!permissionMode || permissionMode === info.permissionMode)) return
  await sessions.appendSessionMetadata(sessionId, {
    workDir: info.workDir,
    ...(permissionMode && { permissionMode }),
    executionBinding: { ...binding, modelId: owner.modelId, reasoningEffort },
  }, { ...info, currentOwner })
}

export async function verifyNativeWorkspace(cwd: string) {
  if (!isAbsolute(cwd) || await realpath(cwd) !== cwd || !(await stat(cwd)).isDirectory()) {
    throw ApiError.conflict('Native runtime workspace changed')
  }
}

async function installationIdentity(executablePath: string) {
  return createHash('sha256').update(await realpath(executablePath)).digest('hex')
}

export async function prepareRuntimeBinding(
  sessions: SessionService, installation: RuntimeInstallation, request: NewSessionInput | ResumeSessionInput,
  expectedAccount?: string,
) {
  const { driverId, engineId, installationId, executablePath } = installation
  if (!usesRuntimeTranscript(driverId)) return
  const { sessionId, cwd } = request
  const native = driverId === 'dsh-native'
  const providerId = request.model?.provider
  const modelId = request.model?.model
  const info = await sessions.getSessionLaunchInfo(sessionId)
  const binding = info?.executionBinding
  const nativeSessionId = 'nativeSessionId' in request ? request.nativeSessionId : undefined
  if (!info || info.workDir !== cwd || info.cliRuntimeId || engines[driverId] !== engineId ||
      (info.transcriptMessageCount && !binding) ||
      (binding && (binding.driverId !== driverId || binding.installationId !== installationId)) ||
      binding?.nativeSessionId !== nativeSessionId) {
    throw ApiError.conflict('Session binding does not match this runtime request')
  }
  if (native) {
    if ('nativeSessionId' in request && (request.nativeCheckpoint || info[nativeHistory]?.tracked) &&
        !isDeepStrictEqual(request.nativeCheckpoint, info[nativeHistory]?.checkpoint)) {
      throw new NativeHistoryMismatchError()
    }
    if (!info[runtimeTranscriptVersion] || !sessions.shouldPersistSession() || isSideChatId(sessionId) ||
        (info.transcriptMessageCount && !nativeSessionId) || info.runtimeTail?.inherited) {
      throw ApiError.conflict('Native binding requires a complete product transcript')
    }
    if (installation.location.kind !== 'local' || !isAbsolute(executablePath) ||
        !identifier.safeParse(installationId).success || !(await stat(executablePath)).isFile()) {
      throw ApiError.conflict('Invalid native runtime installation')
    }
    if (!isRuntimeIdentifier(providerId) || !isRuntimeIdentifier(modelId) ||
        !fingerprint.safeParse(expectedAccount).success ||
        (binding && (binding.providerId !== providerId || binding.modelId !== modelId || binding.accountFingerprint !== expectedAccount))) {
      throw ApiError.conflict('Cannot verify the native model provider, model or account')
    }
    await verifyNativeWorkspace(cwd)
  } else if ((nativeSessionId && !binding?.accountFingerprint) ||
      (expectedAccount && binding?.accountFingerprint && expectedAccount !== binding.accountFingerprint)) {
    throw ApiError.conflict('Verify the original Antigravity account before continuing')
  }
  await verifyRuntimeWorkspace(sessionId, info)
  const installationFingerprint = await installationIdentity(executablePath)
  if ((nativeSessionId || binding?.installationFingerprint) && binding?.installationFingerprint !== installationFingerprint) {
    throw ApiError.conflict(native ? 'Restore the original native installation before resuming'
      : 'Restore the original Antigravity installation before resuming')
  }
  return async (session: RuntimeSession, openingCurrent?: () => boolean) => {
    const { accountFingerprint } = session
    if (!fingerprint.safeParse(accountFingerprint).success || (expectedAccount && accountFingerprint !== expectedAccount) ||
        ((nativeSessionId || binding?.accountFingerprint) && binding?.accountFingerprint !== accountFingerprint)) {
      throw ApiError.conflict(native ? 'Verify the original native account before continuing'
        : 'Verify the original Antigravity account before continuing')
    }
    if (nativeSessionId && nativeSessionId !== session.nativeSessionId) throw ApiError.conflict('Runtime resumed a different session')
    if (binding?.modelId && binding.modelId !== session.modelId) throw ApiError.conflict('Runtime model changed during recovery')
    if (native) {
      if (!identifier.safeParse(session.nativeSessionId).success || session.modelId !== modelId ||
          await installationIdentity(executablePath) !== installationFingerprint) {
        throw ApiError.conflict('Native runtime identity changed during startup')
      }
      await verifyNativeWorkspace(cwd)
    }
    await verifyRuntimeWorkspace(sessionId, info)
    const configuration = session.snapshot?.configuration
    const executionBinding: SessionExecutionBinding = {
      ...binding, schemaVersion: 1, engineId, driverId, installationId, cwd, nativeSessionId: session.nativeSessionId,
      ...(native && { providerId }),
      accountFingerprint, installationFingerprint,
      ...(session.modelId ? { modelId: session.modelId } : {}),
      ...(configuration?.effort && { reasoningEffort: configuration.effort.current }),
    }
    if (native) verifiedNativeOwners.set(session, { sessionId, binding: executionBinding })
    try {
      await sessions.appendSessionMetadata(sessionId, {
        workDir: cwd, executionBinding,
        ...(native && { runtimeProviderId: providerId, runtimeModelId: modelId }),
        ...(configuration?.permissionMode && { permissionMode: configuration.permissionMode }),
      }, { ...info, openingCurrent, nativeOwner: native ? session : undefined })
    } catch (error) {
      if (native) verifiedNativeOwners.delete(session)
      throw error
    }
  }
}
