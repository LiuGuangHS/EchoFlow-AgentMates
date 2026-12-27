import { clearParkedComposer, composerLifetime, parkComposer, parkedComposer } from '../chat/queue'
import { ChatComposer } from '../ChatComposer'
import { RunSheet } from '../compose/RunSheet'
import { runCapsule } from '../compose/runLogic'
import { useComputerUse } from '../../core/useComputerUse'
import { WherePage } from './WherePage'
import { serializeComposer, sessionTargets, type ComposerReference } from '../../core/composerReferences'
import { KeyboardViewport } from '../KeyboardViewport'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Platform,
  ScrollView,
  View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { router, useFocusEffect } from 'expo-router'
import { Text } from '../Text'
import { useApp, useConnection } from '../../state/AppContext'
import type { PermissionMode, RuntimeConfig } from '../../core/types'
import { FocusedRequests } from '../../core/focusedRequests'
import { ApiError, type ApiClient } from '../../core/client'
import {
  newTaskRepository,
  projectChoices,
  projectNameFromPath,
  targetSummary,
  type RecentProject,
  type RepositoryContext,
} from '../../core/newTask'
import { putPendingTask } from '../../core/pendingTask'
import {
  buildComposerMessage,
  validateMessageSize,
  type ComposerAttachment,
} from '../../core/chatComposer'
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
  const draftKey = `${hostId}:new`
  const [draftOwner] = useState(() => composerLifetime(hostId))
  const [content, setContent] = useState(drafts.get(draftKey) ?? '')
  const [parked] = useState(() => parkedComposer(draftKey))
  const [project, setProject] = useState(() => {
    if (!local) return ''
    if (!initialDir) return parked?.project ?? ''
    // A project selected from the home list takes precedence over the saved draft.
    return phoneProject && initialDir.startsWith(phoneProject + '/') ? initialDir.slice(phoneProject.length + 1) : ''
  })
  const [references, setReferences] = useState<ComposerReference[]>(parked?.references ?? [])
  const [repoEpoch, setRepoEpoch] = useState(0)
  const [attachments, setAttachments] = useState<ComposerAttachment[]>(parked?.attachments ?? [])
  const [path, setPath] = useState(initialDir)
  const [projects, setProjects] = useState<RecentProject[]>([])
  const [profile, setProfile] = useState<'standard' | 'lean'>('standard')
  const [mode, setMode] = useState<PermissionMode>('default')
  const [runtime, setRuntime] = useState<{ config: RuntimeConfig; name: string }>()
  const [team, setTeam] = useState(parked?.team ?? false)
  const [worktree, setWorktree] = useState(false)
  const [repo, setRepo] = useState<RepositoryContext | null>(null)
  const [branch, setBranch] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [whereOpen, setWhereOpen] = useState(false)
  const [runOpen, setRunOpen] = useState(false)
  const computer = useComputerUse(local ? null : client)
  const [creation] = useState(() => new FocusedRequests())
  const owner = useRef(client)
  const creating = useRef<'checking' | 'posting' | 'unknown' | undefined>(undefined)
  // A directory passed from the home filter is an explicit choice, like picking one here.
  const submitted = useRef(false)
  const leaving = useRef({ attachments, references, team, project })
  useEffect(() => {
    leaving.current = { attachments, references, team, project }
  }, [attachments, references, team, project])
  useEffect(() => {
    clearParkedComposer(draftKey)
    return () => { if (!submitted.current && !draftOwner.aborted) parkComposer(draftKey, leaving.current) }
  }, [draftKey, draftOwner])
  const touchedPath = useRef(Boolean(initialDir))
  const touchedRuntime = useRef(false)
  const touchedMode = useRef(false)
  useFocusEffect(
    useCallback(() => {
      owner.current = client
      creation.focus()
      if (creating.current === 'unknown') setError(unconfirmed)
      creating.current = undefined
      setBusy(false)
      return () => {
        creation.blur()
        if (creating.current === 'posting' && !submitted.current) creating.current = 'unknown'
      }
    }, [creation, client])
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
          setPath(data.projects[0].realPath)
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
        if (!signal.aborted && !touchedMode.current) setMode(value.mode)
      })
      .catch((e) => {
        if (!signal.aborted) setError(errorText(e))
      })
    return () => controller.abort()
  }, [client, local]))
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
  const { workDir, error: projectError } = local
    ? phoneTarget(phoneProject, project)
    : { workDir: path || undefined, error: '' }
  function changePath(value: string) {
    touchedPath.current = true
    setPath(value)
    setRepo(null)
    setBranch(null)
    setWorktree(false)
  }
  function changeMode(value: PermissionMode) {
    touchedMode.current = true
    setMode(value)
  }
  function changeProfile(value: 'standard' | 'lean') {
    setProfile(value)
    if (value !== 'lean') return
    setTeam(false)
    if (mode === 'plan') changeMode('default')
  }
  function changeContent(value: string) {
    if (draftOwner.aborted) return
    setContent(value)
    drafts.set(draftKey, value)
  }
  const configureModel = () => router.push({ pathname: '/models', params: { host: hostId } })

  async function create() {
    if (
      !client ||
      (local && !workDir) ||
      client !== owner.current ||
      client.host.id !== hostId ||
      draftOwner.aborted ||
      creating.current ||
      submitted.current ||
      busy ||
      (!content.trim() && !attachments.length && !references.length)
    )
      return
    const request = creation.begin()
    if (!request) return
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
        if (!request.isCurrent() || draftOwner.aborted) return
        if (!hasAuth) {
          configureModel()
          return
        }
      }
      // Refresh at submission: a checkout may have changed while this draft was open.
      const context = local ? null : await checkRepository(client, path.trim(), request.signal)
      if (!request.isCurrent() || draftOwner.aborted) return
      if (!context && (branch || worktree)) throw new Error('电脑端暂不支持选择分支和工作树，请更新电脑端。')
      const repository = newTaskRepository(context, branch, worktree)
      creating.current = 'posting'
      const result = await client.createSession({
        workDir: local ? workDir : path.trim() || undefined,
        ...(lean ? { agentProfile: profile } : {}),
        permissionMode: mode,
        ...(repository ? { repository } : {}),
      })
      if (!request.isCurrent() || draftOwner.aborted) return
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
      if (!request.isCurrent()) return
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
  const target = targetSummary({ path, projects, repo, branch, worktree })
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
              fontSize: 17,
              lineHeight: 22,
              fontWeight: '600',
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
                  maxLength={64} onChangeText={setProject} editable={!busy} />
              </Group>
              <Footnote>输入名称新建或复用项目，留空使用默认项目。</Footnote>
            </>
          ) : <TargetCard
            name={target.name}
            branch={target.branch}
            status={target.status}
            worktree={worktree}
            disabled={busy}
            onPress={() => setWhereOpen(true)}
          />}
          <InlineError text={failure} />
          {phoneRows.length > 0 && (
            <View>
              <SectionHeader title="最近项目" style={{ paddingTop: 0 }} />
              <Group>
                <ChoiceRow title="默认项目" selected={workDir === phoneProject} disabled={busy} onPress={() => setProject('')} />
                {phoneRows.map(row => (
                  <View key={row.key}>
                    <Separator inset={14} />
                    <ChoiceRow
                      title={row.name}
                      selected={row.selected}
                      disabled={busy}
                      onPress={() => setProject(row.project)}
                    />
                  </View>
                ))}
              </Group>
            </View>
          )}
        </ScrollView>
        <ChatComposer
          client={client}
          workDir={workDir}
          runtime={runtime?.config}
          draft={content}
          onDraft={changeContent}
          references={references}
          onReferences={setReferences}
          attachments={attachments}
          onAttachments={setAttachments}
          team={teamOn}
          onTeam={setTeam}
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
        onPath={changePath}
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
