import { useCallback, useMemo, useState } from 'react'
import { BackHandler, Pressable, RefreshControl, ScrollView, View } from 'react-native'
import { router, useFocusEffect } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { PhoneSearchMatch } from '../../../../src/shared/phoneWorkspace'
import { Text } from '../Text'
import { brandCopy, credentialErrorText, deviceRecoveryError } from '../brandCopy'
import {
  canStartInWorkspace,
  goHome,
  hasWorkspaceTargets,
  openDeviceSettings,
  openNativeNewTask,
  openNativeSession,
  openSession,
  openWorkspaceTarget,
} from '../navigation'
import { useApp, useConnection } from '../../state/AppContext'
import { useDashboard } from '../../state/DashboardContext'
import { isH5, reconnectH5 } from '../../state/h5'
import { groupDashboard, type DashboardRow } from '../../core/dashboard'
import { Button, EmptyState, FloatingButton, Icon, InlineError, Loading, ScreenView, useColors } from '../kit'
import { Logo } from '../Logo'
import { canStartTask, hostLink, projectsOf } from './homeModel'
import {
  applyFilter,
  filterOptions,
  homeCounts,
  looseRows,
  projectGroups,
  recentRows,
  resolveFilter,
  type HomeFilter,
} from './homeList'
import { NewTask } from '../newtask/NewTask'
import { HomeSearch } from './HomeSearch'
import { ArchivedSessions } from './ArchivedSessions'
import { ComputerCard } from './ComputerCard'
import { useHostCardInfo } from './useHostCardInfo'
import { phoneId } from '../../core/localRuntime'
import { Welcome } from './Welcome'
import {
  FilterPills,
  FloatingComposer,
  MoreSessions,
  OfflineRow,
  ProjectHeader,
  ProjectSessionRow,
  RecentRow,
  SectionTitle,
} from './LightRows'
import { useBackgroundCounts } from './useBackgroundCounts'
import { useHomeGit } from './useHomeGit'
import { GitSheet } from '../chat/ChatDetails'
import { PRODUCT_NAME } from '../../config/productIdentity.generated'

const projectPage = 6
const offlineRecent = 5

