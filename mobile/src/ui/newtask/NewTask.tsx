import { clearParkedComposer, composerLifetime, parkedComposer, saveNewTaskDraft } from '../chat/queue'
import { ChatComposer } from '../ChatComposer'
import { RunSheet } from '../compose/RunSheet'
import { modeChange, runCapsule } from '../compose/runLogic'
import { useComputerUse } from '../../core/useComputerUse'
import { WherePage } from './WherePage'
import { serializeComposer, sessionTargets } from '../../core/composerReferences'
import { KeyboardViewport } from '../KeyboardViewport'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Platform,
  ScrollView,
  View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { router, useFocusEffect } from 'expo-router'
import { Text } from '../Text'
import { openDeviceSettings } from '../navigation'
import { type } from '../palette'
import { useApp, useConnection } from '../../state/AppContext'
import type { Drafts } from '../../state/storage'
import type { PermissionMode, RuntimeConfig } from '../../core/types'
import { FocusedRequests } from '../../core/focusedRequests'
import { ApiError, type ApiClient } from '../../core/client'
import {
  newTaskRepository,
  projectChoices,
  newTaskDraftKey,
  projectNameFromPath,
  targetSummary,
  type RecentProject,
  type RepositoryContext,
} from '../../core/newTask'
import { putPendingTask } from '../../core/pendingTask'
import { buildComposerMessage, validateMessageSize } from '../../core/chatComposer'
import {
  readDefaultModel,
  runtimeProviderIdentity,
  type ProviderList,
  runtimeSelection,
  type Model,
} from '../../core/runtimeCatalog'
import { phoneId, projectDirectory } from '../../core/localRuntime'
import { FieldRow, Footnote, Group, InlineError, SectionHeader, Separator, TextButton, goBack, useColors } from '../kit'
import { errorText } from '../theme'
import { ChoiceRow } from './ChoiceRow'
import { TargetCard } from './TargetCard'
import { recentProjectRows } from './whereModel'
import { simulatedPhoneChrome } from '../webChrome'

const repositoryUrl = (path: string) =>
  `/api/sessions/repository-context?workDir=${encodeURIComponent(path)}`

async function checkRepository(client: ApiClient, path: string, signal: AbortSignal) {
  if (!path) return null
  try {
    return await client.get<RepositoryContext>(repositoryUrl(path), { signal })
  } catch (error) {
    if (error instanceof ApiError && [404, 405].includes(error.status)) return null
    throw error
  }
}

const unconfirmed = '任务创建结果尚未确认，请先核对当前设备的最近会话。'

function phoneTarget(root: string | undefined, name: string) {
  try {
    return { workDir: root && projectDirectory(root, name), error: '' }
  } catch (error) {
    return { workDir: undefined, error: errorText(error) }
  }
}

function readTaskDraft(drafts: Drafts, hostId: string, path: string, phoneProject?: string) {
  const local = hostId === phoneId
  const key = newTaskDraftKey(hostId, path)
  const parked = parkedComposer(key)
  let project = parked?.project ?? ''
  if (local && path)
    project = phoneProject && path.startsWith(phoneProject + '/') ? path.slice(phoneProject.length + 1) : ''
  return {
    key, path, project, parked, editor: 0,
    draft: drafts.get(key) ?? '',
    references: parked?.references ?? [],
    attachments: parked?.attachments ?? [],
    team: parked?.team ?? false,
  }
}

