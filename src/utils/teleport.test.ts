import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import axios from 'axios'
import * as analytics from '../services/analytics/index.js'
import * as claude from '../services/api/claude.js'
import * as oauth from '../services/oauth/client.js'
import * as auth from './auth.js'
import * as debug from './debug.js'
import * as repository from './detectRepository.js'
import * as git from './git.js'
import * as log from './log.js'
import { createAssistantMessage } from './messages.js'
import * as settings from './settings/settings.js'
import { teleportToRemote } from './teleport.js'
import * as environments from './teleport/environments.js'

afterEach(() => mock.restore())

const plan = {
  initialMessage: 'Refine this draft:\nprivate-draft-body',
  description: 'private-task-description',
  permissionMode: 'plan', ultraplan: true, useDefaultEnvironment: true,
  signal: new AbortController().signal, model: 'fixture-model',
} as const

function remote() {
  spyOn(auth, 'checkAndRefreshOAuthTokenIfNeeded').mockResolvedValue(false)
  spyOn(auth, 'getClaudeAIOAuthTokens').mockReturnValue({
    accessToken: 'offline', refreshToken: null, expiresAt: null,
    scopes: [], subscriptionType: null, rateLimitTier: null,
  })
  spyOn(oauth, 'getOrganizationUUID').mockResolvedValue('offline-org')
  spyOn(repository, 'detectCurrentRepositoryWithHost').mockResolvedValue(null)
  spyOn(git, 'findGitRoot').mockReturnValue(null)
  spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue({})
  spyOn(environments, 'fetchEnvironments').mockResolvedValue([{
    environment_id: 'cloud', name: 'Cloud', kind: 'anthropic_cloud', state: 'active', created_at: '',
  }])
  const generate = spyOn(claude, 'queryHaiku').mockResolvedValue(createAssistantMessage({
    content: '{"title":"private-generated-title","branch":"claude/test"}',
  }))
  const post = spyOn(axios, 'post').mockResolvedValue({ status: 201, data: { id: 'session_test' } })
  const errors = spyOn(log, 'logError').mockImplementation(() => {})
  const trace = spyOn(debug, 'logForDebugging').mockImplementation(() => {})
  const events = spyOn(analytics, 'logEvent').mockImplementation(() => {})
  function checkLogs() {
    const messages = errors.mock.calls.map(([error]) => String(error))
    expect(JSON.stringify([messages, errors.mock.calls, trace.mock.calls, events.mock.calls]))
      .not.toContain('private-')
  }
  return { post, generate, errors, checkLogs }
}

test('Ultraplan sends the full draft after the plan control event without logging the payload', async () => {
  const { post, generate, checkLogs } = remote()
  const session = await teleportToRemote(plan)
  expect(session).toEqual({ id: 'session_test', title: 'ultraplan: private-generated-title' })
  expect(generate.mock.calls[0]?.[0].userPrompt).not.toContain('private-draft-body')
  expect(post).toHaveBeenCalledTimes(1)
  expect(post.mock.calls[0]?.[1]).toEqual({
    title: session?.title, environment_id: 'cloud',
    session_context: { model: plan.model, sources: [], outcomes: [] },
    events: [
      { type: 'event', data: {
        type: 'control_request', request_id: expect.stringMatching(/^set-mode-/),
        request: { subtype: 'set_permission_mode', mode: 'plan', ultraplan: true },
      } },
      { type: 'event', data: {
        type: 'user', uuid: expect.any(String), session_id: '', parent_tool_use_id: null,
        message: { role: 'user', content: plan.initialMessage },
      } },
    ],
  })
  expect(post.mock.calls[0]?.[2]?.signal).toBe(plan.signal)
  checkLogs()
})

test('Ultraplan creation errors omit echoed requests, response bodies and title prompts', async () => {
  const { post, generate, errors, checkLogs } = remote()
  const echo = { data: plan.initialMessage }
  generate.mockRejectedValueOnce(new Error(plan.description))
  post.mockRejectedValueOnce(Object.assign(new Error(plan.initialMessage), { config: echo }))
  expect(await teleportToRemote(plan)).toBeNull()
  for (const environmentId of [undefined, 'explicit']) {
    post.mockResolvedValueOnce({ status: 400, statusText: plan.description, data: echo })
      .mockResolvedValueOnce({ status: 200, data: echo })
    expect(await teleportToRemote({ ...plan, environmentId })).toBeNull()
    expect(await teleportToRemote({ ...plan, environmentId })).toBeNull()
  }
  expect(post).toHaveBeenCalledTimes(5)
  expect(errors.mock.calls.length).toBeGreaterThanOrEqual(5)
  checkLogs()
})

test('ordinary remote sessions still send the user event without a plan control event', async () => {
  const { post } = remote()
  const result = await teleportToRemote({ initialMessage: 'Review', model: plan.model, signal: plan.signal })
  expect(result?.title).toBe('private-generated-title')
  expect(post.mock.calls[0]?.[1]).toMatchObject({
    events: [{ type: 'event', data: { type: 'user', message: { role: 'user', content: 'Review' } } }],
  })
})
