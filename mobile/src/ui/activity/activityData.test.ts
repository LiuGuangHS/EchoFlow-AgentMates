import { expect, test } from 'bun:test'
import { ApiClient } from '../../core/client'
import type { HistoryEntry } from '../../core/types'
import { loadTaskList, loadTeam, loadMemberHistory, taskState, teamMessageText, memberState, memberTasks, teamMembers, type TaskInfo, type TeamMember, type TeamWorkbenchSnapshot } from './activityData'
const task = (patch: Partial<TaskInfo>): TaskInfo => ({ id: '1', subject: '任务', description: '', status: 'pending', blocks: [], blockedBy: [], taskListId: 'session', ...patch })
const member = (patch: Partial<TeamMember>): TeamMember => ({ agentId: 'qa@team', name: 'qa', agentType: 'QA', status: 'running', ...patch })
const snapshot = (members: TeamMember[], incarnationId = 'first') => ({ version: '1', generatedAt: '', tasks: [], messages: [], team: { name: 'team/a', incarnationId, leadSessionId: 'session/a', createdAt: 1, members } }) as TeamWorkbenchSnapshot
const client = (reply: unknown, status = 200) => {
  const paths: string[] = []
  return { paths, api: new ApiClient({ id: 'fixture', name: '', url: 'http://127.0.0.1:3457', auth: 'lan' }, 'fixture', { fetch: async (url) => {
    paths.push(url)
    return { ok: status === 200, status, redirected: false, url, text: async () => JSON.stringify(reply) }
  } }) }
}
test('task progress differentiates blockers, completed and removed dependencies', () => {
  const a = task({}), b = task({ id: '2', blockedBy: ['1', 'deleted'] })
  expect(taskState(b, [a, b])).toBe('等待依赖')
  expect(taskState(b, [{ ...a, status: 'completed' }, b])).toBe('待开始')
  expect(taskState(b, [b])).toBe('待开始')
  expect(taskState({ ...b, status: 'in_progress' }, [a, b])).toBe('进行中')
})
test('member activity distinguishes stopped, retries and departed from task status', () => {
  expect(memberState(member({ status: 'failed', activity: 'active' }))).toBe('工作中')
  expect(memberState(member({ activity: 'stopped' }))).toBe('已停止')
  expect(memberState(member({ activity: 'idle' }))).toBe('空闲')
  expect(memberState(member({ activity: 'exited' }))).toBe('已退出')
  expect(memberTasks(member({}), [task({ owner: 'qa' }), task({ id: '2', owner: 'other' })])).toHaveLength(1)
})
test('archived roster keeps departed member but never imports another incarnation', () => {
  const frames = [snapshot([member({ agentId: 'old' })], 'old'), snapshot([member({})]), snapshot([])]
  const members = teamMembers({ sessionId: 's', teamName: 'team/a', incarnationId: 'first', source: 'archive', snapshots: frames })
  expect(members.map((m) => m.agentId)).toEqual(['qa@team'])
  expect(memberState(members[0]!)).toBe('已退出')
})
test('real API paths encode identity and distinguish absent team from failure', async () => {
  const fixture = client({ tasks: [task({})] })
  expect(await loadTaskList(fixture.api, 's/a', new AbortController().signal)).toHaveLength(1)
  expect(fixture.paths[0]).toContain('/api/tasks/lists/s%2Fa')
  expect(await loadTeam(client({}, 404).api, 's', new AbortController().signal)).toBeNull()
  await expect(loadTeam(client({ error: 'offline' }, 500).api, 's', new AbortController().signal)).rejects.toThrow()
  const transcript = client({ messages: [
    // The runtime sets the member's model with /model before its first prompt.
    { id: 'c1', type: 'user', timestamp: '', content: '<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>deepseek-flash[1m]</command-args>' },
    { id: 'c2', type: 'user', timestamp: '', content: [{ type: 'text', text: '<local-command-stdout>Set model to deepseek-flash[1m]</local-command-stdout>' }] },
    { id: 'm', type: 'assistant', timestamp: '', content: 'verified result' },
  ] })
  const history = await loadMemberHistory(transcript.api, snapshot([member({})]).team, 'qa@team', new AbortController().signal)
  expect(history.map((entry) => entry.content)).toEqual(['verified result'])
  expect(transcript.paths[0]).toContain('/api/teams/team%2Fa/members/qa%40team/transcript?')
  expect(transcript.paths[0]).toContain('incarnationId=first')
  expect(transcript.paths[0]).toContain('leadSessionId=session%2Fa')
})

