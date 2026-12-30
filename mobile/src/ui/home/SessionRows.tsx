import type { ReactNode } from 'react'
import { Pressable, View } from 'react-native'
import { Text } from '../Text'
import { StatusGlyph, TextButton, useColors, type StatusKind } from '../kit'
import { relativeLabel, type DashboardRow } from '../../core/dashboard'
import { decisionAction, outcomeLine, projectOf, settledOutcome, type Outcome } from './homeModel'
import { Highlight, PlainDot, TaskRow, TimeLabel } from './parts'

const outcomeGlyph: Record<Outcome, StatusKind> = {
  done: 'done',
  review: 'done',
  failed: 'failed',
  stopped: 'stopped',
  unknown: 'idle',
}

const untitled = (row: DashboardRow) => row.session.title || '未命名任务'

/** 搜索结果：所有状态共用一行，标题和项目名里的关键词高亮；不是实时视图，所以不转圈不呼吸。 */
export function SearchRow({
  row,
  phoneProject,
  query,
  snippet,
  onPress,
  onOpenNative,
}: {
  row: DashboardRow
  phoneProject?: string
  query: string
  snippet?: string
  onPress?(): void
  onOpenNative?(): void
}) {
  const colors = useColors()
  const state = row.activity?.activityState
  const project = projectOf(row.session, phoneProject)?.name
  const projectNode = project ? <Highlight text={project} query={query} /> : null
  let glyph: ReactNode
  let subtitle: ReactNode
  let subtitleColor: string | undefined
  let description: string
  if (state === 'waiting') {
    const action = decisionAction(row.activity)
    glyph = <PlainDot />
    subtitle = (
      <>
        {projectNode}
        {projectNode ? ' · ' : ''}
        <Text style={{ color: colors.attn }}>{action}</Text>
      </>
    )
    description = action
  } else if (state === 'running') {
    const stalled = Boolean(row.activity?.stalled)
    glyph = <StatusGlyph status={stalled ? 'stalled' : 'running'} />
    subtitle = (
      <>
        {projectNode}
        {projectNode ? ' · ' : ''}
        <Text style={{ color: stalled ? colors.attn : colors.run }}>
          {stalled ? '没有进展' : '进行中'}
        </Text>
      </>
    )
    description = stalled ? '没有进展' : '进行中'
  } else {
    const outcome = settledOutcome(row.activity)
    glyph = <StatusGlyph status={outcomeGlyph[outcome]} />
    const lead = outcome === 'failed' ? '出错停下' : outcome === 'stopped' ? '你停止了' : ''
    const tail = outcomeLine(outcome, null)
    subtitle = lead ? (
      <>
        {lead}
        {projectNode ? ' · ' : ''}
        {projectNode}
      </>
    ) : (
      <>
        {projectNode}
        {projectNode && tail ? ' · ' : ''}
        {tail}
      </>
    )
    subtitleColor = outcome === 'failed' ? colors.err : undefined
    description = outcomeLine(outcome, project)
  }
  if (snippet) {
    // 副行只有一行，长摘要要让命中词出现在开头附近。
    const index = snippet.toLowerCase().indexOf(query.toLowerCase())
    let preview = snippet
    if (index > 8) {
      const context = Array.from(snippet.slice(0, index)).slice(-6).join('')
      preview = `…${context}${snippet.slice(index)}`
    }
    subtitle = (
      <>
        <Highlight text={preview} query={query} />
        {description ? ' · ' : ''}
        {subtitle}
      </>
    )
    description = [description, `正文，${snippet}`].filter(Boolean).join('，')
  }
  const task = (
    <TaskRow
      glyph={glyph}
      title={<Highlight text={untitled(row)} query={query} />}
      subtitle={subtitle}
      subtitleColor={subtitleColor}
      trailing={<TimeLabel text={relativeLabel(row.session.modifiedAt)} />}
      accessibilityLabel={`${untitled(row)}，${description}`}
      onPress={onPress}
    />
  )
  if (!onOpenNative) return task
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center' }}>
      <View style={{ flex: 1, minWidth: 0 }}>{task}</View>
      <TextButton
        title="原生打开"
        accessibilityLabel={`原生打开，${untitled(row)}`}
        onPress={onOpenNative}
        hitSlop={0}
        fontSize={14}
        style={{ paddingHorizontal: 12 }}
      />
    </View>
  )
}

/** 列表末尾的“显示更早的 N 个”。 */
export function MoreRow({ count, onPress }: { count: number; onPress(): void }) {
  const colors = useColors()
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 48,
        paddingHorizontal: 14,
        paddingLeft: 40,
        justifyContent: 'center',
        backgroundColor: pressed ? colors.fill : 'transparent',
      })}
    >
      <View>
        <Text style={{ fontSize: 15, color: colors.ink2 }}>显示更早的 {count} 个</Text>
      </View>
    </Pressable>
  )
}
