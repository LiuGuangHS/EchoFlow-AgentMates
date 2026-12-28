import { expect, test } from 'bun:test'
import { isPhoneWorkspaceRoute, phoneProjectDirectory } from './phoneWorkspace'

const id = 'f13556e3-7d3c-4c34-a36b-bc8f92c32af4'
const session = '/api/sessions/' + id

test('the renderer can edit an API provider and operate on one session', () => {
  for (const [method, paths] of Object.entries({
    GET: ['/api/settings/user', '/api/models', '/api/providers/auth-status', '/api/sessions/live-status',
      '/api/sessions/project-history', '/api/sessions/prompt-history', session,
      session + '/chat/status', session + '/workspace/stat', session + '/tool-images/call-1/0'],
    POST: ['/api/providers', '/api/providers/' + id + '/activate', '/api/sessions', '/api/sessions/prompt-history', '/api/themes/apply'],
    PUT: ['/api/settings/user', '/api/models/current', '/api/providers/reorder', '/api/providers/' + id],
    PATCH: [session, session + '/archive'],
    DELETE: [session, '/api/providers/' + id],
  })) {
    for (const path of paths) expect(isPhoneWorkspaceRoute(method, path)).toBe(true)
  }
})

test('the phone routes include current session, team and schedule operations with their exact verbs', () => {
  for (const [method, paths] of Object.entries({
    GET: [session + '/trajectory', session + '/workspace/diff', session + '/background-tasks/task-1/output',
      session + '/subagents/by-tool/call_1', session + '/subagents/by-agent/agent-1', '/api/tasks/lists/' + id,
      '/api/workflows/session-runs/' + id, '/api/teams/session/' + id + '/workbench',
      '/api/teams/project/members/reader%40project/transcript', '/api/scheduled-tasks/0123abcd/runs'],
    POST: [session + '/branch', session + '/rewind', session + '/optimize-draft', '/api/sessions/optimize-draft',
      '/api/search/sessions', '/api/teams/project/plan/pause', '/api/scheduled-tasks/0123abcd/run'],
    PATCH: ['/api/teams/project/plan'],
    PUT: ['/api/permissions/mode'],
  })) {
    for (const path of paths) {
      expect(isPhoneWorkspaceRoute(method, path), path).toBe(true)
      expect(isPhoneWorkspaceRoute('DELETE', path), path).toBe(false)
    }
  }
})

test('native status, SDK, provider proxy, unrestricted filesystem and desktop operations stay outside the renderer', () => {
  for (const path of [
    '/api/status', '/sdk/' + id, '/ws/' + id, '/proxy/v1/messages', '/api/providers/settings',
    '/api/voice/catalog', '/api/voice/transcribe', '/api/voice/correct', '/api/voice/vocabulary',
    '/api/computer-use/status', '/api/computer-use/authorized-apps', '/api/computer-use/open-permission-card',
    '/api/providers/official', '/api/settings/project', '/api/remote-host', '/api/filesystem/browse',
    '/api/sessions/other/messages', '/api/sessions/live-status/messages', session + '/archive/extra',
    session + '/workspace/../file', session + '/tool-images/call/1/extra',
    session + '/workspace/raw', session + '/discard-placeholder', '/api/models/catalog',
    '/api/teams/..%2Fother/plan', '/api/teams/project/members/%/transcript', '/api/teams/%2e/plan',
    session + '/subagents/by-agent/a%2fb', '/api/scheduled-tasks/invalid/run', '/proxy/providers/p/v1/messages',
  ]) {
    for (const method of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'])
      expect(isPhoneWorkspaceRoute(method, path)).toBe(false)
  }
  expect(isPhoneWorkspaceRoute('POST', session + '/messages')).toBe(false)
  expect(isPhoneWorkspaceRoute('PATCH', session + '/workspace/file')).toBe(false)
  expect(isPhoneWorkspaceRoute('DELETE', '/api/providers/reorder')).toBe(false)
})

test('the native and embedded project pickers agree on a single private subdirectory', () => {
  const root = '/data/app/project'
  expect(phoneProjectDirectory(root, ' ')).toBe(root)
  expect(phoneProjectDirectory(root, '  周末 计划  ')).toBe(root + '/周末 计划')
  expect(phoneProjectDirectory(root, 'x'.repeat(64))).toBe(root + '/' + 'x'.repeat(64))
  for (const name of ['..', ' .hidden', 'a/b', 'a\\b', 'nul\0', 'x'.repeat(65)])
    expect(phoneProjectDirectory(root, name)).toBeNull()
})
