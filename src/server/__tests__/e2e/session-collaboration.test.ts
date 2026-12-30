import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSandboxedTestEnvironment } from '../../../../scripts/pr/test-environment.js'
import type { SessionDelegationBatch } from '../../../shared/sessionDelegation.js'
import type { CollaborationSnapshot } from '../../services/sessionCollaborationService.js'

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 10_000
  let value: T
  do {
    value = await read()
    if (ready(value)) return value
    await Bun.sleep(20)
  } while (Date.now() < deadline)
  throw new Error(`${label}: ${JSON.stringify(value)}`)
}

test('desktop host dispatches independent sessions, exchanges messages, exposes history and stops the group', async () => {
  const home = await mkdtemp(join(tmpdir(), 'session-collaboration-e2e-'))
  const original = { ...process.env }
  const env = createSandboxedTestEnvironment(home, {
    CLAUDE_CLI_PATH: fileURLToPath(new URL('../fixtures/mock-sdk-cli.ts', import.meta.url)),
    ECHOFLOW_DISABLE_TERMINAL_SHELL_ENV: '1', MOCK_SDK_STREAM_DELAY_MS: '100',
    DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
  let server: ReturnType<typeof Bun.serve> | undefined
  let socket: WebSocket | undefined
  let shutdown: (() => Promise<void>) | undefined
  let restoreStartup = () => {}
  try {
    const workDir = join(home, 'project')
    await mkdir(workDir)
    const runtime = await import('../../serverRuntime.js')
    shutdown = runtime.stopServerRuntimeForShutdown
    server = runtime.startServer(0, '127.0.0.1')
    const base = `http://127.0.0.1:${server.port}`
    async function api(path: string, body?: unknown, headers?: Record<string, string>) {
      const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
      const data = await response.json()
      if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(data)}`)
      return data as any
    }
    const provider = await api('/api/providers', { presetId: 'custom', name: 'Collaboration fixture', apiKey: 'fake-key', baseUrl: 'http://127.0.0.1:1', apiFormat: 'anthropic', models: { main: 'mock-opus', haiku: 'mock-opus', sonnet: 'mock-opus', opus: 'mock-opus' } })
    await api(`/api/providers/${provider.provider?.id ?? provider.id}/activate`, {})
    const root = await api('/api/sessions', { workDir })
    const events: any[] = []
    socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws/${root.sessionId}`)
    socket.addEventListener('message', event => events.push(JSON.parse(String(event.data))))
    await eventually(async () => events, values => values.some(value => value.type === 'connected'), 'root websocket')
    socket.send(JSON.stringify({ type: 'user_message', content: 'Coordinate independent tasks' }))
    await eventually(async () => events, values => values.some(value => value.type === 'message_complete'), 'root initial turn')
    const { conversationService } = await import('../../services/conversationService.js')
    // Read only the synthetic process token minted in this isolated test server.
    const sdkHeaders = (sessionId: string) => {
      const token = conversationService['sessions'].get(sessionId)?.sdkToken
      if (!token) throw new Error(`Missing fixture process for session ${sessionId}`)
      return { authorization: `Bearer ${token}`, 'x-session-id': sessionId }
    }
    const headers = sdkHeaders(root.sessionId)
    const tool = (action: string, body: unknown) => api(`/api/session-collaboration/${action}`, body, headers)
    const review = `/api/session-collaboration/${root.sessionId}`
    async function confirmChild(batch: SessionDelegationBatch) {
      expect(batch.sessions).toHaveLength(1)
      const [task] = batch.sessions
      const accepted: SessionDelegationBatch = await api(`${review}/batches/${encodeURIComponent(batch.id)}/confirm`, {
        expectedRevision: batch.revision,
      })
      expect(accepted).toMatchObject({
        id: batch.id, requestId: batch.requestId, callerSessionId: root.sessionId, sessions: [{ id: task.id }],
      })
      expect(['launching', 'launched']).toContain(accepted.state)
      const launched = await eventually(async () => {
        const { batches }: { batches: SessionDelegationBatch[] } = await api(review + '/delegation')
        return batches.find(item => item.id === accepted.id)
      }, item => item?.state === 'launched', `batch ${accepted.id} launched`)
      expect(launched?.sessions).toHaveLength(1)
      const entry = launched?.sessions[0]
      if (typeof entry?.sessionId !== 'string' || !entry.sessionId.trim()) {
        throw new Error(`Missing child session ID for batch ${accepted.id}`)
      }
      expect(entry).toMatchObject({ id: task.id, launched: true })
      const acceptedId = accepted.sessions[0].sessionId
      if (accepted.state === 'launched' || acceptedId !== undefined) expect(acceptedId).toBe(entry.sessionId)
      return { sessionId: entry.sessionId }
    }
    const startSession = conversationService.startSession.bind(conversationService)
    // A launched batch can still be starting its CLI. Reproduce that boundary
    // explicitly instead of depending on a fast or slow CI scheduler.
    const childStartup = Promise.withResolvers<void>()
    const startup = spyOn(conversationService, 'startSession').mockImplementation(async (...args) => {
      if (args[0] !== root.sessionId) await childStartup.promise
      return startSession(...args)
    })
    restoreStartup = () => {
      childStartup.resolve()
      startup.mockRestore()
    }
    const proposals: SessionDelegationBatch[] = await Promise.all([
      tool('create', { prompt: 'MOCK_RECONNECT_GATE Review alpha', title: 'Alpha session', requestId: 'alpha-create' }),
      tool('create', { prompt: 'MOCK_RECONNECT_GATE Review beta', title: 'Beta session', requestId: 'beta-create' }),
    ])
    expect(proposals.every(batch => batch.state === 'review' && batch.sessions.every(item => !item.sessionId))).toBe(true)
    const children: Array<{ sessionId: string }> = []
    for (const batch of proposals) children.push(await confirmChild(batch))
    expect(new Set([root.sessionId, ...children.map(child => child.sessionId)]).size).toBe(3)
    const busyDelivery = await tool('send', { targetSessionId: children[0].sessionId, content: 'Progress while running', messageId: 'busy-message' })
    expect(['queued', 'accepted']).toContain(busyDelivery.status)
    expect(conversationService.hasSession(children[0].sessionId)).toBe(false)
    restoreStartup()
    for (const child of children) {
      await eventually(async () => conversationService.getRecentSdkMessages(child.sessionId),
        messages => messages.some(message => message.type === 'stream_event' && message.event?.type === 'message_start'), 'child CLI reached the stream gate')
    }
    const peerDelivery = await api('/api/session-collaboration/send', { targetSessionId: children[1].sessionId, content: 'Peer finding from alpha', messageId: 'peer-message' }, sdkHeaders(children[0].sessionId))
    expect(peerDelivery.sourceSessionId).toBe(children[0].sessionId)
    for (const child of children) {
      expect(conversationService.getRecentSdkMessages(child.sessionId).some(message => message.type === 'result')).toBe(false)
      await conversationService.requestControl(child.sessionId, { subtype: 'mock_release_reconnect_stream' }, 1000)
    }
    const groupPath = `/api/session-collaboration/${root.sessionId}/status`
    const completed = await eventually<CollaborationSnapshot>(
      () => api(groupPath),
      status => children.every(child => status.members.some(member => member.sessionId === child.sessionId && member.state === 'completed')) &&
        status.messages.filter(message => message.targetSessionId !== root.sessionId).every(message => message.status === 'consumed'),
      'children completed',
    )
    expect(completed.members).toHaveLength(3)
    expect(completed.messages.filter(message => message.targetSessionId !== root.sessionId).every(message => message.status === 'consumed')).toBe(true)
    expect(completed.messages.some(message => message.targetSessionId === root.sessionId)).toBe(true)
    expect(completed.messages).toContainEqual(expect.objectContaining({ id: 'busy-message', targetSessionId: children[0].sessionId, status: 'consumed' }))
    expect(completed.messages).toContainEqual(expect.objectContaining({ id: 'peer-message', targetSessionId: children[1].sessionId, status: 'consumed' }))
    const alternate = await api('/api/providers', { presetId: 'custom', name: 'Alternate fixture', apiKey: 'fake-key-2', baseUrl: 'http://127.0.0.1:1', apiFormat: 'anthropic', models: { main: 'mock-opus', haiku: 'mock-opus', sonnet: 'mock-opus', opus: 'mock-opus' } })
    const alternateId = alternate.provider?.id ?? alternate.id
    await tool('send', { targetSessionId: children[0].sessionId, content: 'Finish this turn before changing provider', messageId: 'before-change' })
    const change = await api(`/api/session-collaboration/${root.sessionId}/model-changes`, {
      requestId: 'after-turn-change', mode: 'after_turn', selections: [{ sessionId: children[0].sessionId, runtime: { providerId: alternateId, modelId: 'mock-opus' } }],
    })
    // The route does not wait: when the child's turn ends while the change is
    // being recorded, the change is already applying when the route answers.
    expect(['pending', 'applying', 'applied']).toContain(change.state)
    const changed = await eventually(() => api(`/api/session-collaboration/${root.sessionId}/delegation`), value => value.changes.some((item: any) => item.id === change.id && item.state === 'applied'), 'after-turn provider applied')
    expect(changed.sessions.find((item: any) => item.sessionId === children[0].sessionId)?.runtime).toMatchObject({ providerId: alternateId, modelId: 'mock-opus' })
    const listed = await api('/api/sessions')
    for (const [index, child] of children.entries()) {
      expect(listed.sessions.some((session: any) => session.id === child.sessionId)).toBe(true)
      const history = await tool('read', { sessionId: child.sessionId, limit: 3 })
      expect(JSON.stringify(history)).toContain(proposals[index].sessions[0].prompt)
    }
    const sent = await tool('send', { targetSessionId: children[0].sessionId, content: 'Second assignment', messageId: 'second-assignment' })
    const duplicate = await tool('send', { targetSessionId: children[0].sessionId, content: 'Second assignment', messageId: 'second-assignment' })
    expect(duplicate.id).toBe(sent.id)
    await eventually(() => api(groupPath), status => status.messages.some((message: any) => message.id === sent.id && message.status === 'consumed'), 'followup consumed')
    // Exercise the idle host admission path, where peer text previously ran
    // the desktop /clear command before reaching the CLI's literal inbox.
    await eventually(() => api(groupPath), status => status.members.some((member: any) => member.sessionId === children[0].sessionId && member.state === 'completed'), 'followup completed')
    await tool('send', { targetSessionId: children[0].sessionId, content: '/clear', messageId: 'literal-clear' })
    await eventually(() => api(groupPath), status => status.messages.some((message: any) => message.id === 'literal-clear' && message.status === 'consumed'), 'literal peer command consumed')
    await eventually(() => api(groupPath), status => status.members.some((member: any) => member.sessionId === children[0].sessionId && member.state === 'completed'), 'literal peer command completed')
    const preserved = await tool('read', { sessionId: children[0].sessionId, limit: 10 })
    expect(JSON.stringify(preserved)).toContain('Review alpha')
    expect(JSON.stringify(preserved)).toContain('/clear')
    const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: workDir })
    await git('init', '--quiet', '--initial-branch=main')
    const existing = join(await realpath(home), 'user checkout')
    await git('worktree', 'add', '--orphan', '-b', 'existing', existing)
    const candidates = () => api(review + '/worktrees')
    const [candidate] = (await candidates()).worktrees
    expect(candidate).toMatchObject({ path: existing, branch: 'existing', available: true })
    const proposal: SessionDelegationBatch = await tool('create', { requestId: 'reuse', prompt: 'Review existing checkout' })
    const route = review + '/batches/' + encodeURIComponent(proposal.id)
    expect(proposal.sessions).toHaveLength(1)
    const selection = { id: proposal.sessions[0].id, runtime: proposal.sessions[0].runtime,
      worktreePath: existing, worktreeRevision: candidate.revision }
    const update = (worktreePath: string) => api(route + '/update', {
      expectedRevision: proposal.revision, selections: [{ ...selection, worktreePath }],
    })
    await expect(tool('create', { requestId: 'forged', prompt: 'Skip review', worktreePath: existing })).rejects.toThrow('400')
    await expect(update(workDir)).rejects.toThrow('409')
    await expect(update(home)).rejects.toThrow('409')
    const foreign = join(home, 'other-repository')
    await git('init', '--quiet', foreign)
    await expect(update(foreign)).rejects.toThrow('409')
    const cancelProposal = await tool('create', { requestId: 'cancel-reuse', prompt: 'Cancel this review' })
    const cancelRoute = review + '/batches/' + encodeURIComponent(cancelProposal.id)
    const pending = await api(cancelRoute + '/update', { expectedRevision: cancelProposal.revision, selections: [selection] })
    await api(cancelRoute + '/cancel', { expectedRevision: pending.revision })
    expect((await candidates()).worktrees[0].available).toBe(true)
    await git('worktree', 'lock', existing)
    await expect(update(existing)).rejects.toThrow('409')
    await git('worktree', 'unlock', existing)
    const file = join(existing, 'keep.txt')
    await writeFile(file, 'user data')
    expect((await candidates()).worktrees[0]).toMatchObject({ available: false, reason: 'dirty' })
    await expect(update(existing)).rejects.toThrow('409')
    await git('-C', existing, 'add', 'keep.txt')
    await expect(update(existing)).rejects.toThrow('409')
    await git('-C', existing, 'rm', '--cached', 'keep.txt')
    await rm(file)
    const saved: SessionDelegationBatch = await update(existing)
    expect(saved.id).toBe(proposal.id)
    expect(saved.sessions[0]).toMatchObject({ worktreePath: existing, worktreeRevision: candidate.revision })
    expect((await candidates()).worktrees[0].reason).toBe('occupied')
    const ownCandidates = await api(review + '/worktrees?batchId=' + encodeURIComponent(saved.id))
    expect(ownCandidates.worktrees[0]).toMatchObject({ path: existing, available: true })
    await expect(api(review + '/worktrees?batchId=unknown')).rejects.toThrow('404')
    await writeFile(file, 'user data')
    await expect(api(route + '/confirm', { expectedRevision: saved.revision })).rejects.toThrow('409')
    expect(await readFile(file, 'utf8')).toBe('user data')
    await rm(file)
    const before = (await git('worktree', 'list', '--porcelain')).stdout
    const child = await confirmChild(saved)
    await eventually(async () => conversationService.getSessionWorkDir(child.sessionId), value => value === existing, 'child checkout')
    expect((await candidates()).worktrees[0]).toMatchObject({ available: false, reason: 'occupied' })
    expect((await api(route + '/confirm', { expectedRevision: saved.revision })).sessions[0].sessionId).toBe(child.sessionId)
    expect((await git('worktree', 'list', '--porcelain')).stdout).toBe(before)
    await writeFile(file, 'keep after stop')
    await api(`/api/session-collaboration/${root.sessionId}/stop`, {})
    expect(await readFile(file, 'utf8')).toBe('keep after stop')
    const stopped = await api(groupPath)
    expect(stopped.members.every((member: any) => member.stopped)).toBe(true)
    expect(events.some(event => event.type === 'system_notification' && event.subtype === 'session_collaboration_updated')).toBe(true)
  } finally {
    restoreStartup()
    socket?.close()
    await shutdown?.()
    server?.stop(true)
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, original)
    await rm(home, { recursive: true, force: true })
  }
}, 30_000)