export function NewTask({ hostId, initialDir, onPosting, children }: {
  hostId: string
  initialDir: string
  children?: React.ReactNode
  /** The empty workspace owns the header and keeps the composer mounted until the receipt arrives. */
  onPosting?(posting: boolean): void
}) {
  const { host, client, error: connectionError } = useConnection(hostId)
  const { drafts, phoneProject } = useApp()
  const local = hostId === phoneId
  const colors = useColors()
  const [draftOwner] = useState(() => composerLifetime(hostId))
  const [composer, setComposer] = useState(() => readTaskDraft(drafts, hostId, initialDir, phoneProject))
  const currentDraft = useRef(composer)
  const [repoEpoch, setRepoEpoch] = useState(0)
  const [projects, setProjects] = useState<RecentProject[]>([])
  const [profile, setProfile] = useState<'standard' | 'lean'>('standard')
  const [runtime, setRuntime] = useState<{ config: RuntimeConfig; name: string }>()
  const [worktree, setWorktree] = useState(false)
  const [repo, setRepo] = useState<RepositoryContext | null>(null)
  const [branch, setBranch] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [whereOpen, setWhereOpen] = useState(false)
  const [runOpen, setRunOpen] = useState(false)
  const computer = useComputerUse(local ? null : client)
  const [creation] = useState(() => new FocusedRequests())
  const { key: draftKey, path, project, draft: content, references, attachments, team } = composer
  const { workDir, error: projectError } = local
    ? phoneTarget(phoneProject, project)
    : { workDir: path.trim() || undefined, error: '' }
  // 本机改名时草稿跟随输入，提权确认仍须绑定到实际目录。换回原目录也是一次新选择。
  const targetKey = local ? workDir : draftKey
  const target = useMemo(() => ({ client, targetKey }), [client, targetKey])
  const [deviceMode, setDeviceMode] = useState<{ client: ApiClient; mode: PermissionMode }>()
  const [selection, setSelection] = useState<{
    base: PermissionMode
    confirmed?: { target: typeof target; mode: PermissionMode }
  }>()
  const fallback = selection?.base ?? (deviceMode?.client === client ? deviceMode.mode : 'default')
  const baseMode = profile === 'lean' && fallback === 'plan' ? 'default' : fallback
  const mode = selection?.confirmed?.target === target ? selection.confirmed.mode : baseMode
  const currentMode = useRef(mode)
  useLayoutEffect(() => { currentMode.current = mode }, [mode])
  const owner = useRef<typeof target | null>(null)
  const creating = useRef<'checking' | 'posting' | 'unknown' | undefined>(undefined)
  const submitted = useRef(false)
  const touchedPath = useRef(Boolean(initialDir || content || attachments.length || references.length || team))
  const touchedRuntime = useRef(false)
  const saveDraft = useCallback((value: typeof composer) => {
    const next = { ...value, parked: saveNewTaskDraft(value.key, value, drafts) }
    currentDraft.current = next
    setComposer(next)
  }, [drafts])
  const loadDraft = useCallback((value: string) => {
    const current = currentDraft.current
    const next = readTaskDraft(drafts, hostId, value)
    // 换稿时一并作废旧输入框的选材、还原原稿等回调。本页连续编辑复用同一输入框。
    const same = current.key === next.key && current.draft === next.draft && current.parked === next.parked
    next.editor = same ? current.editor : current.editor + 1
    touchedPath.current = true
    currentDraft.current = next
    setComposer(next)
  }, [drafts, hostId])
  const ensureCurrentDraft = useCallback(() => {
    if (draftOwner.aborted || submitted.current) return false
    const current = currentDraft.current
    if (parkedComposer(current.key) === current.parked && (drafts.get(current.key) ?? '') === current.draft) return true
    // 本机的启动目录只在首次选项目时生效，回焦时项目名随稿恢复。
    loadDraft(local ? '' : current.path)
    return false
  }, [draftOwner, drafts, loadDraft, local])
  useEffect(() => {
    // 从首页选完本机项目后，用户可能还没输入文字就先去配置模型。
    if (!local || !initialDir || !ensureCurrentDraft()) return
    const current = currentDraft.current
    if (current.project !== (current.parked?.project ?? '')) saveDraft(current)
  }, [local, initialDir, ensureCurrentDraft, saveDraft])
  const changePath = useCallback((value: string) => {
    if (draftOwner.aborted || submitted.current) return
    loadDraft(value)
    setRepo(null)
    setBranch(null)
    setWorktree(false)
  }, [draftOwner, loadDraft])
  useFocusEffect(
    useCallback(() => {
      owner.current = target
      creation.focus()
      ensureCurrentDraft()
      if (creating.current === 'unknown') setError(unconfirmed)
      creating.current = undefined
      setBusy(false)
      return () => {
        owner.current = null
        creation.blur()
        if (creating.current === 'posting' && !submitted.current) creating.current = 'unknown'
      }
    }, [creation, target, ensureCurrentDraft])
  )
  useFocusEffect(useCallback(() => {
    if (!client) return
    const controller = new AbortController()
    const signal = controller.signal
    client
      .get<{ projects: RecentProject[] }>(
        '/api/sessions/recent-projects?limit=10',
        { signal }
      )
      .then((data) => {
        if (signal.aborted) return
        setProjects(data.projects)
        if (!local && !touchedPath.current && data.projects[0])
          changePath(data.projects[0].realPath)
      })
      .catch((e) => {
        if (!signal.aborted) setError(errorText(e))
      })
    Promise.all([
      client.get<ProviderList>('/api/providers', { signal }),
      readDefaultModel(client, signal),
      client.get<{ models: Model[] }>('/api/models', { signal }),
    ])
      .then(([provider, defaults, catalog]) => {
        if (signal.aborted || touchedRuntime.current) return
        if (local && !provider.providers.some(item => item.id === provider.activeId && item.hasApiKey)) {
          setRuntime(undefined)
          return
        }
        const current = catalog.models.find(
          (value) => value.id === defaults.modelId
        ) ?? { id: defaults.modelId, name: defaults.modelId }
        setRuntime({
          config: runtimeSelection(
            runtimeProviderIdentity(provider.activeId),
            current,
            defaults.effortLevel,
            true
          ),
          name: current.name,
        })
      })
      .catch((e) => {
        if (!signal.aborted) setError(errorText(e))
      })
    client
      .get<{ mode: PermissionMode }>('/api/permissions/mode', { signal })
      .then((value) => {
        if (!signal.aborted) setDeviceMode({ client, mode: value.mode })
      })
      .catch((e) => {
        if (!signal.aborted) setError(errorText(e))
      })
    return () => controller.abort()
  }, [client, local, changePath]))
  useEffect(() => {
    if (local) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      if (path.trim() && client)
        checkRepository(client, path.trim(), controller.signal)
          .then((value) => {
            if (!controller.signal.aborted) setRepo(value ?? {
              state: 'error', currentBranch: null, branches: [], error: '电脑端暂不支持选择分支和工作树。',
            })
          })
          .catch((e) => {
            if (!controller.signal.aborted)
              setRepo({
                state: 'error',
                currentBranch: null,
                branches: [],
                error: errorText(e),
              })
          })
    }, 250)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [client, path, repoEpoch, local])
  const lean = profile === 'lean'
  const teamOn = team && !lean
  function ownsDraft() {
    return owner.current === target && currentDraft.current.key === draftKey &&
      currentDraft.current.editor === composer.editor && !draftOwner.aborted && !submitted.current
  }
  function changeDraft(changes: Partial<Omit<typeof composer, 'key' | 'path' | 'parked' | 'editor'>>) {
    if (!ownsDraft() || creating.current || !ensureCurrentDraft()) return
    touchedPath.current = true
    saveDraft({ ...currentDraft.current, ...changes })
  }
  function changeMode(value: PermissionMode) {
    if (!ownsDraft() || creating.current) return
    currentMode.current = value
    if (modeChange(value) === 'confirm') {
      const base = modeChange(baseMode) === 'confirm' ? 'default' : baseMode
      setSelection({ base, confirmed: { target, mode: value } })
    } else setSelection({ base: value })
  }
  function changeProfile(value: 'standard' | 'lean') {
    if (!ownsDraft() || creating.current) return
    setProfile(value)
    if (value !== 'lean') return
    changeDraft({ team: false })
    if (mode === 'plan') changeMode('default')
  }
  const configureModel = () => openDeviceSettings(hostId, 'providers')

  async function create() {
    if (
      !client ||
      (local && !workDir) ||
      client.host.id !== hostId ||
      !ownsDraft() ||
      currentDraft.current !== composer ||
      currentMode.current !== mode ||
      creating.current ||
      busy ||
      !ensureCurrentDraft() ||
      (!content.trim() && !attachments.length && !references.length)
    )
      return
    const request = creation.begin()
    if (!request) return
    const isCurrent = () => request.isCurrent() && ownsDraft() &&
      currentDraft.current === composer && ensureCurrentDraft()
    creating.current = 'checking'
    setBusy(true)
    onPosting?.(true)
    setError('')
    try {
      const message = buildComposerMessage(serializeComposer(content, references), attachments, teamOn, sessionTargets(references, hostId))
      validateMessageSize(message, client.host.auth)
      if (local) {
        const provider = runtime?.config.providerId
        const query = provider ? '?providerId=' + encodeURIComponent(provider) : ''
        const { hasAuth } = await client.get<{ hasAuth: boolean }>(
          '/api/providers/auth-status' + query, { signal: request.signal }
        )
        if (!isCurrent()) return
        if (!hasAuth) {
          configureModel()
          return
        }
      }
      // Refresh at submission: a checkout may have changed while this draft was open.
      const context = local ? null : await checkRepository(client, path.trim(), request.signal)
      if (!isCurrent()) return
      if (!context && (branch || worktree)) throw new Error('电脑端暂不支持选择分支和工作树，请更新电脑端。')
      const repository = newTaskRepository(context, branch, worktree)
      creating.current = 'posting'
      const result = await client.createSession({
        workDir,
        ...(lean ? { agentProfile: profile } : {}),
        permissionMode: mode,
        ...(repository ? { repository } : {}),
      })
      if (!isCurrent()) return
      if (typeof result?.sessionId !== 'string' || !result.sessionId.trim()) throw new Error(unconfirmed)
      // The team block travels inside the content; the chat page sends it unchanged.
      putPendingTask(client.host.id, result.sessionId, {
        content: message.content,
        displayText: content,
        references,
        attachments,
        runtime: runtime?.config,
      })
      submitted.current = true
      clearParkedComposer(draftKey)
      drafts.delete(draftKey)
      const chat = {
        pathname: '/chat/[id]' as const,
        params: { id: result.sessionId, host: client.host.id },
      }
      if (onPosting) router.push(chat)
      else router.replace(chat)
    } catch (e) {
      if (!request.isCurrent() || draftOwner.aborted) return
      ensureCurrentDraft()
      const unknown = creating.current === 'posting' && (!(e instanceof ApiError) || !e.status || e.status >= 500)
      setError(unknown ? unconfirmed : errorText(e))
    } finally {
      onPosting?.(false)
      if (request.isCurrent()) {
        creating.current = undefined
        setBusy(submitted.current)
      }
    }
  }
  const summary = targetSummary({ path, projects, repo, branch, worktree })
  const choices = projectChoices(projects, local ? initialDir : path)
  // Only offer directories that a phone session can reopen by name.
  const phoneRows = local && phoneProject
    ? recentProjectRows(choices, workDir ?? '').flatMap(row => {
        const name = projectNameFromPath(row.realPath)
        return phoneTarget(phoneProject, name).workDir === row.realPath ? [{ ...row, project: name }] : []
      })
    : []
  const failure =
    connectionError ||
    projectError ||
    error ||
    (repo?.state === 'missing_workdir' ? '这个目录不存在，请重新选择。' : '')
  const run = runCapsule({
    mode,
    model: runtime?.name ?? (local ? '默认' : undefined),
    effort: runtime?.config.effortLevel,
    disabled: busy || (local && (!client || !workDir)),
  })
  return (
    <SafeAreaView
      edges={onPosting ? [] : Platform.OS === 'ios' ? ['left', 'right'] : ['top', 'left', 'right']}
      style={[
        { flex: 1, backgroundColor: colors.bg },
        !onPosting && simulatedPhoneChrome && { paddingTop: 47 },
      ]}
    >
      <KeyboardViewport style={{ flex: 1 }}>
        {!onPosting && <View
          style={{
            height: 56,
            flexDirection: 'row',
            alignItems: 'center',
            paddingHorizontal: 8,
          }}
        >
          <View style={{ paddingHorizontal: 10 }}>
            <TextButton title="取消" onPress={goBack} />
          </View>
          <Text
            accessibilityRole="header"
            style={{
              flex: 1,
              textAlign: 'center',
              ...type.nav,
              color: colors.ink,
            }}
          >
            新任务
          </Text>
          <View style={{ width: 60 }} />
        </View>}
        <ScrollView
          style={{ flex: 1, minHeight: 0 }}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingHorizontal: 16, gap: 12, paddingTop: onPosting ? 14 : 0, paddingBottom: 12 }}
        >
          {children}
          {local ? (
            <>
              <Group>
                <FieldRow label="本机项目" placeholder="默认项目" value={project}
                  maxLength={64} onChangeText={project => changeDraft({ project })} editable={!busy} />
              </Group>
              <Footnote>输入名称新建或复用项目，留空使用默认项目。</Footnote>
            </>
          ) : <TargetCard
            name={summary.name}
            branch={summary.branch}
            status={summary.status}
            worktree={worktree}
            disabled={busy}
            onPress={() => setWhereOpen(true)}
          />}
          <InlineError text={failure} />
          {phoneRows.length > 0 && (
            <View>
              <SectionHeader title="最近项目" style={{ paddingTop: 0 }} />
              <Group>
                <ChoiceRow title="默认项目" selected={workDir === phoneProject} disabled={busy} onPress={() => changeDraft({ project: '' })} />
                {phoneRows.map(row => (
                  <View key={row.key}>
                    <Separator inset={14} />
                    <ChoiceRow
                      title={row.name}
                      selected={row.selected}
                      disabled={busy}
                      onPress={() => changeDraft({ project: row.project })}
                    />
                  </View>
                ))}
              </Group>
            </View>
          )}
        </ScrollView>
        <ChatComposer
          key={`${draftKey}:${composer.editor}`}
          client={client}
          workDir={workDir}
          runtime={runtime?.config}
          draft={content}
          onDraft={draft => changeDraft({ draft })}
          references={references}
          onReferences={references => changeDraft({ references })}
          attachments={attachments}
          onAttachments={attachments => changeDraft({ attachments })}
          team={teamOn}
          onTeam={team => changeDraft({ team })}
          computer={local ? { ...computer, supported: false } : computer}
          lean={lean}
          empty
          busy={busy}
          disabled={!client || busy || (local && !workDir) || repo?.state === 'missing_workdir'}
          run={run}
          onOpenRun={() => setRunOpen(true)}
          onConfigureModel={local && !runtime ? configureModel : undefined}
          onSend={() => void create()}
          onError={setError}
        />
      </KeyboardViewport>

      <RunSheet
        visible={runOpen}
        onClose={() => setRunOpen(false)}
        client={client}
        mode={mode}
        onMode={changeMode}
        runtime={runtime?.config}
        onRuntime={(value, model) => {
          touchedRuntime.current = true
          setRuntime((previous) => ({
            config: value,
            name: model?.name ?? (previous?.config.modelId === value.modelId ? previous.name : value.modelId),
          }))
        }}
        lean={lean}
        disabled={busy ? { mode: '正在创建任务。', runtime: '正在创建任务。' } : undefined}
        profile={{ value: profile, onChange: changeProfile, disabled: busy ? '正在创建任务。' : undefined }}
        workDir={workDir}
      />

      {!local && <WherePage
        visible={whereOpen}
        onClose={() => setWhereOpen(false)}
        projects={choices}
        path={path}
        onPath={value => { if (ownsDraft()) changePath(value) }}
        repo={repo}
        branch={branch}
        onBranch={setBranch}
        worktree={worktree}
        onWorktree={setWorktree}
        client={client}
        hostName={host?.name}
        busy={busy}
        onRetry={() => setRepoEpoch((value) => value + 1)}
      />}
    </SafeAreaView>
  )
}
