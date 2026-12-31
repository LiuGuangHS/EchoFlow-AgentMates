import { feature } from 'bun:bundle'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'
import type { BuiltInAgentDefinition } from '../tools/AgentTool/loadAgentsDir.js'
import { validateUuid } from '../utils/uuid.js'

const forkPath = process.env.COORDINATOR_RESUME_TEST_PATH

if (!forkPath) {
  test('coordinator capability accepts exactly one valid worker alongside other agents', async () => {
    const mode = await import('./coordinatorMode.js')
    const original = { ...await import('./workerAgent.js') }
    const path = require.resolve('./workerAgent.js')
    const worker = {
      agentType: 'worker', source: 'built-in', baseDir: 'built-in',
      whenToUse: 'fixture', getSystemPrompt: () => 'worker fixture',
    } satisfies BuiltInAgentDefinition
    const companion = { ...worker, agentType: 'companion' }
    const roster = [companion, worker]
    const factory = mock(() => roster)
    expect(mode.loadWorkerAgents({ getCoordinatorAgents: factory })).toBe(roster)
    expect(mode.loadWorkerAgents({ getCoordinatorAgents: () => [worker, worker] })).toBeUndefined()
    expect(mode.loadWorkerAgents({ getCoordinatorAgents: () => [companion] })).toBeUndefined()
    factory.mockClear()
    try {
      delete require.cache[path]
      mock.module('./workerAgent.js', () => ({ getCoordinatorAgents: factory }))
      if (feature('COORDINATOR_MODE')) {
        expect(mode.requireCoordinatorAgents()).toBe(roster)
        roster.push(worker)
        expect(mode.requireCoordinatorAgents).toThrow(mode.CoordinatorUnavailableError)
      } else {
        expect(mode.requireCoordinatorAgents).toThrow(mode.CoordinatorUnavailableError)
        expect(factory).not.toHaveBeenCalled()
      }
    } finally {
      delete require.cache[path]
      mock.module('./workerAgent.js', () => original)
    }
  })

  // Bun folds feature() on import. Reopen the persisted fork in a fresh process.
  test.each(['off', 'on'])('cold fork resume with COORDINATOR_MODE %s', async flag => {
    const { createSessionBranch } = await import('../utils/sessionBranching.js')
    const { createUserMessage } = await import('../utils/messages.js')
    const home = await mkdtemp(join(tmpdir(), 'coordinator-resume-'))
    try {
      const sessionId = crypto.randomUUID()
      const sourceTranscriptPath = join(home, `${sessionId}.jsonl`)
      const rows = [
        { type: 'mode', sessionId, mode: 'coordinator' },
        { ...createUserMessage({ content: 'fork me' }), sessionId, parentUuid: null, isSidechain: false, cwd: home },
        { type: 'mode', sessionId, mode: 'normal' },
      ]
      await writeFile(sourceTranscriptPath, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
      const fork = await createSessionBranch({ sourceSessionId: sessionId, sourceTranscriptPath })
      const bytes = await readFile(fork.forkPath, 'utf8')
      const child = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install',
        ...(flag === 'on' ? ['--feature=COORDINATOR_MODE'] : []),
        'test', '--max-concurrency=1', '--timeout=20000',
        '--preload', join(import.meta.dir, '../../preload.ts'), import.meta.path,
      ], {
        cwd: home,
        env: createSandboxedTestEnvironment(home, {
          PATH: process.env.PATH ?? '',
          COORDINATOR_RESUME_TEST_PATH: fork.forkPath,
          COORDINATOR_RESUME_TEST_FLAG: flag,
          CLAUDE_CODE_SIMPLE: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        }),
        timeout: 15_000,
      })
      expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
      expect(await readFile(fork.forkPath, 'utf8')).toBe(bytes)
    } finally {
      removeTestSandbox(home, 'coordinator-resume')
    }
  }, 20_000)
} else {
  const enabled = process.env.COORDINATOR_RESUME_TEST_FLAG === 'on'
  const { loadConversationForResume, loadMessagesFromJsonlPath, ResumeMessageNotFoundError } =
    await import('../utils/conversationRecovery.js')
  const { getIsInteractive, getSessionId, getSessionProjectDir, setIsInteractive, switchSession } =
    await import('../bootstrap/state.js')
  const { getDefaultAppState } = await import('../state/AppStateStore.js')
  const { getBuiltInAgents, getBuiltInAgentsWithoutOverrides } = await import('../tools/AgentTool/builtInAgents.js')
  const { getAgentDefinitionsWithOverrides } = await import('../tools/AgentTool/loadAgentsDir.js')
  const { processResumedConversation } = await import('../utils/sessionRestore.js')
  const modeApi = await import('./coordinatorMode.js')
  const interactive = getIsInteractive()

  afterEach(() => {
    delete process.env.CLAUDE_CODE_COORDINATOR_MODE
    delete process.env.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS
    setIsInteractive(interactive)
  })

  test('only enabled builds match the persisted mode when processing resume', async () => {
    const { parseSessionIdentifier } = await import('../utils/sessionUrl.js')
    const initialState = getDefaultAppState()
    process.env.CLAUDE_CODE_COORDINATOR_MODE = '1'
    expect(modeApi.isCoordinatorMode()).toBe(enabled)
    const parsed = parseSessionIdentifier(forkPath)!
    const loaded = await loadConversationForResume(parsed.sessionId, parsed.jsonlFile!)
    const forkId = validateUuid(basename(forkPath, '.jsonl'))
    expect(forkId).not.toBeNull()
    if (!forkId || !loaded) throw new Error('Expected a persisted fork with a valid session ID')
    expect(loaded?.sessionId).toBe(forkId)
    expect(loaded?.mode).toBe('normal')
    expect(process.env.CLAUDE_CODE_COORDINATOR_MODE).toBe('1')
    using match = spyOn(modeApi, 'matchSessionMode')
    const resumed = await processResumedConversation(loaded, { forkSession: true }, {
      modeApi, initialState, currentCwd: process.cwd(), cliAgents: [],
      agentDefinitions: initialState.agentDefinitions, mainThreadAgentDefinition: undefined,
      hasExplicitCliEffort: false,
    })
    expect(match).toHaveBeenCalledTimes(enabled ? 1 : 0)
    if (enabled) expect(process.env.CLAUDE_CODE_COORDINATOR_MODE).toBeUndefined()
    else expect(process.env.CLAUDE_CODE_COORDINATOR_MODE).toBe('1')
    expect(resumed.messages.filter(message => message.type === 'system')).toHaveLength(enabled ? 1 : 0)
  })

  test('a saved coordinator mode cannot activate coordinator in a lean session', async () => {
    const { initializeSessionAgentProfile, setAgentProfile } = await import('../utils/agentProfile.js')
    const { createUserMessage } = await import('../utils/messages.js')
    const sessionStart = await import('../utils/sessionStart.js')
    const { getTranscriptPathForSession } = await import('../utils/sessionStorage.js')
    const sessionId = crypto.randomUUID()
    const path = getTranscriptPathForSession(sessionId)
    const rows = [
      { type: 'session-meta', sessionId, agentProfile: 'lean' },
      { ...createUserMessage({ content: 'lean prompt' }), sessionId, parentUuid: null },
      { type: 'mode', sessionId, mode: 'coordinator' },
    ]
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    delete process.env.CLAUDE_CODE_COORDINATOR_MODE
    delete process.env.CLAUDE_CODE_SIMPLE
    using hooks = spyOn(sessionStart, 'processSessionStartHooks').mockResolvedValue([])
    try {
      await initializeSessionAgentProfile({ print: true, resume: sessionId })
      const resume = loadConversationForResume(sessionId, undefined)
      if (enabled) {
        await expect(resume).rejects.toThrow('--agent-profile lean cannot be combined with CLAUDE_CODE_COORDINATOR_MODE')
        expect(hooks).not.toHaveBeenCalled()
      } else {
        expect((await resume)?.mode).toBe('coordinator')
        expect(hooks).toHaveBeenCalledTimes(1)
      }
    } finally {
      setAgentProfile('standard')
      process.env.CLAUDE_CODE_SIMPLE = '1'
    }
  })

  test('ordinary sessions keep public agents and ignore legacy mode metadata', () => {
    if (!enabled) process.env.CLAUDE_CODE_COORDINATOR_MODE = '1'
    expect(modeApi.isCoordinatorMode()).toBe(false)
    expect(modeApi.getCoordinatorUserContext([])).toEqual({})
    expect(getBuiltInAgents().map(agent => agent.agentType)).toEqual(
      expect.arrayContaining(['general-purpose', 'Explore', 'Plan', 'verification']),
    )
    expect(modeApi.matchSessionMode(undefined)).toBeUndefined()
    expect(modeApi.matchSessionMode('normal')).toBeUndefined()
    if (!enabled) {
      expect(process.env.CLAUDE_CODE_COORDINATOR_MODE).toBe('1')
      delete process.env.CLAUDE_CODE_COORDINATOR_MODE
      expect(modeApi.matchSessionMode('coordinator')).toBeUndefined()
      expect(process.env.CLAUDE_CODE_COORDINATOR_MODE).toBeUndefined()
    }
  })

  if (enabled) {
    const unavailable = /Coordinator mode is unavailable.*worker/i

    test('explicit startup rejects a missing worker even when the mode already matches', async () => {
      process.env.CLAUDE_CODE_COORDINATOR_MODE = 'yes'
      expect(getBuiltInAgentsWithoutOverrides).toThrow(unavailable)
      expect(getBuiltInAgents).toThrow(unavailable)
      expect(() => modeApi.matchSessionMode('coordinator')).toThrow(unavailable)
      const cwd = tmpdir()
      try {
        await expect(getAgentDefinitionsWithOverrides(cwd)).rejects.toThrow(unavailable)
      } finally {
        getAgentDefinitionsWithOverrides.cache.delete(cwd)
      }
      expect(process.env.CLAUDE_CODE_COORDINATOR_MODE).toBe('yes')
    })

    test('SDK opt-out applies only to noninteractive agent lists and cannot advertise a missing worker', async () => {
      const { createToolUseContext } = await import('../../tests/fixtures/toolUseContext.js')
      const { buildEffectiveSystemPrompt } = await import('../utils/systemPrompt.js')
      process.env.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS = 'true'
      process.env.CLAUDE_CODE_COORDINATOR_MODE = '1'
      setIsInteractive(false)
      expect(getBuiltInAgentsWithoutOverrides()).toEqual([])
      expect(getBuiltInAgents()).toEqual([])
      expect(() => modeApi.getCoordinatorUserContext([])).toThrow(unavailable)
      expect(modeApi.getCoordinatorSystemPrompt).toThrow(unavailable)
      const prompt = {
        toolUseContext: createToolUseContext(getDefaultAppState()),
        mainThreadAgentDefinition: undefined,
        customSystemPrompt: undefined,
        defaultSystemPrompt: ['default'],
        appendSystemPrompt: undefined,
      }
      expect(() => buildEffectiveSystemPrompt(prompt)).toThrow(unavailable)
      setIsInteractive(true)
      expect(getBuiltInAgents).toThrow(unavailable)
    })

    test('a missing worker blocks plan, file, skill and hook restoration before a normal retry', async () => {
      const { getInvokedSkills, getPlanSlugCache } = await import('../bootstrap/state.js')
      const { createUserMessage, createAssistantMessage } = await import('../utils/messages.js')
      const { getSessionFilesLite, getTranscriptPathForSession } = await import('../utils/sessionStorage.js')
      const plans = await import('../utils/plans.js')
      const history = await import('../utils/fileHistory.js')
      const sessionStart = await import('../utils/sessionStart.js')
      const sessionId = crypto.randomUUID()
      const path = getTranscriptPathForSession(sessionId)
      const skill = 'fixture-' + sessionId
      const prompt = createUserMessage({ content: 'stored request', permissionMode: 'plan' })
      const attachment = crypto.randomUUID()
      const meta = { sessionId, cwd: process.cwd(), isSidechain: false, version: '9.9.9', userType: 'external' }
      const rows = [
        { ...meta, ...prompt, parentUuid: null, slug: 'stored-plan' },
        {
          ...meta, type: 'attachment', uuid: attachment, parentUuid: prompt.uuid, timestamp: prompt.timestamp,
          attachment: { type: 'invoked_skills', skills: [
            { name: skill, path: 'fixture/SKILL.md', content: 'stored instructions' },
          ] },
        },
        { ...meta, ...createAssistantMessage({ content: 'stored reply' }), parentUuid: attachment },
        { type: 'mode', sessionId, mode: 'coordinator' },
      ]
      const bytes = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, bytes)
      const log = (await getSessionFilesLite(dirname(path))).find(entry => entry.sessionId === sessionId)!
      expect(log.fullPath).toBe(path)
      using plan = spyOn(plans, 'copyPlanForResume')
      using files = spyOn(history, 'copyFileHistoryForResume').mockResolvedValue(undefined)
      using hooks = spyOn(sessionStart, 'processSessionStartHooks').mockResolvedValue([])
      const beforeRestore = mock(() => {
        expect(plan).not.toHaveBeenCalled()
        expect(files).not.toHaveBeenCalled()
        expect(hooks).not.toHaveBeenCalled()
        expect(getInvokedSkills().has(':' + skill)).toBe(false)
      })
      try {
        await expect(loadConversationForResume(log, undefined, { beforeRestore, resumeSessionAt: crypto.randomUUID() }))
          .rejects.toThrow(ResumeMessageNotFoundError)
        await expect(loadConversationForResume(log, undefined, { beforeRestore }))
          .rejects.toThrow(modeApi.CoordinatorUnavailableError)
        await expect(loadConversationForResume(sessionId, path, { beforeRestore }))
          .rejects.toThrow(modeApi.CoordinatorUnavailableError)
        expect(beforeRestore).not.toHaveBeenCalled()
        expect(plan).not.toHaveBeenCalled()
        expect(files).not.toHaveBeenCalled()
        expect(hooks).not.toHaveBeenCalled()
        expect(getPlanSlugCache().has(sessionId)).toBe(false)
        expect(getInvokedSkills().has(':' + skill)).toBe(false)
        expect(process.env.CLAUDE_CODE_COORDINATOR_MODE).toBeUndefined()
        expect(await readFile(path, 'utf8')).toBe(bytes)

        const normal = JSON.stringify({ type: 'mode', sessionId, mode: 'normal' })
        await writeFile(path, bytes + normal + '\n')
        const restored = await loadConversationForResume(log, undefined, { beforeRestore })
        expect(restored?.mode).toBe('normal')
        expect(restored?.messages[0]).toMatchObject({ uuid: prompt.uuid, permissionMode: 'plan' })
        expect(beforeRestore).toHaveBeenCalledTimes(1)
        expect(plan).toHaveBeenCalledTimes(1)
        expect(files).toHaveBeenCalledTimes(1)
        expect(hooks).toHaveBeenCalledTimes(1)
        expect(getPlanSlugCache().get(sessionId)).toBe('stored-plan')
        expect(getInvokedSkills().get(':' + skill)?.content).toBe('stored instructions')
      } finally {
        getInvokedSkills().delete(':' + skill)
        getPlanSlugCache().delete(sessionId)
      }
    })

    test('the bound runtime owns coordinator history before any worker lookup', async () => {
      const { getCwd } = await import('../utils/cwd.js')
      const { createUserMessage } = await import('../utils/messages.js')
      const sessionId = crypto.randomUUID()
      const path = join(tmpdir(), sessionId + '.jsonl')
      const executionBinding = {
        schemaVersion: 1, driverId: 'claude-agent-sdk', engineId: 'claude-code',
        installationId: 'fixture', nativeSessionId: sessionId, cwd: getCwd(),
      }
      const rows = [
        { type: 'session-meta', sessionId, executionBinding },
        { ...createUserMessage({ content: 'bound prompt' }), sessionId, parentUuid: null },
        { type: 'mode', sessionId, mode: 'coordinator' },
      ]
      const bytes = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
      await writeFile(path, bytes)
      using lookup = spyOn(modeApi, 'requireCoordinatorAgents')
      await expect(loadConversationForResume(sessionId, path)).rejects.toThrow('Resume this session with its bound runtime')
      expect(lookup).not.toHaveBeenCalled()
      expect(await readFile(path, 'utf8')).toBe(bytes)
    })

    test.each([false, true])('a coordinator leaf fails before switching session or cache (fork=%p)', async forkSession => {
      const { createUserMessage } = await import('../utils/messages.js')
      const currentCwd = process.cwd()
      const session = getSessionId()
      const project = getSessionProjectDir()
      const parent = crypto.randomUUID()
      const sessionId = crypto.randomUUID()
      const transcriptPath = join(tmpdir(), sessionId + '.jsonl')
      const first = createUserMessage({ content: 'inherited prompt' })
      const leaf = createUserMessage({ content: 'fork prompt' })
      const rows = [
        { ...first, sessionId: parent, parentUuid: null, isSidechain: false },
        { ...leaf, sessionId, parentUuid: first.uuid, isSidechain: false },
        { type: 'mode', sessionId, mode: 'normal' },
        { type: 'mode', sessionId, mode: 'coordinator' },
        { type: 'mode', sessionId: parent, mode: 'normal' },
      ]
      const bytes = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
      await writeFile(transcriptPath, bytes)
      const loaded = await loadMessagesFromJsonlPath(transcriptPath)
      expect(loaded).toMatchObject({ sessionId, mode: 'coordinator' })
      expect(loaded.messages.map(message => message.uuid)).toEqual([first.uuid, leaf.uuid])
      const before = structuredClone(loaded.messages)
      process.env.CLAUDE_CODE_COORDINATOR_MODE = '0'
      const agentDefinitions = await getAgentDefinitionsWithOverrides(currentCwd)
      try {
        const resume = processResumedConversation(loaded, { forkSession, transcriptPath }, {
          modeApi, currentCwd, agentDefinitions, cliAgents: [],
          initialState: getDefaultAppState(), mainThreadAgentDefinition: undefined,
          hasExplicitCliEffort: false,
        })
        await expect(resume).rejects.toThrow(modeApi.CoordinatorUnavailableError)
        expect(getSessionId()).toBe(session)
        expect(getSessionProjectDir()).toBe(project)
        expect(loaded.messages).toEqual(before)
        expect(await readFile(transcriptPath, 'utf8')).toBe(bytes)
        expect(process.env.CLAUDE_CODE_COORDINATOR_MODE).toBe('0')
        expect(await getAgentDefinitionsWithOverrides(currentCwd)).toBe(agentDefinitions)
        expect(agentDefinitions.activeAgents.map(agent => agent.agentType)).toContain('general-purpose')
      } finally {
        if (getSessionId() !== session || getSessionProjectDir() !== project) switchSession(session, project)
        getAgentDefinitionsWithOverrides.cache.delete(currentCwd)
      }
    })

    test('bare coordinator tools respect deny rules before filtering in both entry points', async () => {
      const { getEmptyToolPermissionContext } = await import('../Tool.js')
      const { getTools } = await import('../tools.js')
      const { applyCoordinatorToolFilter, mergeAndFilterTools } = await import('../utils/toolPool.js')
      process.env.CLAUDE_CODE_COORDINATOR_MODE = '1'
      const permission = getEmptyToolPermissionContext()
      const tools = getTools(permission)
      expect(tools.map(tool => tool.name)).toContain('Read')
      const denied = getTools({ ...permission, alwaysDenyRules: { projectSettings: ['Agent'] } })
      for (const { pool, expected } of [
        { pool: tools, expected: ['Agent', 'SendMessage', 'TaskStop'] },
        { pool: denied, expected: ['SendMessage', 'TaskStop'] },
      ]) {
        expect(mergeAndFilterTools([], pool, permission.mode).map(tool => tool.name)).toEqual(expected)
        expect(applyCoordinatorToolFilter(pool).map(tool => tool.name).sort()).toEqual(expected)
      }
      expect(modeApi.matchSessionMode('normal')).toContain('Exited coordinator mode')
      expect(modeApi.isCoordinatorMode()).toBe(false)
      expect(mergeAndFilterTools([], getTools(permission), permission.mode).map(tool => tool.name)).toContain('Read')
    })

    test('only a real built-in worker enables the coordinator agent set', async () => {
      const original = { ...(await import('./workerAgent.js')) }
      const worker = {
        agentType: 'worker', source: 'built-in', baseDir: 'built-in',
        whenToUse: 'fixture', getSystemPrompt: () => 'worker fixture',
      } satisfies BuiltInAgentDefinition
      const factory = mock(() => [worker])
      try {
        mock.module('./workerAgent.js', () => ({ __stubMissing: true, getCoordinatorAgents: factory }))
        expect(() => modeApi.matchSessionMode('coordinator')).toThrow(unavailable)
        expect(factory).not.toHaveBeenCalled()
        mock.module('./workerAgent.js', () => ({}))
        expect(modeApi.requireCoordinatorAgents).toThrow(unavailable)
        const cause = new Error('worker initialization failed')
        mock.module('./workerAgent.js', () => ({
          getCoordinatorAgents() { throw cause },
        }))
        expect(() => modeApi.matchSessionMode('coordinator')).toThrow(
          expect.objectContaining({ name: 'CoordinatorUnavailableError', cause }),
        )
        for (const agents of [
          null, [], [{ ...worker, agentType: 'general-purpose' }],
          [{ ...worker, source: 'plugin' }], [{ ...worker, getSystemPrompt: undefined }],
          [worker, null], [worker, worker], [worker, { ...worker, source: 'plugin' }],
          [worker, { ...worker, agentType: '', getSystemPrompt: undefined }],
          Object.assign(new Array(2), { 1: worker }),
        ]) {
          mock.module('./workerAgent.js', () => ({ getCoordinatorAgents: () => agents }))
          expect(() => modeApi.matchSessionMode('coordinator')).toThrow(unavailable)
          expect(modeApi.isCoordinatorMode()).toBe(false)
        }
        mock.module('./workerAgent.js', () => ({ getCoordinatorAgents: factory }))
        expect(modeApi.matchSessionMode('coordinator')).toContain('Entered coordinator mode')
        expect(getBuiltInAgents()).toEqual([worker])
        expect(modeApi.getCoordinatorUserContext([]).workerToolsContext).toContain('Bash, Edit, Read')
        expect(modeApi.getCoordinatorSystemPrompt()).toContain('Bash, Read, and Edit')
      } finally {
        mock.module('./workerAgent.js', () => original)
      }
    })
  }
}