export function Dashboard() {
  const colors = useColors()
  const insets = useSafeAreaInsets()
  const { ready, registry, error: storageError, addressRecovery, startPhone, phoneBusy, phoneError, phoneProject } = useApp()
  const { host, client, error: credentialError, credentialIssue } = useConnection()
  const { snapshot: latest, loading, fresh, error, failure, refresh } = useDashboard()
  const local = host?.id === phoneId
  const copy = brandCopy()
  const deviceType = local ? copy.diagnostics.phone : host && copy.diagnostics[host.auth]
  const phoneRoot = local ? phoneProject : undefined
  const snapshot = latest?.hostId === host?.id ? latest : null
  const [mode, setMode] = useState<'home' | 'search' | 'archived' | { posting: typeof host }>('home')
  const searching = mode === 'search' || mode === 'archived'
  useFocusEffect(useCallback(() => {
    if (!searching) return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      setMode(mode === 'archived' ? 'search' : 'home')
      return true
    })
    return () => subscription.remove()
  }, [mode, searching]))
  const posting = typeof mode === 'object' && mode.posting === host
  // 同一次 create 持有同一个回调。重连前的迟到回执只能结束自己的提交。
  const submission = { posting: host }
  function onPosting(active: boolean) {
    if (active) setMode(submission)
    else setMode(current => current === submission ? 'home' : current)
  }
  // 状态筛选、项目展开都只在内存里，并且跟着电脑走：换电脑后回到默认。
  const [view, setView] = useState<{
    hostId: string
    filter: HomeFilter
    expanded: Record<string, boolean>
    shown: Record<string, number>
  } | null>(null)
  const mine = view && view.hostId === host?.id ? view : null
  const expanded = useMemo(() => mine?.expanded ?? {}, [mine])
  const shown = useMemo(() => mine?.shown ?? {}, [mine])
  const link = hostLink({ host, fresh, failure, credentialError, credentialIssue })
  const recoveryError = deviceRecoveryError(storageError, phoneError)
  const cardInfo = useHostCardInfo(link === 'online' || link === 'slow' ? client : null)

  const grouped = useMemo(
    () => groupDashboard(snapshot?.sessions ?? [], snapshot?.activity ?? []),
    [snapshot]
  )
  const all = useMemo(
    () =>
      [...grouped.waiting, ...grouped.running, ...grouped.settled].sort((a, b) =>
        b.session.modifiedAt.localeCompare(a.session.modifiedAt)
      ),
    [grouped]
  )
  // 首页会补读仍有活动的归档会话，搜索和项目筛选只展示未归档会话。
  const searchRows = useMemo(() => all.filter(row => row.session.archived !== true), [all])
  const projects = useMemo(() => projectsOf(searchRows, phoneRoot), [searchRows, phoneRoot])
  const counts = useMemo(() => homeCounts(all), [all])
  const filter = resolveFilter(mine?.filter ?? 'all', counts)
  const rows = useMemo(() => applyFilter(all, filter), [all, filter])
  const recent = useMemo(() => recentRows(rows), [rows])
  const groups = useMemo(
    () => projectGroups(rows, expanded, new Set(recent), phoneRoot),
    [rows, expanded, recent, phoneRoot]
  )
  const loose = useMemo(() => looseRows(rows, new Set(recent)), [rows, recent])
  const git = useHomeGit(
    !local && link === 'online' && !searching && snapshot && snapshot.hostId === client?.host.id ? client : null,
    [...recent, ...groups.flatMap(group => group.expanded ? group.rows.slice(0, shown[group.key] ?? projectPage) : [])]
  )
  const background = useBackgroundCounts(
    grouped.running.map((row) => row.session.id),
    link === 'online' && !searching
  )
  const patch = (next: Partial<NonNullable<typeof view>>) =>
    host &&
    setView({
      hostId: host.id,
      filter,
      expanded,
      shown,
      ...next,
    })

  const open = ({ session }: DashboardRow, match?: PhoneSearchMatch) => {
    if (!host) return
    if (!match) return openSession(host.id, session.id, session.title)
    if (client?.host.id !== host.id) return
    const { id: sessionId, title } = session
    if (!openWorkspaceTarget(host.id, { type: 'session', sessionId, title, match })) {
      openNativeSession(host.id, sessionId)
    }
  }
  // dir 是新任务页已有的参数：带上就把工作目录预选为这个项目。
  const newTask = (dir?: string) => {
    if (!host) return
    if (openWorkspaceTarget(host.id, { type: 'new', ...(dir && { workDir: dir }) }, phoneRoot)) return
    openNativeNewTask(host.id, dir)
  }
  const disconnected = link === 'offline' || link === 'unauthorized'
  const canStart = canStartTask(link)
  // 工作区可能先于首份快照就绪。进入空面板时选一次，输入或等待回执期间保留原编辑器。
  const emptyPhone = !!(local && !searching && snapshot && !all.length && canStart && !phoneError)
  const inlineFirstTask = useMemo(() => emptyPhone && !canStartInWorkspace(phoneId), [emptyPhone])
  const firstTask = posting || inlineFirstTask

  if (mode === 'archived' && host)
    return (
      <ScreenView>
        <ArchivedSessions phoneProject={phoneRoot} onBack={() => setMode('search')} />
      </ScreenView>
    )

  if (mode === 'search' && host)
    return (
      <ScreenView>
        <HomeSearch
          client={disconnected ? null : client}
          rows={searchRows}
          projects={projects}
          phoneProject={phoneRoot}
          nativeHost={canStart && hasWorkspaceTargets(host.id) ? host.id : undefined}
          initialProject={null}
          onArchived={() => setMode('archived')}
          onCancel={() => setMode('home')}
          onOpen={disconnected ? undefined : open}
          onNewTask={newTask}
        />
      </ScreenView>
    )

  if (!ready && phoneBusy)
    return (
      <ScreenView>
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
          <Loading />
          <Text accessibilityLiveRegion="polite" style={{ color: colors.ink2 }}>正在启动本机…</Text>
        </View>
      </ScreenView>
    )

  // 普通版首次配对，或本机启动失败后重试、改选电脑。
  if (ready && !host)
    return (
      <ScreenView>
        <Welcome
          error={recoveryError}
          onPhone={isH5 || storageError ? undefined : startPhone}
          busy={phoneBusy}
          onDevices={registry.hosts.length ? () => router.push('/hosts') : undefined}
          onScan={() => router.push('/connect')}
          onManual={() => router.push({ pathname: '/connect', params: { mode: 'manual' } })}
        />
      </ScreenView>
    )

  const deviceCard = host ? (
    <ComputerCard
      name={local ? '本机设置' : host.name}
      recovery={local ? undefined : addressRecovery?.get(host.id)?.status}
      host={host}
      link={link}
      lastSyncedAt={snapshot?.checkedAt}
      model={cardInfo.model}
      expiresAt={cardInfo.expiresAt}
      onOpen={() => router.push({ pathname: '/computer', params: { host: host.id } })}
      onSwitch={isH5 || startPhone ? undefined : () => router.push('/hosts')}
      onReconnect={() => void refresh()}
      onRepair={() => (isH5 ? reconnectH5(host.auth === 'remote') : router.push('/connect'))}
    />
  ) : null

  return (
    <View style={{ flex: 1 }}>
      <ScreenView>
        <View
          style={{
            height: 44,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 10,
            paddingHorizontal: 16,
          }}
        >
          <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 9 }}>
            {local || !startPhone ? <Logo size={35} label="" /> : null}
            {host && startPhone ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={[deviceType !== host.name && deviceType, host.name, copy.devices].filter(Boolean).join(', ')}
                disabled={phoneBusy}
                onPress={() => router.push('/hosts')}
                style={({ pressed }) => ({
                  flexShrink: 1, minHeight: 44, flexDirection: 'row', alignItems: 'center',
                  gap: 4, opacity: pressed ? 0.6 : 1,
                })}
              >
                <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 17, fontWeight: '600', color: colors.ink }}>
                  {host.name}
                </Text>
                <Icon name="chevron-down" size={16} color={colors.ink2} />
              </Pressable>
            ) : (
              <Text
                accessibilityRole="header"
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.65}
                style={{ flexShrink: 1, fontSize: 20, lineHeight: 24, fontWeight: '700', letterSpacing: -0.2, color: colors.ink }}
              >
                {PRODUCT_NAME}
              </Text>
            )}
          </View>
          {host && startPhone && !local ? (
            <Button
              title="返回本机" variant="plain" size="sm" style={{ paddingHorizontal: 4, height: 44 }}
              busy={phoneBusy}
              onPress={async () => {
                if (await startPhone()) goHome()
              }}
            />
          ) : null}
          <FloatingButton
            hitSlop={0}
            label="搜索任务或项目"
            disabled={!host || disconnected || posting}
            onPress={() => setMode(current => current === mode && !posting ? 'search' : current)}
          >
            <Icon name="search" size={20} color={colors.ink} strokeWidth={2} />
          </FloatingButton>
          <FloatingButton hitSlop={0} label="设置" onPress={() => openDeviceSettings(host?.id)}>
            <Icon name="settings" size={21} color={colors.ink} strokeWidth={1.9} />
          </FloatingButton>
        </View>
        {firstTask ? (
          <NewTask hostId={phoneId} initialDir="" onPosting={onPosting}>
            {deviceCard}
          </NewTask>
        ) : <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            paddingHorizontal: 16,
            paddingTop: 14,
            paddingBottom: 96 + Math.max(insets.bottom, 12),
            flexGrow: 1,
          }}
          refreshControl={
            host ? (
              <RefreshControl
                refreshing={loading || cardInfo.refreshing}
                onRefresh={() => {
                  refresh()
                  cardInfo.refresh()
                  git.refresh()
                }}
                tintColor={colors.ink3}
              />
            ) : undefined
          }
        >
          {deviceCard && <View style={{ marginBottom: 14 }}>{deviceCard}</View>}
          {!ready || !host ? (
            <Loading />
          ) : (
            <>
              <InlineError
                text={recoveryError || (credentialError && credentialErrorText(credentialIssue)) ||
                  (link === 'failed' && error ? copy.diagnostics.failed : '')}
                style={{ marginBottom: 12 }}
              />
              {local && (disconnected || phoneError) ? (
                <Button title="重新连接本机" onPress={startPhone} busy={phoneBusy} />
              ) : disconnected ? (
                <>
                  {all.length ? (
                    <View style={{ opacity: 0.72 }}>
                      <SectionTitle>断开前的状态</SectionTitle>
                      {[
                        ...grouped.waiting,
                        ...grouped.running,
                        ...grouped.settled.slice(0, offlineRecent),
                      ].map((row) => (
                        <OfflineRow key={row.session.id} row={row} />
                      ))}
                    </View>
                  ) : null}
                </>
              ) : !snapshot ? (
                <Loading />
              ) : !all.length ? (
                <EmptyState
                  icon="compose"
                  title="还没有任务"
                  detail={local ? '新建任务，直接在手机上开始对话或处理文件。' : '把下一件事交给电脑，在这里看它的进展。'}
                />
              ) : (
                <>
                  {filterOptions(counts).length > 1 ? (
                    <FilterPills
                      options={filterOptions(counts)}
                      value={filter}
                      onChange={(value) => patch({ filter: value })}
                    />
                  ) : null}
                  <SectionTitle>最近</SectionTitle>
                  {recent.map((row) => (
                    <RecentRow
                      key={row.session.id}
                      row={row}
                      phoneProject={phoneRoot}
                      background={background[row.session.id]}
                      onPress={() => open(row)}
                    />
                  ))}
                  {groups.length || loose.length ? <SectionTitle bottom={4}>项目</SectionTitle> : null}
                  {groups.map((group) => {
                    const limit = shown[group.key] ?? projectPage
                    return (
                      <View key={group.key}>
                        <ProjectHeader
                          group={group}
                          onFiles={local ? () => router.push({
                            pathname: '/files',
                            params: { id: group.sessionId, host: host.id, tab: 'all' },
                          }) : undefined}
                          canStart={canStart}
                          onToggle={() =>
                            patch({ expanded: { ...expanded, [group.key]: !group.expanded } })
                          }
                          onNewTask={() => newTask(group.dir)}
                        />
                        {git.groups.get(group.key)?.map(branch => (
                          <Pressable key={branch.dir} onPress={() => git.open(branch)} accessibilityRole="button"
                            accessibilityLabel={`${group.name}，${branch.tree ? '工作树' : 'Git'}，${branch.label}，查看 Git 详情`}
                            style={({ pressed }) => ({
                              flexDirection: 'row', minHeight: 44, paddingLeft: 34, gap: 8,
                              alignItems: 'center', opacity: pressed ? 0.6 : 1,
                            })}>
                            <Icon name={branch.tree ? 'git-fork' : 'git-branch'} size={16} color={colors.ink2} />
                            <Text numberOfLines={1} style={{ flex: 1, fontSize: 13, color: colors.ink2 }}>
                              {branch.tree ? '工作树 · ' : ''}{branch.label}
                            </Text>
                          </Pressable>
                        ))}
                        {group.expanded && group.expandable ? (
                          <>
                            {group.rows.slice(0, limit).map((row) => (
                              <ProjectSessionRow
                                key={row.session.id}
                                row={row}
                                onPress={() => open(row)}
                              />
                            ))}
                            {group.rows.length > limit ? (
                              <MoreSessions
                                count={group.rows.length - limit}
                                onPress={() =>
                                  patch({ shown: { ...shown, [group.key]: limit + 20 } })
                                }
                              />
                            ) : null}
                          </>
                        ) : null}
                      </View>
                    )
                  })}
                  {loose.length ? (
                    <>
                      <SectionTitle>其他</SectionTitle>
                      {loose.map((row) => (
                        <RecentRow
                          key={row.session.id}
                          row={row}
                          background={background[row.session.id]}
                          onPress={() => open(row)}
                        />
                      ))}
                    </>
                  ) : null}
                </>
              )}
            </>
          )}
        </ScrollView>}
        {host && !firstTask ? (
          <FloatingComposer local={local} disabled={!canStart} onPress={() => newTask()} />
        ) : null}
        {git.sheet ? <GitSheet {...git.sheet} /> : null}
      </ScreenView>
    </View>
  )
}