test('成员记录按执行 ID 精确读取，拒绝其他执行的回执', async () => {
  const signal = new AbortController().signal
  const team = snapshot([member({})]).team
  const messages: HistoryEntry[] = [
    { id: 'reply', timestamp: '2026-12-12T09:00:00Z', type: 'assistant', content: '本次输出' },
  ]
  const execution = 'child/a+b'
  const current = client({ memberSessionId: execution, messages })
  expect(await loadMemberHistory(current.api, team, 'qa@team', signal, execution)).toEqual(messages)
  expect(current.paths).toEqual([
    'http://127.0.0.1:3457/api/teams/team%2Fa/members/qa%40team/transcript?leadSessionId=session%2Fa&incarnationId=first&memberSessionId=child%2Fa%2Bb',
  ])
  for (const memberSessionId of ['other', '', null, 1]) {
    const stale = client({ memberSessionId, messages })
    await expect(loadMemberHistory(stale.api, team, 'qa@team', signal, execution)).rejects.toMatchObject({ status: 409 })
    expect(stale.paths).toHaveLength(1)
  }
})

test('旧主机未回显执行 ID 时核对同代名单，成员已更换则丢弃输出', async () => {
  const signal = new AbortController().signal
  for (const sessionId of ['original', 'replacement', undefined]) {
    const frame = snapshot([member({ sessionId })])
    const messages: HistoryEntry[] = [
      { id: 'old-reply', timestamp: '2026-12-12T08:00:00Z', type: 'assistant', content: '旧主机输出' },
    ]
    const legacy = client({
      messages, teamName: frame.team.name, sessionId: frame.team.leadSessionId,
      incarnationId: 'first', snapshots: [frame], source: 'live',
    })
    const read = loadMemberHistory(legacy.api, frame.team, 'qa@team', signal, 'original')
    if (sessionId === 'original') expect(await read).toEqual(messages)
    else await expect(read).rejects.toMatchObject({ status: 409 })
    expect(legacy.paths).toHaveLength(2)
    expect(legacy.paths[1]).toEndWith('/api/teams/session/session%2Fa/workbench?incarnationId=first')
  }
})

test('Native Swarm 和无执行 ID 的旧成员沿用原查询，普通同前缀团队仍绑定执行', async () => {
  const signal = new AbortController().signal
  const swarm = 'native-swarm-' + 'a'.repeat(64)
  const team = snapshot([]).team
  const legacy = client({ messages: [] })
  await loadMemberHistory(legacy.api, { ...team, name: swarm }, 'worker', signal, 'unused')
  await loadMemberHistory(legacy.api, team, 'worker', signal)
  expect(legacy.paths).toHaveLength(2)
  for (const path of legacy.paths) expect(path).toEndWith('/transcript?leadSessionId=session%2Fa&incarnationId=first')
  const ordinary = client({ memberSessionId: 'child', messages: [] })
  await loadMemberHistory(ordinary.api, { ...team, name: swarm + '-qa' }, 'worker', signal, 'child')
  expect(ordinary.paths[0]).toEndWith('&memberSessionId=child')
})

test('team communications show human text instead of protocol JSON', () => {
  const message = { id: 'm', from: 'qa', to: '*', kind: 'system', timestamp: '', text: '{"type":"idle_notification"}' }
  expect(teamMessageText(message)).toBe('成员当前空闲')
  expect(teamMessageText({ ...message, text: '实际测试结果' })).toBe('实际测试结果')
  expect(teamMessageText({ ...message, summary: '完成验证' })).toBe('完成验证')
})

test('deleted team frames never show a retained member as still working', () => {
  const frame = { ...snapshot([member({ activity: 'active' })]), deletedAt: '2026-10-25T00:00:00Z' }
  const members = teamMembers({ sessionId: 's', teamName: 'team/a', incarnationId: 'first', source: 'archive', snapshots: [frame] })
  expect(memberState(members[0]!)).toBe('已退出')
})

test('工作台按主会话和团队实例读取，拒绝错发的会话、名单和同名新团队', async () => {
  const current = { sessionId: 'session/a', teamName: 'team/a', incarnationId: 'first', source: 'live' as const, snapshots: [snapshot([member({})])] }
  const read = (reply: unknown) => loadTeam(client(reply).api, 'session/a', new AbortController().signal, 'first')
  expect(await read(current)).toEqual(current)
  expect(await read({ ...current, sessionId: 'other' })).toBeNull()
  expect(await read({ ...current, snapshots: [snapshot([member({})], 'other')] })).toBeNull()
  expect(await read({ ...current, incarnationId: 'other', snapshots: [snapshot([member({})], 'other')] })).toBeNull()
})
