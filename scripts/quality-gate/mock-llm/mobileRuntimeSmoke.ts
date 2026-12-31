#!/usr/bin/env bun
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { ApiClient } from '../../../mobile/src/core/client'
import type { ChatState } from '../../../mobile/src/core/types'
import { normalizeHistory } from '../../../mobile/src/core/chat'
import { startLocalRuntimeTest, type LocalRuntimeConnection } from './mobileScenario'
import { loadDashboardSnapshot } from '../../../mobile/src/core/dashboardSync'
import { listArchivedSessions, setSessionArchived } from '../../../mobile/src/core/sessionArchive'
import { openPhone } from '../../../mobile/src/core/localRuntime'
import { savePhoneModel, type ProviderList } from '../../../mobile/src/core/runtimeCatalog'
import { createScheduleInput, newScheduleDraft } from '../../../mobile/src/core/scheduleDraft'
import type { ScheduledTask, TaskRun } from '../../../mobile/src/core/operations'
import { startMockLlmServer } from './server'
import { matchesMobilePrompt, writeOnce, writePrompt } from './mobileRuntime'
import type { MockRequest } from './scriptedModel'
import { SessionTransport, type SocketLike } from '../../../mobile/src/core/sessionTransport'
import { buildMobileRuntime } from '../../build-mobile-runtime'
import { assertCompiledCliZipInstall } from '../compiled-cli-zip'
import { withCleanup, type Cleanup } from '../agent-flow/cleanup'
import { createQualityGateSandbox, realUserConfigDir } from '../sandbox'

const BunSocket = WebSocket as typeof WebSocket & { new(url: string, options: Bun.WebSocketOptions): SocketLike }

async function runPhoneSchedule(client: ApiClient, providerId: string, sessionId?: string) {
  const payload = createScheduleInput({
    local: true, name: 'Phone schedule', prompt: 'Summarize the trip',
    execution: sessionId ? { kind: 'session', targetSessionId: sessionId } : { kind: 'new-session' },
    runtime: { providerId, modelId: 'custom-chat' }, folderPath: '',
    notificationPolicy: 'none', channels: [], useWorktree: false,
  }, { ...newScheduleDraft('UTC'), frequency: 'once' })
  const { task } = await client.post<{ task: ScheduledTask }>('/api/scheduled-tasks', payload)
  assert.equal(task.permissionMode, undefined)
  const path = '/api/scheduled-tasks/' + task.id
  await client.post(path + '/run')
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const { runs } = await client.get<{ runs: TaskRun[] }>(path + '/runs')
    if (runs.length && runs[0]!.status !== 'running') {
      assert.equal(runs.length, 1)
      const run = runs[0]!
      assert.equal(run.status, 'completed', run.error)
      assert.ok(run.sessionId)
      if (sessionId) assert.equal(run.sessionId, sessionId)
      assert.ok(run.output?.includes('已记下新的出发日期。'))
      await client.delete(path)
      return run.sessionId
    }
    await Bun.sleep(100)
  }
  throw new Error('Phone schedule did not complete')
}

export function hasResumedReply(chat: Pick<ChatState, 'usageRevision' | 'items'>, baseline: number | undefined, answer: string) {
  return (chat.usageRevision ?? 0) > (baseline ?? 0)
    && chat.items.some(item => item.type === 'assistant' && item.text.includes(answer))
}

