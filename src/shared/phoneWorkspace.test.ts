import { expect, test } from 'bun:test'
import {
  isPhoneSessionInvalidation, isPhoneWorkflowSave, isPhoneWorkspaceRoute, isPhoneWorkspaceSession,
  phoneMarkdownFilename, phoneProjectDirectory,
} from './phoneWorkspace'

const id = 'f13556e3-7d3c-4c34-a36b-bc8f92c32af4'
const session = '/api/sessions/' + id

test('native session invalidations carry only one transcript id and its mutation state', () => {
  const event = { type: 'sessionInvalidated', sessionId: id, state: 'pending' }
  for (const state of ['pending', 'changed', 'deleted'])
    expect(isPhoneSessionInvalidation({ ...event, state })).toBe(true)
  for (const patch of [
    { type: 'send' }, { sessionId: 'other' }, { sessionId: id + '/messages' }, { sessionId: [id] },
    { state: 'delete' }, { state: ['changed'] }, { state: null }, { host: 'other' }, { id: 1 }, { data: 'send' },
  ]) expect(isPhoneSessionInvalidation({ ...event, ...patch })).toBe(false)
  for (const value of [null, false, {}, [event], 'deleted'])
    expect(isPhoneSessionInvalidation(value)).toBe(false)
})

test('native links and file exports identify a single workspace session', () => {
  expect(isPhoneWorkspaceSession(id)).toBe(true)
  expect(isPhoneWorkspaceSession(id.toUpperCase())).toBe(true)
  for (const value of [null, [id], '', 'other', id + '/messages', id + '?host=other', ' ' + id])
    expect(isPhoneWorkspaceSession(value)).toBe(false)
})

test('Markdown export names come from one complete heading and fit the document picker', () => {
  expect(phoneMarkdownFilename('# 旅行/计划\n\n内容\n')).toBe('旅行-计划.md')
  expect(phoneMarkdownFilename('# ..\\上级%2F目录%5C文件\u202e.\n')).toBe('--上级-目录-文件-.md')
  expect(phoneMarkdownFilename('# CON.\n')).toBe('session-CON.md')
  expect(phoneMarkdownFilename('# ' + '😀'.repeat(70) + '\n')).toBe('😀'.repeat(61) + '.md')
  for (const text of ['# ', '## 二级标题\n', '#   \n', '# 标题', '# 标题\n未完成', '# a\rb\n', '# 标题\n\0\n'])
    expect(phoneMarkdownFilename(text)).toBeUndefined()
})

test('session creation recovery is an exact collection POST on local and paired workspaces', () => {
  const path = '/api/sessions/recover-create'
  for (const local of [true, false]) {
    expect(isPhoneWorkspaceRoute('POST', path, local)).toBe(true)
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
      expect(isPhoneWorkspaceRoute(method, path, local), method).toBe(false)
    for (const other of [path + '/', path + '/extra', path + '?id=1', session + '/recover-create', '/api/sessions/recover'])
      expect(isPhoneWorkspaceRoute('POST', other, local), other).toBe(false)
  }
})

test('only the phone can save a workflow receipt through the shared route', () => {
  const path = '/api/workflows/save'
  expect(isPhoneWorkspaceRoute('POST', path)).toBe(true)
  expect(isPhoneWorkspaceRoute('POST', path, false)).toBe(false)
  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) expect(isPhoneWorkspaceRoute(method, path)).toBe(false)
  for (const other of [path + '/', path + '?cwd=x', '/api/workflows/validate', '/api/workflows/runs/' + id + '/wf_12345678-abc']) {
    expect(isPhoneWorkspaceRoute('POST', other)).toBe(false)
    expect(isPhoneWorkspaceRoute('GET', other)).toBe(false)
  }
})

test('a phone workflow save names a session, run, task, destination and command only', () => {
  const input = { sessionId: id, runId: 'wf_12345678-abc', taskId: 'w12345678', scope: 'project', name: 'Audit_v2-1' }
  expect(isPhoneWorkflowSave(input)).toBe(true)
  expect(isPhoneWorkflowSave({ ...input, scope: 'user' })).toBe(true)
  for (const field of Object.keys(input)) {
    expect(isPhoneWorkflowSave({ ...input, [field]: undefined })).toBe(false)
    expect(isPhoneWorkflowSave({ ...input, [field]: 1 })).toBe(false)
  }
  for (const patch of [
    { sessionId: 'other' }, { runId: 'wf_short' }, { runId: 'wf_1234/5678' }, { taskId: '' },
    { taskId: '../foo' }, { scope: 'plugin' }, { name: ' bad' }, { name: 'one.js' }, { name: 'p:review' },
    { script: 'return 1' }, { scriptPath: '/file' }, { cwd: '/project' }, { ownerAgentId: 'worker' },
  ]) expect(isPhoneWorkflowSave({ ...input, ...patch })).toBe(false)
  for (const value of [null, [], {}, 'invalid']) expect(isPhoneWorkflowSave(value)).toBe(false)
})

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

