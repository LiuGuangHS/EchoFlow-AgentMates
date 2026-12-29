import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as Native from 'react-native'
import { Pressable, View } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import type { ChatState } from '../../core/chat'
import {
  gitCheckRows, gitRepairText, gitStatusRows, loadChatGit, loadWorktree, sameGitHead, worktreeRows, type ChatGitStatus,
} from '../../core/chatGit'
import {
  loadWorkflowHistory, mergeWorkflowHistory, workflowMemberStatus, workflowNotifications, type ChatWorkflow,
} from '../../core/chatWorkflows'
import type { ApiClient } from '../../core/client'
import { Button, Callout, Card, Mono, Sheet, Spinner, TextButton, useColors } from '../kit'
import { type } from '../palette'
import { Text } from '../Text'

type Source = {
  client?: ApiClient | null
  sessionId: string
  syncEpoch: number
}

export function useChatGit({ client, sessionId, syncEpoch, details }: Source & { details: boolean }) {
  const [revision, refresh] = useState(0)
  // Opening and refreshing request PR data. A closed sheet keeps just the branch for the title.
  const request = useMemo(() => ({ client, sessionId, syncEpoch, details, revision }), [client, sessionId, syncEpoch, details, revision])
  const [result, setResult] = useState<{ request: typeof request; git: ChatGitStatus }>()
  const previous = result?.request
  const sameSession = previous?.sessionId === sessionId && previous.syncEpoch === syncEpoch
  const same = sameSession && previous.client === client
  const offline = !client && sameSession && details && previous.details && previous.revision === revision
  if (result && !same && !offline) setResult(undefined)
  const needed = details || !same
  useEffect(() => {
    if (!client || !sessionId || !needed || (!syncEpoch && !details)) return
    const controller = new AbortController()
    const publish = (git: ChatGitStatus) => {
      if (!controller.signal.aborted) setResult({ request, git })
    }
    void loadChatGit(client, sessionId, details, controller.signal).then(publish, () => publish({ state: 'error' }))
    return () => controller.abort()
  }, [client, sessionId, syncEpoch, details, needed, request])
  const git = same ? result?.git : undefined
  return {
    branch: git && 'branch' in git ? git.branch : null,
    git: offline || previous === request ? result?.git : undefined,
    reload(changedHead?: ChatGitStatus) {
      if (!changedHead) {
        refresh(value => value + 1)
        return
      }
      const next: ChatGitStatus = changedHead.state === 'ok' ? { ...changedHead, pr: { state: 'changed' } } : changedHead
      setResult(current => current?.request === request ? { request, git: next } : current)
    },
  }
}

type LogTarget = { label: string; url: string }
type GitAction = { kind: 'repair'; text: string } | { kind: 'open' | 'copyLink'; log: LogTarget }
type GitActionStatus = 'checking' | 'unavailable' | 'openFailed' | 'ready' | 'copying' | 'copied' | 'copyFailed'

