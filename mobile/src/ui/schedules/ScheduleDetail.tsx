import { useCallback, useMemo, useRef, useState } from 'react'
import { ScrollView, View } from 'react-native'
import { useFocusEffect } from 'expo-router'
import { useConnection } from '../../state/AppContext'
import { ApiError } from '../../core/client'
import { phoneId } from '../../core/localRuntime'
import type { scheduleUpdate } from '../../core/scheduleDraft'
import {
  legacyTaskMode,
  newestFirst,
  nextRunAt,
  reviewRangeLabel,
  taskIsActive,
  taskNextRunLabel,
  type RunSummary,
  type ScheduledTask,
} from '../../core/schedulesView'
import { useFocusedResource } from '../../core/useFocusedResource'
import { openSession } from '../navigation'
import {
  Button,
  Callout,
  Card,
  DangerRowButton,
  EmptyState,
  Footnote,
  Group,
  InlineError,
  Loading,
  NavBar,
  ScreenView,
  SectionHeader,
  Separator,
  Switch,
  TextButton,
  goBack,
  useColors,
} from '../kit'
import { radius, type } from '../palette'
import { Text } from '../Text'
import { ConfirmSheet } from '../activity/ConfirmSheet'
import { useNow } from '../activity/useNow'
import { EditTimeSheet } from './EditTimeSheet'
import { ScheduleLine, scheduleTarget } from './parts'
import { RunResultSheet } from './RunResultSheet'
import { RunRow } from './RunRow'
import { schedulePath } from './ScheduleList'
import { usePendingSwitches } from './usePendingSwitches'

const confirmCopy = {
  run: {
    title: '现在执行这个任务？',
    detail: '将在电脑上立即运行，可修改文件和执行命令。已有运行记录可从结果入口查看。',
    action: '立即运行',
  },
  delete: {
    title: '删除这个定时任务？',
    detail: '删除后不再触发后续执行。已经运行的任务与执行记录不会因此删除。',
    action: '确认删除',
  },
} as const

const actionStyle = { flex: 1, height: 48, borderRadius: radius.button, paddingHorizontal: 0 }

function runRefused(error: unknown): error is ApiError {
  if (!(error instanceof ApiError)) return false
  const { status, code } = error
  return (status === 400 && code === 'BAD_REQUEST') ||
    (status === 404 && code === 'NOT_FOUND') ||
    (status === 409 && (code === 'SCHEDULED_SESSION_BUSY' || code === 'SCHEDULED_TASK_RUNNING')) ||
    (status === 503 && (code === 'SCHEDULED_TASK_UNAVAILABLE' || code === 'MIGRATION_IN_PROGRESS'))
}