test('team recovery requires a POST to one valid team on the phone and paired workspace routes', () => {
  const path = '/api/teams/review%20team/plan/recover'
  for (const local of [true, false]) {
    expect(isPhoneWorkspaceRoute('POST', path, local)).toBe(true)
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE'])
      expect(isPhoneWorkspaceRoute(method, path, local)).toBe(false)
    for (const invalid of [path + '/extra', path + '/', '/api/teams/..%2Fother/plan/recover',
      '/api/teams/%2e/plan/recover', '/api/teams/project/plan/recovery', '/api/teams/project/members/worker/messages'])
      expect(isPhoneWorkspaceRoute('POST', invalid, local), invalid).toBe(false)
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

test('scheduled run details handle the original 12-digit IDs and current 24-digit receipts on both devices', () => {
  for (const local of [true, false]) {
    for (const id of ['a23def456789', 'ab0123456789ab0123456789']) {
      const path = '/api/scheduled-tasks/runs/' + id
      expect(isPhoneWorkspaceRoute('GET', path, local)).toBe(true)
      expect(isPhoneWorkspaceRoute('DELETE', path, local)).toBe(false)
      expect(isPhoneWorkspaceRoute('POST', path, local)).toBe(false)
    }
    for (const wrong of ['a'.repeat(11), 'a'.repeat(13), 'a'.repeat(23), 'a'.repeat(25), 'z'.repeat(12)]) {
      expect(isPhoneWorkspaceRoute('GET', '/api/scheduled-tasks/runs/' + wrong, local)).toBe(false)
    }
  }
})

test('the phone service exposes usage reads and project memory only through its existing endpoints', () => {
  for (const path of ['/api/activity-stats', '/api/activity-stats/7d', '/api/activity-stats/30d',
    '/api/activity-stats/rolling', '/api/memory/projects', '/api/memory/files', '/api/memory/file']) {
    expect(isPhoneWorkspaceRoute('GET', path), path).toBe(true)
    expect(isPhoneWorkspaceRoute('PUT', path), path).toBe(path === '/api/memory/file')
    expect(isPhoneWorkspaceRoute('DELETE', path), path).toBe(false)
  }
  expect(isPhoneWorkspaceRoute('GET', '/api/activity-stats/other')).toBe(false)
  expect(isPhoneWorkspaceRoute('GET', '/api/memory/file/other')).toBe(false)
})

test('only the local runtime exposes installed extension details and edits individual Agent definitions', () => {
  for (const local of [true, false]) {
    for (const path of ['/api/skills', '/api/skills/detail', '/api/plugins', '/api/plugins/detail']) {
      expect(isPhoneWorkspaceRoute('GET', path, local)).toBe(local)
      for (const verb of ['POST', 'PUT', 'PATCH', 'DELETE']) expect(isPhoneWorkspaceRoute(verb, path, local)).toBe(false)
    }
    expect(isPhoneWorkspaceRoute('GET', '/api/agents', local)).toBe(true)
    expect(isPhoneWorkspaceRoute('POST', '/api/agents', local)).toBe(local)
    for (const slug of ['a', 'review_2', 'a'.repeat(64)]) {
      expect(isPhoneWorkspaceRoute('PUT', '/api/agents/' + slug, local)).toBe(local)
    }
    for (const path of ['/api/agents', '/api/agents/a/b', '/api/agents/a%2Fb', '/api/agents/a/override',
      '/api/agents/' + 'a'.repeat(65), '/api/agents/-a', '/api/agents/A', '/api/agents/a_', '/api/agents/.hidden']) {
      expect(isPhoneWorkspaceRoute('PUT', path, local)).toBe(false)
    }
    expect(isPhoneWorkspaceRoute('POST', '/api/agents/reload', local)).toBe(false)
    expect(isPhoneWorkspaceRoute('DELETE', '/api/agents/review_2', local)).toBe(false)
  }
})

test('browser streaming, replays and control stay outside the generic WebView routes', () => {
  for (const local of [true, false]) {
    for (const method of ['GET', 'POST']) {
      expect(isPhoneWorkspaceRoute(method, session + '/workspace/browser', local)).toBe(false)
    }
  }
})

test('only the local core adds the conditional placeholder route to the shared session API', () => {
  const discard = session + '/discard-placeholder'
  expect(isPhoneWorkspaceRoute('POST', discard)).toBe(true)
  expect(isPhoneWorkspaceRoute('POST', discard, false)).toBe(false)
  for (const local of [true, false]) expect(isPhoneWorkspaceRoute('POST', '/api/sessions/repository-branch', local)).toBe(false)
  for (const method of ['GET', 'PATCH', 'PUT', 'DELETE']) expect(isPhoneWorkspaceRoute(method, discard)).toBe(false)
})

test('native status, SDK, provider proxy, unrestricted filesystem and desktop operations stay outside the renderer', () => {
  for (const path of [
    '/api/status', '/sdk/' + id, '/ws/' + id, '/proxy/v1/messages', '/api/providers/settings',
    '/api/voice/catalog', '/api/voice/transcribe', '/api/voice/correct', '/api/voice/vocabulary',
    '/api/computer-use/status', '/api/computer-use/authorized-apps', '/api/computer-use/open-permission-card',
    '/api/providers/official', '/api/settings/project', '/api/remote-host', '/api/filesystem/browse',
    '/api/sessions/other/messages', '/api/sessions/live-status/messages', session + '/archive/extra',
    session + '/workspace/../file', session + '/tool-images/call/1/extra',
    session + '/workspace/raw', session + '/discard-placeholder/extra', '/api/models/catalog',
    '/api/sessions/other/discard-placeholder', session + '/review', session + '/review/diff',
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