async function continueConversation(client: ApiClient, credential: string, sessionId: string) {
  const prompt = '请把计划改为周六出发 ' + crypto.randomUUID()
  const answer = '已记下新的出发日期。'
  let received = 0
  const startUpstream = () => Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== '/v1/chat/completions' ||
          request.headers.get('Authorization') !== 'Bearer fixture-openai')
        return new Response(null, { status: 400 })
      const body = await request.json() as MockRequest
      if (matchesMobilePrompt(body, prompt)) received++
      const data = [{ role: 'assistant', content: answer }, {}].map((delta, index) => 'data: ' + JSON.stringify({
        id: 'chatcmpl-mobile', object: 'chat.completion.chunk', created: 1, model: 'custom-chat',
        choices: [{ index: 0, delta, finish_reason: index ? 'stop' : null }],
      }) + '\n\n').join('')
      return new Response(data + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    },
  })
  const outcome = Promise.withResolvers<void>()
  let configuring = false
  let sent = false
  let baseline: number | undefined
  const channel = new SessionTransport({
    client, credential, sessionId, platform: 'native',
    newStreamId: () => crypto.randomUUID(),
    socketFactory: ({ url, headers }) => new BunSocket(url, { headers }),
    onState(chat) {
      if (chat.error) return outcome.reject(new Error(String(chat.error)))
      if (!configuring || chat.configPending || chat.runtime?.modelId !== 'custom-chat') return
      if (!sent) {
        sent = true
        baseline = chat.usageRevision
        if (!channel.send({ type: 'user_message', content: prompt })) outcome.reject(new Error('Send failed'))
      } else if (hasResumedReply(chat, baseline, answer)) {
        outcome.resolve()
      }
    },
    onConnection(state) {
      if (state !== 'ready' || configuring) return
      configuring = true
      if (!channel.send({ type: 'set_runtime_config', providerId, modelId: 'custom-chat' }))
        outcome.reject(new Error('Configuration failed'))
    },
    onError: message => outcome.reject(new Error(String(message))),
  })
  let providerId: string
  let upstream: ReturnType<typeof startUpstream> | undefined
  const timer = setTimeout(() => outcome.reject(new Error('Resumed chat timed out, sent=' + sent + ', received=' + received)), 30_000)
  await withCleanup(async () => {
    upstream = startUpstream()
    await savePhoneModel(client, {
      apiFormat: 'openai_chat', baseUrl: 'http://127.0.0.1:' + upstream.port + '/v1',
      apiKey: 'fixture-openai', model: 'custom-chat',
    })
    const saved = await client.get<ProviderList>('/api/providers')
    assert.ok(saved.activeId)
    providerId = saved.activeId
    const previous = saved.providers.find(provider => provider.id !== providerId)!
    assert.equal(previous.apiFormat, 'anthropic')
    await savePhoneModel(client, {
      name: 'Original phone provider', model: previous.models.main!, baseUrl: previous.baseUrl,
      apiFormat: 'anthropic', apiKey: '',
    }, previous)
    const renamed = await client.get<ProviderList>('/api/providers')
    assert.equal(renamed.activeId, providerId)
    const original = renamed.providers.find(provider => provider.id === previous.id)
    assert.ok(original)
    assert.equal(original.name, 'Original phone provider')
    assert.equal(original.hasApiKey, true)
    await assert.rejects(client.delete('/api/providers/' + providerId), { status: 409 })
    channel.start()
    await outcome.promise
    assert.equal(received, 1, 'Expected one resumed user prompt upstream')
    const afterReply = await loadDashboardSnapshot(client, new AbortController().signal)
    assert.equal(afterReply.activity.find(item => item.id === sessionId)?.terminalOutcome, 'completed')
    console.log('PASS resumed chat: user text, provider switch and streamed response')
    // The edit action previews and rewinds while the CLI that answered is still alive.
    const before = await client.history(sessionId)
    const target = before.messages.findLast(item => item.type === 'user')
    assert.ok(target)
    const path = '/api/sessions/' + sessionId + '/rewind'
    const selector = { targetUserMessageId: target.id, expectedContent: prompt, mode: 'conversation' }
    const { previewToken } = await client.post<{ previewToken: string }>(path, { ...selector, dryRun: true })
    assert.ok(previewToken)
    await client.post(path, { ...selector, previewToken })
    const after = await client.history(sessionId)
    assert.deepEqual(after.messages.map(item => item.id), before.messages.slice(0, before.messages.indexOf(target)).map(item => item.id))
    assert.equal(received, 1)
    console.log('PASS phone edit: rewind a live CLI using its original preview and preserve earlier messages')
    const created = await runPhoneSchedule(client, providerId)
    assert.notEqual(created, sessionId)
    await runPhoneSchedule(client, providerId, created)
    console.log('PASS phone schedule: new session and follow-up in the existing session')
    await client.delete('/api/providers/' + previous.id)
    const remaining = await client.get<ProviderList>('/api/providers')
    assert.deepEqual(remaining.providers.map(provider => provider.id), [providerId])
    console.log('PASS phone provider rename, active provider conflict and inactive provider deletion')
  }, () => clearTimeout(timer), () => channel.dispose(), () => upstream?.stop(true))
}

export async function withMobileServer(
  child: Bun.PipedSubprocess,
  credential: string,
  run: () => Promise<void>,
  ...cleanup: Cleanup[]
) {
  const logs = Promise.allSettled([child.stdout, child.stderr].map(async stream => new Response(stream).text()))
  let timer: ReturnType<typeof setTimeout> | undefined
  async function closeInput() {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`server exited before stdin EOF (${child.signalCode ?? child.exitCode})`)
    }
    timer = setTimeout(() => child.kill('SIGKILL'), 15_000)
    try {
      await child.stdin.end()
    } catch (error) {
      child.kill('SIGKILL')
      throw error
    }
  }
  async function checkExit() {
    await child.exited.finally(() => clearTimeout(timer))
    await logs
    assert.equal(child.exitCode, 0, 'server failed to exit on stdin EOF')
  }
  try {
    await withCleanup(run, ...cleanup, closeInput, checkExit)
  } catch (error) {
    const output = (await logs).map(log => log.status === 'fulfilled' ? log.value : String(log.reason)).join('\n')
    if (output.trim()) console.error(output.replaceAll(credential, '[redacted]').slice(-1500))
    throw error
  }
}