export function GitSheet({ client, sessionId, git, reload, onClose }: {
  client?: ApiClient | null
  sessionId?: string
  git?: ChatGitStatus
  reload(changedHead?: ChatGitStatus): void
  onClose(): void
}) {
  const colors = useColors()
  const source = useMemo(() => ({ client, sessionId, git }), [client, sessionId, git])
  const [extra, setExtra] = useState<{ source: typeof source; rows: [string, string][] }>()
  const active = useRef<{
    source: typeof source
    controller: AbortController
    busy: boolean
    verified?: LogTarget
  } | undefined>(undefined)
  const [feedback, setFeedback] = useState<{ source: typeof source; status: GitActionStatus; log?: LogTarget }>()
  useLayoutEffect(() => {
    if (!client || !sessionId || git?.state !== 'ok') return
    const controller = new AbortController()
    active.current = { source, controller, busy: false }
    void loadWorktree(client, sessionId, controller.signal).then(tree => {
      if (!controller.signal.aborted) setExtra({ source, rows: worktreeRows(tree) })
    }).catch(() => {})
    return () => controller.abort()
  }, [client, sessionId, git, source])
  const sameWorktree = extra && extra.source.git === git && extra.source.sessionId === sessionId &&
    (!client || extra.source.client === client)
  const details = git?.state === 'legacy' ? worktreeRows(git.worktree) : sameWorktree ? extra.rows : []
  const canAct = !!client && !!sessionId
  const repair = canAct && git ? gitRepairText(git) : undefined
  const result = feedback?.source === source ? feedback : undefined
  const busy = result?.status === 'checking' || result?.status === 'copying'
  const repairStatus = result?.log ? undefined : result?.status

  function stop() {
    if (active.current?.source === source) active.current.controller.abort()
  }

  async function perform(request: GitAction) {
    const action = active.current
    if (!action || action.source !== source || action.busy || !client || !sessionId || git?.state !== 'ok') return
    const { signal } = action.controller
    if (signal.aborted) return
    const log = request.kind === 'repair' ? undefined : request.log
    if (request.kind === 'copyLink' && action.verified !== request.log) return
    const report = (status: GitActionStatus) => {
      if (!signal.aborted) setFeedback({ source, status, log })
    }
    action.busy = true
    try {
      if (request.kind !== 'copyLink') {
        action.verified = undefined
        report('checking')
        const head = await loadChatGit(client, sessionId, false, signal).catch(() => undefined)
        if (signal.aborted) return
        if (!head || head.state === 'error') return report('unavailable')
        if (!sameGitHead(head, git)) {
          stop()
          reload(head)
          return
        }
      }
      if (request.kind === 'open') {
        if (Native.Platform.OS === 'web') {
          action.verified = request.log
          return report('ready')
        }
        await Native.Linking.openURL(request.log.url)
        if (!signal.aborted) setFeedback(undefined)
        return
      }
      report('copying')
      const text = request.kind === 'repair' ? request.text : request.log.url
      report(await Clipboard.setStringAsync(text) ? 'copied' : 'copyFailed')
    } catch {
      report(request.kind === 'open' ? 'openFailed' : 'copyFailed')
    } finally {
      action.busy = false
    }
  }

  function logControl(label: string, name: string, url: string) {
    const log = result?.log
    const status = log?.label === label ? result?.status : undefined
    const web = Native.Platform.OS === 'web'
    if (log && (status === 'ready' || status === 'copying' || status === 'copied' || status === 'copyFailed')) {
      return (
        <>
          <Text accessibilityRole="link" accessibilityLabel={`打开日志，${label}，${name}`}
            {...{ href: log.url, hrefAttrs: { target: '_blank', rel: 'noopener noreferrer' } }}
            style={{ color: colors.run, fontSize: 15, lineHeight: 44, textDecorationLine: 'underline' }}>打开日志</Text>
          <TextButton title="复制链接" disabled={busy} onPress={() => perform({ kind: 'copyLink', log })} />
        </>
      )
    }
    const title = web ? '查看日志' : '打开日志'
    return (
      <Pressable accessibilityRole={web ? 'button' : 'link'} accessibilityLabel={`${title}，${label}，${name}`}
        accessibilityHint={url} disabled={busy} accessibilityState={{ disabled: busy }}
        onPress={() => perform({ kind: 'open', log: { label, url } })}
        style={({ pressed }) => ({ minHeight: 44, justifyContent: 'center', opacity: pressed || busy ? 0.5 : 1 })}>
        <Text style={{ color: colors.run, fontSize: 15 }}>{status === 'checking' ? '正在核对…' : title}</Text>
      </Pressable>
    )
  }

  function renderRow([label, value]: [string, string]) {
    return (
      <View key={label} style={{ minHeight: 44, gap: 4 }}>
        <Text style={{ fontSize: 13, color: colors.ink3 }}>{label}</Text>
        <Mono selectable style={{ fontSize: 14, lineHeight: 20, color: colors.ink }}>{value}</Mono>
      </View>
    )
  }

  return (
    <Sheet visible title="Git" onClose={() => { stop(); onClose() }}
      right={canAct ? <TextButton title="刷新" onPress={() => { stop(); reload() }} /> : undefined}>
      {!client ? <Callout>{git ? '等待重新连接到当前电脑，以下为上次读取的结果。' : '等待重新连接到当前电脑…'}</Callout> : null}
      {git ? (
        <Card>
          {gitStatusRows(git, false).map(renderRow)}
          {repair ? <Button title="复制修复说明" variant="secondary" disabled={busy}
            onPress={() => perform({ kind: 'repair', text: repair })} /> : null}
          {repairStatus === 'checking' ? <Callout tone="info">正在核对分支和提交…</Callout> : null}
          {repairStatus === 'unavailable' ? <Callout tone="error">暂时无法核对分支和提交，请稍后重试。</Callout> : null}
          {repairStatus === 'copied' ? <Callout tone="info">已复制修复说明。</Callout> : null}
          {repairStatus === 'copyFailed' ? (
            <>
              <Callout tone="error">复制失败，请重试或长按选取下方说明。</Callout>
              <Text selectable style={{ color: colors.ink, lineHeight: 21 }}>{repair}</Text>
            </>
          ) : null}
          {gitCheckRows(git).map(({ label, name, url }) => (
            <View key={label} style={{ minHeight: 44, gap: 4 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
                <Text style={{ flexGrow: 1, fontSize: 13, color: colors.ink3 }}>{label}</Text>
                {canAct && url ? logControl(label, name, url) : null}
              </View>
              <Mono selectable style={{ ...type.sub, color: colors.ink }}>{name}</Mono>
              {url ? <Mono selectable style={{ fontSize: 13, lineHeight: 19, color: colors.ink2 }}>{url}</Mono> : null}
              {result?.log?.label === label ? (
                <>
                  {result.status === 'unavailable' ? <Callout tone="error">暂时无法核对分支和提交，请稍后重试。</Callout> : null}
                  {result.status === 'openFailed' ? <Callout tone="error">暂时无法打开日志，请重试或长按复制链接。</Callout> : null}
                  {result.status === 'copyFailed' ? <Callout tone="error">复制失败，请长按选取上方链接。</Callout> : null}
                  {result.status === 'copied' ? <Callout tone="info">已复制日志链接。</Callout> : null}
                </>
              ) : null}
            </View>
          ))}
          {details.map(renderRow)}
        </Card>
      ) : canAct ? <Spinner /> : !sessionId && client ? <Callout>当前没有可用的会话。</Callout> : null}
    </Sheet>
  )
}

const statuses = { running: '运行中', completed: '已完成', stopped: '已停止', failed: '失败' }
const steps = {
  ...statuses, pending: '待处理', queued: '排队中', notStarted: '未启动', interrupted: '已中断',
  skipped: '已跳过', cached: '已缓存',
}
const planStates = { pending: '待处理', in_progress: '进行中', completed: '已完成' }

function WorkflowCard({ run, initial, onAgent }: { run: ChatWorkflow; initial: boolean; onAgent?(id: string): void }) {
  const [open, setOpen] = useState(initial)
  const colors = useColors()
  const phases = new Map<number, string>()
  const agents = run.progress.filter(row => row.type === 'workflow_agent')
  for (const row of run.progress) {
    if (row.type === 'workflow_phase') phases.set(row.index, row.title)
  }
  const status = statuses[run.status]
  const color = { completed: colors.ok, failed: colors.err, running: colors.run, stopped: colors.ink3 }[run.status]
  const stamp = run.startedAt && run.startedAt < 8.64e15 ? new Date(run.startedAt).toLocaleString() : undefined
  const subtitle = [stamp, run.ownerAgentId, agents.length ? agents.length + ' 个成员' : undefined].filter(Boolean).join(' · ')
  return (
    <Card>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(value => !value)}
        style={{ gap: 5, minHeight: 44, justifyContent: 'center' }}
      >
        <View style={{ flexDirection: 'row', gap: 12, alignItems: 'center' }}>
          <Text style={{ flex: 1, fontSize: 16, fontWeight: '600', color: colors.ink }}>{run.name}</Text>
          <Text style={{ fontSize: 14, color }}>{status}</Text>
        </View>
        {subtitle ? <Text style={{ fontSize: 13, color: colors.ink3 }}>{subtitle}</Text> : null}
      </Pressable>
      {open ? (
        <>
          <Mono selectable style={{ color: colors.ink3, fontSize: 12 }}>{run.runId ?? run.taskId}</Mono>
          {agents.slice().sort((a, b) => a.index - b.index).map(agent => {
            const phase = agent.phaseTitle ?? phases.get(agent.phaseIndex ?? -1)
            const outcome = workflowMemberStatus(agent, run.status)
            return (
              <View key={agent.index} style={{ gap: 3 }}>
                <Text style={{ color: colors.ink, ...type.sub }}>
                  {[phase, agent.label, steps[outcome]].filter(Boolean).join(' · ')}
                </Text>
                {outcome === 'failed' && agent.error ? <Text selectable style={{ color: colors.err }}>{agent.error}</Text> : null}
                {agent.agentId && onAgent && !agent.skipped && !agent.cached && !agent.blocked &&
                  outcome !== 'queued' && outcome !== 'notStarted'
                  ? <TextButton title="查看成员记录" onPress={() => onAgent(agent.agentId!)} /> : null}
              </View>
            )
          })}
          {!agents.length && [...phases].map(([index, title]) => (
            <Text key={index} style={{ color: colors.ink2 }}>{title}</Text>
          ))}
          {run.error ? <Callout tone={run.status === 'stopped' ? 'info' : 'error'}>{run.error}</Callout> : null}
          {run.result ? <Text selectable style={{ color: colors.ink, lineHeight: 21 }}>{run.result}</Text> : null}
        </>
      ) : null}
    </Card>
  )
}

export function WorkflowSheet({ client, sessionId, syncEpoch, backgroundKey, runs, notifications, plan, onClose, onAgent }: Source & {
  backgroundKey: string
  runs?: ChatWorkflow[]
  notifications?: unknown[]
  plan?: ChatState['runtimePlan']
  onAgent?(id: string): void
  onClose(): void
}) {
  const colors = useColors()
  const [revision, refresh] = useState(0)
  const [history, setHistory] = useState<Source & { runs?: ChatWorkflow[]; request: object }>()
  const request = useMemo(() => ({ backgroundKey, revision }), [backgroundKey, revision])
  useEffect(() => {
    if (!client) return
    const controller = new AbortController()
    const settle = (runs?: ChatWorkflow[]) => {
      if (!controller.signal.aborted) setHistory({ client, sessionId, syncEpoch, runs, request })
    }
    void loadWorkflowHistory(client, sessionId, controller.signal).then(settle, () => settle())
    return () => controller.abort()
  }, [client, sessionId, syncEpoch, request])
  const current = history?.client === client && history?.sessionId === sessionId && history.syncEpoch === syncEpoch
    ? history : undefined
  const loading = !!client && current?.request !== request
  const cached = useMemo(() => workflowNotifications(notifications), [notifications])
  const workflows = useMemo(() => mergeWorkflowHistory(runs ?? [], mergeWorkflowHistory(current?.runs ?? [], cached)),
    [runs, current?.runs, cached])
  return (
    <Sheet
      visible title={plan?.length ? '计划与工作流' : '工作流'} onClose={onClose}
      right={client ? <TextButton title="刷新" onPress={() => refresh(value => value + 1)} /> : undefined}
    >
      {plan?.length ? (
        <Card>
          <Text accessibilityRole="header" style={{ color: colors.ink, fontWeight: '600' }}>当前计划</Text>
          {plan.map((item, index) => (
            <Text key={index} style={{ color: item.status === 'in_progress' ? colors.run : colors.ink2, lineHeight: 21 }}>
              {planStates[item.status] + ' · ' + item.content}
            </Text>
          ))}
        </Card>
      ) : null}
      {!client ? <Callout>等待重新连接到当前电脑…</Callout> : loading ? <Spinner /> :
        !current?.runs ? <Callout>暂时无法读取工作流历史。</Callout> : null}
      {workflows.length === 0 && current?.runs && !loading ? (
        <Text style={{ color: colors.ink3, paddingVertical: 16 }}>这个会话还没有工作流。</Text>
      ) : null}
      {workflows.map((run, index) => (
        <WorkflowCard key={JSON.stringify([run.ownerAgentId, run.runId, run.taskId])} run={run} initial={index === 0} onAgent={onAgent} />
      ))}
    </Sheet>
  )
}
