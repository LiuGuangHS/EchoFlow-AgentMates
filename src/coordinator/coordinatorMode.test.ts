import { expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'
import { validateUuid } from '../utils/uuid.js'

const forkPath = process.env.COORDINATOR_RESUME_TEST_PATH

if (!forkPath) {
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
  const { loadConversationForResume } = await import('../utils/conversationRecovery.js')

  test('only enabled builds match the persisted mode when processing resume', async () => {
    const { getDefaultAppState } = await import('../state/AppStateStore.js')
    const { processResumedConversation } = await import('../utils/sessionRestore.js')
    const { parseSessionIdentifier } = await import('../utils/sessionUrl.js')
    const modeApi = await import('./coordinatorMode.js')
    const initialState = getDefaultAppState()
    process.env.CLAUDE_CODE_COORDINATOR_MODE = '1'
    expect(modeApi.isCoordinatorMode()).toBe(enabled)
    const parsed = parseSessionIdentifier(forkPath)!
    const loaded = await loadConversationForResume(parsed.sessionId, parsed.jsonlFile!)
    const forkId = validateUuid(basename(forkPath, '.jsonl'))
    expect(forkId).not.toBeNull()
    expect(loaded?.sessionId).toBe(forkId)
    expect(loaded?.mode).toBe('normal')
    expect(process.env.CLAUDE_CODE_COORDINATOR_MODE).toBe('1')
    using match = spyOn(modeApi, 'matchSessionMode')
    const resumed = await processResumedConversation(loaded!, { forkSession: true }, {
      modeApi, initialState, currentCwd: process.cwd(), cliAgents: [],
      agentDefinitions: initialState.agentDefinitions, mainThreadAgentDefinition: undefined,
      hasExplicitCliEffort: false,
    })
    expect(match).toHaveBeenCalledTimes(enabled ? 1 : 0)
    expect(process.env.CLAUDE_CODE_COORDINATOR_MODE).toBe(enabled ? undefined : '1')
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
}