async function scenario(binary: string, root: string, action: 'allow' | 'deny' | 'cancel' | 'restart') {
  const instanceId = crypto.randomUUID()
  const credential = crypto.randomUUID()
  const temp = join(root, 'run-' + instanceId)
  const ready = join(temp, 'ready.json')
  const workDir = join(root, 'project')
  const file = join(workDir, 'tasks.md')
  mkdirSync(temp, { recursive: true })
  const child = Bun.spawn([
    binary, 'server', '--app-root', root, '--host', '127.0.0.1', '--port', '0', '--auth-required',
  ], {
    cwd: root,
    env: {
      HOME: root, CLAUDE_CONFIG_DIR: join(root, '.claude'), TMPDIR: temp,
      PATH: temp, ECHOFLOW_LOCAL_ACCESS_TOKEN: credential,
      ECHOFLOW_MOBILE_INSTANCE: instanceId, ECHOFLOW_MOBILE_READY_PATH: ready,
    },
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  })
  let test: ReturnType<typeof startLocalRuntimeTest> | undefined
  let cli: string | undefined
  let fixture: ReturnType<typeof startMockLlmServer> | undefined
  await withMobileServer(child, credential, async () => {
    const deadline = Date.now() + 45_000
    while (!existsSync(ready)) {
      assert.equal(child.exitCode, null, 'server exited before readiness')
      assert.ok(Date.now() < deadline, 'readiness timeout')
      await Bun.sleep(40)
    }
    const receipt = readFileSync(ready, 'utf8')
    assert.ok(!receipt.includes(credential))
    const launch = { ...JSON.parse(receipt), credential }
    assert.equal(launch.protocol, 2)
    assert.equal(launch.instanceId, instanceId)
    assert.equal(launch.workDir, workDir)
    assert.ok(!launch.providerId)
    const phone = await openPhone({
      available: true, start: async () => launch, stop: async () => {},
    }, (host, key, localInstanceId) => new ApiClient(host, key, { localInstanceId }))
    const host = phone.host
    const client = new ApiClient(host, credential, { localInstanceId: instanceId })
    const snapshot = await loadDashboardSnapshot(client, new AbortController().signal)
    const providers = await client.get<ProviderList>('/api/providers')
    if (action === 'restart') {
      assert.ok(providers.providers.some(provider => provider.id === providers.activeId && provider.hasApiKey))
      assert.equal(snapshot.sessions.length, 1)
      const session = snapshot.sessions[0]!
      assert.equal(session.workDir, workDir)
      const completion = snapshot.activity.find(item => item.id === session.id)
      assert.equal(completion?.terminalOutcome, 'completed', 'successful phone chat missing after restart')
      assert.ok(completion.completedAt && completion.completedAt > 0)
      const { messages } = await client.history(session.id)
      const items = normalizeHistory(messages)
      assert.equal(items.filter(item => item.type === 'user' && item.text === writePrompt).length, 1)
      assert.equal(items.filter(item => item.type === 'assistant' && item.text === '已写入 tasks.md。').length, 1)
      const search = await client.post<{ results: { sessionId: string }[] }>('/api/search/sessions', {
        query: '已写入 tasks.md', matchesPerSession: 1,
      })
      assert.deepEqual(search.results.map(row => row.sessionId), [session.id])
      const { signal } = new AbortController()
      await setSessionArchived(client, session.id, true, signal)
      assert.equal((await client.listSessions()).total, 0)
      const archived = await listArchivedSessions(client, 0, signal)
      assert.deepEqual(archived.sessions.map(row => row.id), [session.id])
      await setSessionArchived(client, session.id, false, signal)
      assert.deepEqual((await client.listSessions()).sessions.map(row => row.id), [session.id])
      console.log('PASS phone history: search a reply, archive and restore before continuing')
      assert.equal(readFileSync(file, 'utf8'), '# 待办清单\n\n- [ ] 确认本机运行\n')
      const fileView = await client.get<{ content: string }>('/api/sessions/' + session.id + '/workspace/file?path=tasks.md')
      assert.ok(fileView.content.includes('确认本机运行'))
      await continueConversation(client, credential, session.id)
      return
    }
    assert.equal(providers.providers.length, 0)
    assert.equal((await client.get<{ hasAuth: boolean }>('/api/providers/auth-status')).hasAuth, false)
    assert.equal(snapshot.sessions.length, 0)
    fixture = startMockLlmServer(writeOnce(workDir))
    await savePhoneModel(client, {
      apiFormat: 'anthropic', baseUrl: fixture.url, apiKey: 'mock-key-for-local-research', model: 'mock-model',
    })
    const saved = await client.get<ProviderList>('/api/providers')
    assert.ok(saved.activeId)
    assert.equal((await client.get<{ hasAuth: boolean }>('/api/providers/auth-status?providerId=' + saved.activeId)).hasAuth, true)
    assert.equal(saved.providers.length, 1)
    assert.ok(!JSON.stringify(saved).includes('mock-key-for-local-research'))
    const connection: LocalRuntimeConnection = { ...launch, providerId: saved.activeId }
    const current = await client.get<{ model: { id: string } }>('/api/models/current')
    assert.equal(current.model.id, 'mock-model')
    for (const path of ['/api/models', '/api/effort', '/api/permissions/mode', '/api/sessions/recent-projects'])
      await client.get(path)
    for (const route of ['/api/status', '/api/providers', '/api/sessions']) {
      const response = await fetch(host.url + route, { redirect: 'error' })
      assert.ok([401, 403].includes(response.status), route + ' unauthenticated: ' + response.status)
    }
    await assert.rejects(new ApiClient(host, crypto.randomUUID(), { localInstanceId: instanceId }).verify(), { status: 401 })
    await assert.rejects(new ApiClient(host, credential, { localInstanceId: crypto.randomUUID() }).verify(), { code: 'LOCAL_INSTANCE_MISMATCH' })
    const outcome = Promise.withResolvers<void>()
    let sawApproval = false
    let lastPhase = 'starting'
    test = startLocalRuntimeTest(connection, {
      client, random: crypto,
      async inspect() {
        const exists = existsSync(file)
        return { exists, matches: exists && readFileSync(file, 'utf8') === '# 待办清单\n\n- [ ] 确认本机运行\n' }
      },
      socketFactory: ({ url, headers }) => new BunSocket(url, { headers }),
      onState(state) {
        lastPhase = state.phase
        if (state.phase === 'failed') outcome.reject(new Error(state.error + ' ' + (state.chat?.error ?? '')))
        if (state.phase === 'approval' && !sawApproval) {
          sawApproval = true
          queueMicrotask(() => {
            try {
              assert.ok(!existsSync(file), 'file exists before approval')
              const children = readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8')
              cli = children.trim().split(/\s+/).find(pid => {
                try {
                  return readlinkSync('/proc/' + pid + '/exe') === binary
                } catch {
                  return false
                }
              })
              assert.ok(cli, 'missing CLI child running the same executable')
              if (action === 'cancel') return outcome.resolve()
              assert.ok(test?.decide(action))
              assert.equal(test?.decide(action), false, 'duplicate approval accepted')
            } catch (error) {
              outcome.reject(error)
            }
          })
        }
        if (state.phase === 'done') {
          const expected = action === 'allow' ? '已写入 tasks.md。' : '已拒绝写入。'
          if (state.chat?.items.some(item => item.type === 'assistant' && item.text.includes(expected)))
            outcome.resolve()
          else outcome.reject(new Error('Missing assistant reply after the tool result'))
        }
      },
    })
    const timeout = setTimeout(() => outcome.reject(new Error('Timed out in ' + lastPhase)), deadline - Date.now())
    try {
      await outcome.promise
    } finally {
      clearTimeout(timeout)
    }
    assert.ok(sawApproval)
    assert.equal((await client.listSessions()).sessions.length, 1)
  }, () => test?.dispose(), () => fixture?.stop())
  if (action === 'restart') {
    console.log('PASS cold restart: provider, project, conversation and file recovered')
    return
  }
  assert.ok(cli && !existsSync('/proc/' + cli), 'CLI survived server shutdown')
  if (action === 'allow') assert.equal(readFileSync(file, 'utf8'), '# 待办清单\n\n- [ ] 确认本机运行\n')
  else assert.equal(existsSync(file), false)
  console.log('PASS mobile runtime Linux x64:', action, 'and clean EOF shutdown')
}

if (import.meta.main) {
  const sandbox = createQualityGateSandbox({
    label: 'mobile-runtime', seedProviders: false,
    sourceConfigDir: realUserConfigDir(), source: { PATH: process.env.PATH, NODE_ENV: 'test' },
  })
  await withCleanup(async () => {
    const dir = join(sandbox.home, 'core')
    await buildMobileRuntime('--linux-smoke', dir)
    const binary = join(dir, 'libagentmates-sidecar.so')
    for (const action of ['allow', 'deny', 'cancel'] as const)
      await scenario(binary, join(sandbox.home, action), action)
    await scenario(binary, join(sandbox.home, 'allow'), 'restart')
    await assertCompiledCliZipInstall(binary, 'mobile')
    console.log('PASS mobile runtime Linux x64: offline plugin ZIP install and reload')
  }, () => assert.deepEqual(sandbox.detectUserStateMutations(), []), () => sandbox.cleanup())
}
