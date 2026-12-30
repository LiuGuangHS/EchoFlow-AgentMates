import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Pressable, ScrollView, View } from 'react-native'
import type { PhoneSearchMatch } from '../../../../src/shared/phoneWorkspace'
import { Text } from '../Text'
import { type } from '../palette'
import { KeyboardViewport } from '../KeyboardViewport'
import { EmptyState, IconButton, SearchField, TextButton, useColors } from '../kit'
import {
  canOpenSessionInWorkspace,
  canStartInWorkspace,
  nativeNewTaskDraft,
  openNativeNewTask,
  openNativeSession,
} from '../navigation'
import type { ApiClient } from '../../core/client'
import type { DashboardRow } from '../../core/dashboard'
import { phoneId } from '../../core/localRuntime'
import { inProject, matchesQuery, type Project } from './homeModel'
import { RowGroup } from './parts'
import { MoreRow, SearchRow } from './SessionRows'
import { useSessionSearch } from './useSessionSearch'

const page = 30
const attachmentHint = '在工作区点「＋」可拍照、从相册选图或添加文件。'

/** 搜索态：取消 · 项目筛选 chips · “在…中找到 N 个任务”。只过滤列表，不改首页任何计数。 */
export function HomeSearch({
  client,
  rows,
  projects,
  phoneProject,
  nativeHost,
  initialProject,
  onCancel,
  onArchived,
  onOpen,
  onNewTask,
}: {
  client: ApiClient | null
  rows: DashboardRow[]
  projects: Project[]
  phoneProject?: string
  nativeHost?: string
  initialProject: string | null
  onCancel(): void
  onArchived(): void
  onOpen?(row: DashboardRow, match?: PhoneSearchMatch): void
  onNewTask(dir?: string): void
}) {
  const colors = useColors()
  const [query, setQuery] = useState('')
  const [project, setProject] = useState<string | null>(initialProject)
  const [shown, setShown] = useState(page)
  const selectProject = (key: string | null) => {
    setProject(key)
    setShown(page)
  }
  const needle = query.trim()
  const { hits, truncated, pending } = useSessionSearch(client, needle)
  const results = useMemo(
    () => rows.filter((row) =>
      inProject(row, project, phoneProject) &&
      (matchesQuery(row, needle, phoneProject) || hits?.has(row.session.id))
    ),
    [rows, project, needle, phoneProject, hits]
  )
  // A press can finish after the query, device or authorization has changed.
  const activeResults = useRef<DashboardRow[] | null>(null)
  useLayoutEffect(() => {
    activeResults.current = onOpen ? results : null
    return () => { activeResults.current = null }
  }, [results, onOpen])
  const selectedProject = projects.find((item) => item.key === project)
  const scope = selectedProject?.name
  const dir = selectedProject?.dir
  const resume = nativeHost ? nativeNewTaskDraft(nativeHost, dir, phoneProject) : undefined
  const newTaskLabel = resume ? '继续原生草稿' : '原生新任务'
  const visible = results.slice(0, shown)
  const emptyDetail = scope ? `${scope} 里没有匹配的任务，换个关键词或看看全部项目。` : '换个关键词试试。'
  let notice = ''
  if (pending) notice = '正在搜索正文…'
  else if (needle && !hits) notice = '正文搜索暂不可用，仅按标题和项目筛选。'
  else if (truncated) notice = '仅显示部分正文结果，试试更具体的关键词。'
  return (
    <KeyboardViewport style={{ flex: 1 }}>
      <View style={{ flex: 1 }}>
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 12,
            paddingHorizontal: 16,
            paddingTop: 4,
          }}
        >
          <View style={{ flex: 1 }}>
            <SearchField
              value={query}
              onChangeText={(value) => {
                setQuery(value)
                setShown(page)
              }}
              placeholder="搜索任务、项目或正文"
              autoFocus
            />
          </View>
          {nativeHost && (project === null || dir) && canStartInWorkspace(nativeHost, dir, phoneProject) ? (
            <IconButton
              icon="compose"
              label={scope ? `在 ${scope} 新任务` : '工作区新任务'}
              onPress={() => onNewTask(dir)}
            />
          ) : null}
          <TextButton title="取消" color={colors.ink} onPress={onCancel} />
        </View>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          // ScrollView 默认可收缩：下面结果很多时 Yoga 会按比例把这一行压扁，chip 被裁掉一截。
          style={{ flexGrow: 0, flexShrink: 0, marginTop: 12 }}
          contentContainerStyle={{ paddingHorizontal: 16, gap: 8 }}
        >
          <FilterChip label="全部项目" selected={project === null} onPress={() => selectProject(null)} />
          {!needle ? <FilterChip label="已归档" onPress={onArchived} /> : null}
          {projects.map((item) => (
            <FilterChip
              key={item.key}
              label={item.name}
              selected={project === item.key}
              onPress={() => selectProject(item.key)}
            />
          ))}
        </ScrollView>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 16, paddingBottom: 32 }}
        >
          {nativeHost && (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 4 }}>
              <Text style={{ ...type.meta, flex: 1, color: colors.ink2 }}>
                {nativeHost === phoneId
                  ? attachmentHint
                  : `${attachmentHint}有浏览器实况时，可从同一菜单查看。旧版审批可选「原生打开」。`}
              </Text>
              <TextButton
                title={newTaskLabel}
                accessibilityLabel={scope && (!resume || resume.dir) ? `${newTaskLabel}，${scope}` : newTaskLabel}
                disabled={project !== null && !selectedProject}
                onPress={() => {
                  // 搜索页可能一直挂在编辑器下面，返回时草稿刚刚暂存。
                  const draft = nativeNewTaskDraft(nativeHost, dir, phoneProject)
                  openNativeNewTask(nativeHost, draft ? draft.dir : dir)
                }}
              />
            </View>
          )}
          {results.length ? (
            <>
              <Text
                accessibilityLiveRegion="polite"
                style={{ paddingVertical: 8, paddingHorizontal: 4, ...type.meta, color: colors.ink3 }}
              >
                在{scope ? ` ${scope} ` : '全部项目'}中找到 {results.length} 个任务
                {notice && ` · ${notice}`}
              </Text>
              <RowGroup>
                {visible.map((row) => (
                  <SearchRow
                    key={row.session.id}
                    row={row}
                    phoneProject={phoneProject}
                    query={needle}
                    snippet={hits?.get(row.session.id)?.snippet}
                    onPress={onOpen ? () => {
                      if (activeResults.current === results) onOpen(row, hits?.get(row.session.id)?.match)
                    } : undefined}
                    onOpenNative={nativeHost && canOpenSessionInWorkspace(nativeHost, row.session.id)
                      ? () => {
                          if (activeResults.current === results) openNativeSession(nativeHost, row.session.id)
                        }
                      : undefined}
                  />
                ))}
                {results.length > visible.length ? (
                  <MoreRow
                    count={results.length - visible.length}
                    onPress={() => setShown((value) => value + page)}
                  />
                ) : null}
              </RowGroup>
            </>
          ) : (
            <EmptyState
              icon="search"
              title={pending ? notice : '没有找到任务'}
              detail={pending ? undefined : notice || emptyDetail}
            />
          )}
        </ScrollView>
      </View>
    </KeyboardViewport>
  )
}

/** 设计稿的筛选 chip：34 高、圆角 17（kit Chip 是 36 高的通用尺寸）。 */
function FilterChip({
  label,
  selected,
  onPress,
}: {
  label: string
  selected?: boolean
  onPress(): void
}) {
  const colors = useColors()
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => ({
        height: 34,
        paddingHorizontal: 14,
        borderRadius: 17,
        justifyContent: 'center',
        backgroundColor: selected ? colors.btn : colors.card,
        boxShadow: selected ? undefined : `inset 0 0 0 1px ${colors.hair}`,
        opacity: pressed ? 0.7 : 1,
      })}
    >
      <Text
        numberOfLines={1}
        style={{
          fontSize: 14,
          fontWeight: selected ? '600' : '400',
          color: selected ? colors.btnInk : colors.ink,
        }}
      >
        {label}
      </Text>
    </Pressable>
  )
}