/** 定时任务详情（ScheduleDetail 稿）：执行内容、现在跑一次、改执行时间、最近运行、删除。 */
export function ScheduleDetail({ hostId, id, phoneProject }: { hostId: string; id: string; phoneProject?: string }) {
  const colors = useColors()
  const local = hostId === phoneId
  const { client, error: connectionError } = useConnection(hostId)
  const source = useMemo(() => ({ client, hostId, id }), [client, hostId, id])
  const [conflict, setConflict] = useState<typeof source | null>(null)
  const lastSubmission = useRef<{ hostId: string; id: string } | null>(null)
  const [review, setReview] = useState<typeof lastSubmission.current>(null)
  const checkedBlock = useRef<{ source: typeof source; runId: string } | null>(null)
  const resource = useFocusedResource(
    useCallback(
      async (signal: AbortSignal) => {
        const { client, id } = source
        if (!client) throw new Error(local ? '正在连接本机' : '正在连接电脑')
        // 提交前已在途的轮询即使晚到，也不能作为这次提交后的核对依据。
        const afterSubmission = lastSubmission.current
        const readTask = async () => {
          const { tasks } = await client.get<{ tasks: ScheduledTask[] }>('/api/scheduled-tasks', { signal })
          return tasks.find((item) => item.id === id) ?? null
        }
        let task = await readTask()
        if (!task) return { source, task: null, runs: [] as RunSummary[] }
        const history = await client.get<{ runs: RunSummary[] }>(
          `${schedulePath(id)}/runs?limit=20&summaryOnly=true`,
          { signal }
        )
        const runs = newestFirst(history.runs ?? [])
        const latest = runs[0]
        const outcome = latest?.review?.outcome
        // 两次读取之间可能刚暂停。每个新阻塞结果只复核一次，重置后仍以任务为准。
        if (task.review && !task.reviewState?.blocked && latest &&
            (outcome === 'uncertain' || outcome === 'diverged') &&
            (checkedBlock.current?.source !== source || checkedBlock.current.runId !== latest.id)) {
          task = await readTask()
          if (!signal.aborted) checkedBlock.current = { source, runId: latest.id }
        }
        return { source, task, runs, afterSubmission, receivedAt: Date.now() }
      },
      [source, local]
    ),
    5000
  )
  // 删除成功后返回列表；返回动画期间继续显示原内容，不闪“已不在电脑上”。
  const [leaving, setLeaving] = useState<ScheduledTask | null>(null)
  const data = resource.value?.source === source ? resource.value : null
  const task = data?.task ?? leaving
  const runs = data?.runs ?? []
  const latest = runs[0]
  const blocked = task?.reviewState?.blocked
  const pendingReview = task?.reviewState?.pending
  // 旧服务没有版本号时，轮询读到的内容变化也要撤销确认。请求只携带服务端给出的版本。
  const legacyTask = task && task.revision === undefined ? JSON.stringify(task) : undefined
  const snapshot = useMemo(() => ({
    source,
    taskId: task?.id,
    revision: task?.revision,
    cronRunsOnce: task?.cronRunsOnce,
    legacyTask,
    enabled: task?.enabled,
    scheduleState: task?.scheduleState,
    runId: latest?.id,
    status: latest?.status,
    // 审查回执会改变是否允许执行，但不一定改变任务修订号。
    outcome: latest?.review?.outcome,
    pendingRunId: pendingReview?.runId,
    blockedRunId: blocked?.runId,
    reason: blocked?.reason,
  }), [
    source, task?.id, task?.revision, task?.cronRunsOnce, legacyTask, task?.enabled, task?.scheduleState,
    latest?.id, latest?.status, latest?.review?.outcome, pendingReview?.runId, blocked?.runId, blocked?.reason,
  ])
  const focused = useRef<typeof snapshot | null>(null)
  const [pending, setPending] = useState<{
    action: 'run' | 'delete'
    snapshot: typeof snapshot
    error?: string
  } | null>(null)
  const confirm = pending?.snapshot === snapshot ? pending : null
  const activeConfirm = useRef<typeof confirm>(null)
  // 关闭动画期间文案保持不变。
  const [copy, setCopy] = useState<'run' | 'delete'>('run')
  const ask = (action: 'run' | 'delete', error?: string) => {
    if (focused.current !== snapshot) return
    const next = { action, snapshot, error }
    setConflict(null)
    activeConfirm.current = next
    setCopy(action)
    setPending(next)
  }
  const closeConfirm = useCallback((target: typeof confirm) => {
    if (!target || activeConfirm.current !== target) return
    activeConfirm.current = null
    setPending(null)
  }, [])
  const [editing, setEditing] = useState(false)
  const [editKey, setEditKey] = useState(0)
  const [result, setResult] = useState<{ source: typeof source; run: RunSummary } | null>(null)
  useFocusEffect(useCallback(() => {
    focused.current = snapshot
    return () => {
      focused.current = null
      closeConfirm(activeConfirm.current)
    }
  }, [snapshot, closeConfirm]))
  const completed = task?.scheduleState === 'completed'
  const server = useMemo(
    () => new Map<string, boolean>(task && !completed && !blocked ? [[task.id, taskIsActive(task)]] : []),
    [task, completed, blocked]
  )
  const switches = usePendingSwitches(server)
  const tick = useNow(true, latest?.status === 'running' ? 1000 : 30000)
  const now = Math.max(tick, data?.receivedAt ?? tick)
  if (resource.loading || (!data && !task && !connectionError && !resource.error))
    return (
      <ScreenView>
        <NavBar backLabel="定时任务" />
        <Loading />
      </ScreenView>
    )
  if (!task)
    return (
      <ScreenView>
        <NavBar backLabel="定时任务" />
        <InlineError text={connectionError || resource.error} style={{ marginHorizontal: 16 }} />
        {data ? (
          <EmptyState
            icon="clock"
            title={local ? '本机找不到这个定时任务' : '这个定时任务已不在电脑上'}
            detail={local ? '任务可能已被删除。' : '可能已经在电脑上删除了。'}
            action={
              <View style={{ alignItems: 'center' }}>
                <Button title="返回定时任务" variant="secondary" onPress={goBack} />
              </View>
            }
          />
        ) : null}
      </ScreenView>
    )
  const name = task.name || '未命名任务'
  const enabled = switches.value(task.id)
  const current = new Date(now)
  const next = enabled ? nextRunAt(task, current) : null
  const timing = enabled ? taskNextRunLabel(task, next, current) : ''
  const toggle = (value: boolean) => {
    if (!client || !switches.canToggle(task.id)) return
    void resource.run(async (signal) => {
      switches.set(task.id, value)
      try {
        return await client.request(schedulePath(task.id), {
          method: 'PUT',
          body: { enabled: value, ...(task.revision === undefined ? {} : { expectedRevision: task.revision }) },
          signal,
        })
      } catch (e) {
        switches.drop(task.id)
        throw e
      }
    })
  }
  const needsReview = review?.hostId === hostId && review.id === id
  const canReview = needsReview && data?.afterSubmission === review &&
    !!client && !resource.busy && !resource.error
  const runDisabled = resource.busy || !client || task.id !== id || latest?.status === 'running' ||
    needsReview || !!pendingReview || !!blocked
  const confirmAction = () => {
    if (!client || !confirm || activeConfirm.current !== confirm) return
    const running = confirm.action === 'run'
    if (running && runDisabled) return
    const { revision } = confirm.snapshot
    const body = revision === undefined ? undefined : { expectedRevision: revision }
    void resource.run(
      async (signal) => {
        try {
          if (!running) {
            await client.request(schedulePath(id), { method: 'DELETE', body, signal })
            return 'deleted'
          }
          // 失焦会中止等待，但任务可能已启动，先保留待核对状态。
          lastSubmission.current = { hostId, id }
          setReview(lastSubmission.current)
          const reply = await client.post<{ ok: boolean }>(`${schedulePath(id)}/run`, body ?? {}, { signal })
          return reply?.ok === true ? 'accepted' : 'unknown'
        } catch (error) {
          if (error instanceof ApiError && error.status === 409 && error.code === 'CONFLICT') return 'conflict'
          if (!running) throw error
          if (!runRefused(error)) return 'unknown'
          if (!signal.aborted) {
            setReview(null)
            if (activeConfirm.current === confirm) ask('run', error.message)
          }
          throw error
        }
      },
      (outcome) => {
        closeConfirm(confirm)
        if (running && outcome !== 'unknown') setReview(null)
        if (outcome === 'conflict') {
          // run 会立即刷新，成功读取前不得再用旧任务发起操作。
          setConflict(source)
          resource.setValue(null)
        } else if (outcome === 'deleted') {
          setLeaving(task)
          goBack()
        }
      }
    )
  }
  const saveSchedule = (update: NonNullable<ReturnType<typeof scheduleUpdate>>) => {
    if (!client) return
    void resource.run(
      (signal) =>
        client.request(schedulePath(task.id), { method: 'PUT', body: update, signal }),
      () => setEditing(false)
    )
  }
  const openRun = (run: Pick<RunSummary, 'id' | 'sessionId' | 'review'>) => {
    if (focused.current?.source !== source) return
    if (run.sessionId && !run.review) {
      openSession(hostId, run.sessionId)
      return
    }
    if (!client) return
    // 轮询摘要只有审查状态。点开后再取这次运行的范围和关联会话。
    void resource.run(
      async (signal) => {
        const { run: detail } = await client.get<{ run: RunSummary }>(
          `/api/scheduled-tasks/runs/${encodeURIComponent(run.id)}`,
          { signal }
        )
        if (detail?.id !== run.id || detail.taskId !== id) throw new Error('运行记录与当前任务不匹配，请刷新后重试。')
        return { ...detail, review: detail.review ?? run.review }
      },
      (run) => setResult({ source, run })
    )
  }
  // 弹层打开时错误显示在弹层里，页面不再重复。
  const sheetOpen = !!confirm || editing
  const changed = conflict === source ? '任务状态已变化，请核对最新内容后重新确认。' : ''
  const pageError = connectionError || (sheetOpen ? '' : resource.error || changed)
  const consumesSchedule = taskIsActive(task) && (
    task.schedule?.kind === 'once' || task.cronRunsOnce === true || (!local && legacyTaskMode(task) === 'once')
  )
  let runDetail: string = confirmCopy.run.detail
  if (local) {
    runDetail = consumesSchedule
      ? '将在此手机上立即运行一次，原定时间不会再次执行。'
      : '将在此手机上立即运行。可在「最近运行」中查看结果。'
  } else if (consumesSchedule) {
    runDetail += '本次启动后，无论成败，原定时间不会再次执行。'
  }
  return (
    <ScreenView>
      <NavBar backLabel="定时任务" />
      <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 32 }}>
        <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingHorizontal: 4, paddingBottom: 16 }}>
          <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
            <Text style={{ fontSize: 26, lineHeight: 32, fontWeight: '600', color: colors.ink }}>
              {name}
            </Text>
            <ScheduleLine
              task={task}
              size={14}
              extras={[
                scheduleTarget(task, phoneProject),
                completed ? (latest?.review ? '计划已结束' : '已完成') : enabled ? (next && timing ? `下次${timing}` : '') : '已暂停',
              ]}
            />
            {!next && timing && latest?.status !== 'running' ? (
              <Text style={{ ...type.meta, color: colors.ink2 }}>{timing}</Text>
            ) : null}
          </View>
          {!completed && !blocked && (
            <View style={{ marginTop: 2 }}>
              <Switch
                label="启用"
                value={enabled}
                disabled={resource.busy || !client}
                onValueChange={toggle}
              />
            </View>
          )}
        </View>
        <InlineError text={pageError} style={{ marginBottom: 12 }} />
        {blocked ? (
          <View style={{ marginBottom: 8 }}>
            <Callout>
              {blocked.reason === 'diverged'
                ? '审查基线已偏离分支的第一父链，任务已暂停。请在电脑上核对起始提交，编辑任务并重置审查进度。'
                : '审查结果未确认，任务已暂停。请先核对运行记录和关联会话，再在电脑上编辑任务，重置审查进度。'}
            </Callout>
            <TextButton
              title="核对运行记录"
              disabled={resource.busy || !client}
              onPress={() => openRun({ id: blocked.runId, review: { outcome: blocked.reason } })}
            />
          </View>
        ) : pendingReview ? (
          <Callout tone="info" style={{ marginBottom: 12 }}>
            {['正在等待审查回执', reviewRangeLabel(pendingReview.range)].filter(Boolean).join(' · ')}
          </Callout>
        ) : null}
        <Card style={{ borderRadius: 16, gap: 6 }}>
          {task.review && (
            <Text selectable style={{ ...type.meta, color: colors.ink2 }}>增量 Git 审查 · {task.review.branch}</Text>
          )}
          <Text style={{ ...type.meta, color: colors.ink3 }}>执行内容</Text>
          <Text selectable style={{ ...type.reading, color: colors.ink }}>
            {task.prompt}
          </Text>
        </Card>
        <View style={{ flexDirection: 'row', gap: 8, paddingTop: 12 }}>
          <Button
            title="现在跑一次"
            icon="play"
            iconSize={14}
            style={actionStyle}
            disabled={runDisabled}
            onPress={() => {
              if (!runDisabled) ask('run')
            }}
          />
          <Button
            title="改执行时间"
            variant="outline"
            style={actionStyle}
            disabled={resource.busy || !client}
            onPress={() => {
              setEditKey((value) => value + 1)
              setEditing(true)
            }}
          />
        </View>
        <SectionHeader
          title="最近运行"
          action={canReview
            ? { label: '我已核对', onPress: () => setReview(current => current === review ? null : current) }
            : undefined}
        />
        {needsReview && !resource.busy && (
          <Callout style={{ marginBottom: 8 }}>尚未确认任务是否启动，请先核对「最近运行」，避免重复执行。</Callout>
        )}
        <Group>
          {runs.length ? (
            runs.map((run, index) => (
              <View key={run.id}>
                {index > 0 && <Separator inset={34} />}
                <RunRow run={run} now={now} disabled={resource.busy} onPress={() => openRun(run)} />
              </View>
            ))
          ) : (
            <View style={{ height: 56, justifyContent: 'center', paddingHorizontal: 14 }}>
              <Text style={{ fontSize: 15, color: colors.ink3 }}>还没有执行记录</Text>
            </View>
          )}
        </Group>
        <DangerRowButton
          title="删除这个定时任务"
          disabled={resource.busy || !client}
          onPress={() => ask('delete')}
          style={{ marginTop: 22 }}
        />
        {!local && <Footnote>执行内容和高级配置在电脑上改。删除后不再触发，已有的运行记录会留着。</Footnote>}
      </ScrollView>
      <ConfirmSheet
        visible={!!confirm}
        title={confirmCopy[copy].title}
        subject={name}
        detail={copy === 'run' ? runDetail : confirmCopy.delete.detail}
        confirmTitle={confirmCopy[copy].action}
        destructive={copy === 'delete'}
        busy={resource.busy}
        disabled={confirm?.action === 'run' && runDisabled}
        error={confirm && !resource.busy ? confirm.error || resource.error : ''}
        onConfirm={confirmAction}
        onClose={() => closeConfirm(confirm)}
      />
      <EditTimeSheet
        key={editKey}
        visible={editing}
        task={task}
        busy={resource.busy}
        error={editing ? resource.error : ''}
        onSave={saveSchedule}
        onClose={() => setEditing(false)}
      />
      <RunResultSheet
        run={result?.source === source ? result.run : null}
        onClose={() => setResult(null)}
        onOpenSession={(sessionId) => {
          if (focused.current?.source !== source) return
          setResult(null)
          openSession(hostId, sessionId)
        }}
      />
    </ScreenView>
  )
}
