import { taskDraftStore } from './taskDraft'
import { ChatComposer } from '../ChatComposer'
import { RunSheet } from '../compose/RunSheet'
import { modeChange, runCapsule } from '../compose/runLogic'
import { useComputerUse } from '../../core/useComputerUse'
import { WherePage } from './WherePage'
import { serializeComposer, sessionTargets, validSessionTarget } from '../../core/composerReferences'
import { KeyboardViewport } from '../KeyboardViewport'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Platform,
  ScrollView,
  View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { router, useFocusEffect } from 'expo-router'
import { getRandomValues, randomUUID } from 'expo-crypto'
import { canUsePairedModel, hasPhoneProviderKey, isProtectedProvider } from '../../../../src/shared/pairedProviderCatalog'
import { resolveProviderSlotModelId } from '../../../../src/shared/providerModelSlots'
import { ConfirmSheet } from '../activity/ConfirmSheet'
import { Text } from '../Text'
import { openDeviceSettings, openNativeSession } from '../navigation'
import { type } from '../palette'
import { useApp, useConnection } from '../../state/AppContext'
import type { PermissionMode, RuntimeConfig } from '../../core/types'
import { FocusedRequests, type FocusedRequest } from '../../core/focusedRequests'
import { randomRequestId } from '../../core/requestId'
import { ApiError, type ApiClient } from '../../core/client'
import {
  newTaskRepository,
  projectChoices,
  projectNameFromPath,
  targetSummary,
  type RecentProject,
  type RepositoryContext,
} from '../../core/newTask'
import { putPendingTask, takePendingTask } from '../../core/pendingTask'
import { saveComposerDraft } from '../chat/queue'
import { buildComposerMessage, editComposerCommand, matchesCommandTarget } from '../../core/chatComposer'
import { validateCliInputSize } from '../../core/chat'
import {
  ambiguousPairedSource,
  checkRuntimeProvider,
  isOrdinaryRuntimeProvider,
  legacySourceNotice,
  loadRuntimeDirectory,
  loadRuntimeModels,
  preserveRuntimeProvider,
  readDefaultModel,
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
const reselectModel = '服务商或模型已变更，请重新选择模型。'

type TaskRuntime = {
  config: RuntimeConfig
  name: string
  ordinaryProvider?: boolean
  editRevision?: string
}

type TaskModel = {
  client: ApiClient
  signal: AbortSignal
  source: 'loading' | 'default' | 'selected' | 'failed' | 'invalid'
  runtime?: TaskRuntime
  error?: string
}

function taskProvider(client: ApiClient, list: ProviderList, id: string | null) {
  const row = list.providers?.find(item => item.id === id)
  if (ambiguousPairedSource(client, row)) throw new ApiError(legacySourceNotice, 409, 'PROVIDER_UNAVAILABLE')
  return row
}

async function defaultTaskRuntime(client: ApiClient, signal: AbortSignal) {
  const [provider, defaults, catalog] = await Promise.all([
    client.get<ProviderList>('/api/providers', { signal }),
    readDefaultModel(client, signal),
    client.get<{ models: Model[]; provider?: { id: string } | null; hasAuth?: boolean }>('/api/models', { signal }),
  ])
  if (client.host.id === phoneId &&
      !provider.providers.some(item => item.id === provider.activeId && hasPhoneProviderKey(item)))
    return
  const catalogOwner = catalog.provider === null ? null : catalog.provider?.id
  const providerId = checkRuntimeProvider(provider.activeId, defaults.providerId, catalogOwner)
  const row = taskProvider(client, provider, providerId)
  const protectedProvider = !!row && isProtectedProvider(row)
  const modelId = defaults.modelId?.trim() ? defaults.modelId
    : protectedProvider && row.models?.main ? resolveProviderSlotModelId(row, 'main') : ''
  const listed = catalog.models.find(value => value.id === modelId)
  if (protectedProvider && (!listed || !canUsePairedModel(row, {
    auth: catalog.hasAuth === false ? 'missing' : 'ready',
    models: catalog.models,
  }, modelId)))
    throw new ApiError(reselectModel, 409, 'RUNTIME_CONFIG_INVALID')
  if (!modelId) throw new Error('请重新读取或选择模型。')
  const current = listed ?? { id: modelId, name: modelId }
  return {
    config: runtimeSelection(providerId, current, defaults.effortLevel, true),
    ordinaryProvider: !protectedProvider && isOrdinaryRuntimeProvider(row),
    editRevision: row?.editRevision,
    name: current.name,
  }
}

async function recheckTaskRuntime(client: ApiClient, signal: AbortSignal, selected: TaskRuntime) {
  const { providerId, modelId } = selected.config
  const directory = await loadRuntimeDirectory(client, signal)
  const row = taskProvider(client, directory, providerId)
  if (!row || row.editRevision !== selected.editRevision ||
      isProtectedProvider(row) !== preserveRuntimeProvider(providerId, selected.ordinaryProvider))
    throw new ApiError(reselectModel, 409, 'RUNTIME_CONFIG_INVALID')
  if (selected.ordinaryProvider) return selected
  const models = await loadRuntimeModels(client, directory, providerId, signal)
  if (!models.some(model => model.id === modelId)) throw new ApiError(reselectModel, 409, 'RUNTIME_CONFIG_INVALID')
  return selected
}

// 重选已有引用时，输入框会返回包含相同条目的新数组。
function sameItems(previous: readonly unknown[], next: readonly unknown[]) {
  return previous === next || (previous.length === next.length && previous.every((item, i) => item === next[i]))
}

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
  const { drafts, phoneProject, phoneInstance } = useApp()
  const local = hostId === phoneId
  const colors = useColors()
  const [store] = useState(() => taskDraftStore(drafts, hostId))
  const [composer, setComposer] = useState(() => ({
    ...store.load(initialDir, phoneProject, true), editor: 0,
  }))
  const restoring = useRef(!!store.native && !store.native.ready)
  const saved = store.native?.get(composer.key)
  const restored = store.native?.needsReview(saved) ? saved?.creation : undefined
  const created = store.native?.created(composer.key)
  const currentDraft = useRef(composer)
  const { path, project, draft: content, references, attachments, team } = composer
  const { workDir, error: projectError } = local
    ? phoneTarget(phoneProject, project)
    : { workDir: path.trim() || undefined, error: '' }
  const directory = local ? workDir : composer.key
  const destination = useMemo(() => ({ client, directory }), [client, directory])
  const [repoEpoch, setRepoEpoch] = useState(0)
  const [projects, setProjects] = useState<RecentProject[]>([])
  const [profile, setProfile] = useState<'standard' | 'lean'>('standard')
  const [deviceMode, setDeviceMode] = useState<{ client: ApiClient; mode: PermissionMode }>()
  const [selection, setSelection] = useState<{
    base: PermissionMode
    confirmed?: { destination: typeof destination; mode: PermissionMode }
  }>()
  const fallback = selection?.base ?? (deviceMode?.client === client ? deviceMode.mode : 'default')
  const baseMode = profile === 'lean' && fallback === 'plan' ? 'default' : fallback
  const mode = selection?.confirmed?.destination === destination ? selection.confirmed.mode : baseMode
  const currentMode = useRef(mode)
  useLayoutEffect(() => { currentMode.current = mode }, [mode])
  const [model, setModel] = useState<TaskModel>()
  const currentModel = useRef<TaskModel | undefined>(undefined)
  const publishModel = useCallback((next: TaskModel) => {
    currentModel.current = next
    setModel(next)
  }, [])
  const readModel = useCallback((client: ApiClient, signal: AbortSignal, selected?: TaskRuntime) => {
    const read: TaskModel = { client, signal, source: 'loading', runtime: selected }
    publishModel(read)
    const result = selected ? recheckTaskRuntime(client, signal, selected) : defaultTaskRuntime(client, signal)
    result.then(runtime => {
      if (!signal.aborted && currentModel.current === read)
        publishModel({ client, signal, source: selected ? 'selected' : 'default', runtime })
    }).catch(e => {
      if (signal.aborted || currentModel.current !== read) return
      const code = e instanceof ApiError ? e.code : undefined
      const invalid = code === 'RUNTIME_CONFIG_INVALID' || code === 'PROVIDER_UNAVAILABLE'
      const error = code === 'RUNTIME_CONFIG_INVALID' ? reselectModel : errorText(e)
      publishModel({ ...read, source: invalid ? 'invalid' : 'failed', error })
    })
  }, [publishModel])
  const binding = model?.client === client ? model : undefined
  const runtime = binding?.runtime
  const [worktree, setWorktree] = useState(false)
  const [repo, setRepo] = useState<RepositoryContext | null>(null)
  const [branch, setBranch] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [unopened, setUnopened] = useState<{ id: string; client: ApiClient }>()
  const [whereOpen, setWhereOpen] = useState(false)
  const [runOpen, setRunOpen] = useState(false)
  const computer = useComputerUse(local ? null : client)
  const [creation] = useState(() => new FocusedRequests())
  const [review, setReview] = useState<{ request: FocusedRequest; requestId: string }>()
  const owner = useRef<typeof destination | null>(null)
  const creating = useRef<'checking' | 'posting' | 'unknown' | undefined>(undefined)
  const submitted = useRef<false | 'created' | 'opened'>(false)
  const touchedPath = useRef(Boolean(path || content || composer.parked || saved || created))
  const openingPhoneProject = useRef(local && !!initialDir)
  const replaceDraft = useCallback((next: typeof composer) => {
    currentDraft.current = next
    touchedPath.current = true
    setComposer(next)
  }, [])
  const draftReady = !store.native || store.native.ready
  useFocusEffect(useCallback(() => {
    if (store.owner.aborted || !draftReady) return
    // 冷启动可能晚于路由恢复。启动目录只应用一次，重连时保留用户已经改过的项目名。
    if (openingPhoneProject.current && phoneProject) {
      openingPhoneProject.current = false
      restoring.current = false
      const value = store.openPhone(initialDir, phoneProject)
      replaceDraft({ ...value, path: initialDir, editor: 0 })
    } else if (restoring.current) {
      restoring.current = false
      const value = store.load(initialDir, phoneProject, true)
      if (value.draft || value.parked || store.native?.get(value.key) || store.native?.created(value.key)) {
        replaceDraft({ ...value, editor: 1 })
      }
    }
  }, [draftReady, phoneProject, initialDir, replaceDraft, store]))
  const ensureCurrent = useCallback(() => {
    if (store.owner.aborted || submitted.current) return false
    const value = currentDraft.current
    if (store.current(value)) return true
    // 另一页已经编辑或清空同一稿。先恢复完整快照，旧回调不得再写回。
    replaceDraft({ ...store.read(value.key), path: value.path, editor: value.editor + 1 })
    return false
  }, [store, replaceDraft])
  const changePath = useCallback((path: string) => {
    if (store.owner.aborted || submitted.current) return
    const previous = currentDraft.current
    const next = store.load(path)
    const same = previous.key === next.key && store.current(previous)
    replaceDraft({ ...next, path, editor: same ? previous.editor : previous.editor + 1 })
    setRepo(null)
    setBranch(null)
    setWorktree(false)
  }, [store, replaceDraft])
  useFocusEffect(
    useCallback(() => {
      owner.current = destination
      creation.focus()
      setReview(undefined)
      ensureCurrent()
      if (creating.current === 'unknown') setError(unconfirmed)
      creating.current = undefined
      setBusy(false)
      return () => {
        owner.current = null
        creation.blur()
        if (creating.current === 'posting' && !submitted.current) creating.current = 'unknown'
      }
    }, [creation, destination, ensureCurrent])
  )
  useFocusEffect(useCallback(() => {
    if (!client) return
    const controller = new AbortController()
    const signal = controller.signal
    const previous = currentModel.current
    const draft = currentDraft.current
    const selected = previous?.runtime
    const hasDraft = !!(draft.draft || draft.attachments.length || draft.references.length)
    const keepSelection = selected && (previous.source !== 'default' || hasDraft) &&
      ((!local && selected.editRevision !== undefined) || preserveRuntimeProvider(selected.config.providerId, selected.ordinaryProvider))
    if (previous?.source === 'invalid') {
      publishModel({ ...previous, client, signal })
    } else if (!local && keepSelection && (selected.editRevision !== undefined || selected.ordinaryProvider === false)) {
      if (previous.client === client || previous.client.sameConnection(client)) readModel(client, signal, selected)
      else publishModel({ client, signal, runtime: selected, source: 'invalid', error: reselectModel })
    } else if (previous?.client === client && (previous.source === 'selected' || keepSelection)) {
      publishModel({ ...previous, signal })
    } else readModel(client, signal)
    client
      .get<{ projects: RecentProject[] }>(
        '/api/sessions/recent-projects?limit=10',
        { signal }
      )
      .then((data) => {
        if (signal.aborted) return
        setProjects(data.projects)
        if (!local && !touchedPath.current && data.projects[0] && ensureCurrent())
          changePath(data.projects[0].realPath)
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
  }, [client, local, changePath, ensureCurrent, publishModel, readModel]))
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
  function ownsEditor() {
    return !restoring.current && owner.current === destination && currentDraft.current.key === composer.key &&
      currentDraft.current.editor === composer.editor && !store.owner.aborted && !submitted.current
  }
  function changeDraft(changes: Partial<Pick<typeof composer,
    'draft' | 'project' | 'attachments' | 'references' | 'team' | 'selectedCommand' | 'commandTarget'>>) {
    if (!ownsEditor() || !ensureCurrent()) return
    // The remove actions on chips stay available while the editor is locked.
    if (creating.current && !(currentDraft.current === composer && (
      (changes.attachments && changes.attachments.length < attachments.length) ||
      (changes.references && changes.references.length < references.length) || changes.team === false
    ))) return
    if (changes.project !== undefined) openingPhoneProject.current = false
    const previous = currentDraft.current
    const next = { ...previous, ...changes }
    if (next.project.trim() !== previous.project.trim()) {
      next.selectedCommand = undefined
      next.commandTarget = undefined
    }
    // 持久化的创建回执仍需对账，撤掉材料也不能释放在途请求号。
    if (!store.native?.get(previous.key)?.creation &&
        (next.draft !== previous.draft || next.team !== previous.team ||
        !sameItems(previous.attachments, next.attachments) || !sameItems(previous.references, next.references)))
      store.setRequestId(previous.key)
    replaceDraft(store.save(next))
  }
  function changeMode(value: PermissionMode) {
    if (!ownsEditor() || creating.current) return
    currentMode.current = value
    if (modeChange(value) === 'confirm') {
      // 本次显式确认仅对当前目录和连接有效。
      const base = modeChange(baseMode) === 'confirm' ? 'default' : baseMode
      setSelection({ base, confirmed: { destination, mode: value } })
    } else setSelection({ base: value })
  }
  function changeProfile(value: 'standard' | 'lean') {
    if (!ownsEditor() || creating.current) return
    setProfile(value)
    if (value !== 'lean') return
    changeDraft({ team: false })
    if (mode === 'plan') changeMode('default')
  }
  const configureModel = () => openDeviceSettings(hostId, 'providers')

  function retryModel() {
    if (binding?.source === 'failed' && binding === currentModel.current && !binding.signal.aborted)
      readModel(binding.client, binding.signal, binding.runtime)
  }

  function openCreatedSession(id: string, creator: ApiClient) {
    if (submitted.current !== 'created' || owner.current !== destination || creator !== client || store.owner.aborted) return false
    const chat = { pathname: '/chat/[id]' as const, params: { id, host: hostId } }
    submitted.current = 'opened'
    try {
      if (onPosting) router.push(chat)
      else router.replace(chat)
      setUnopened(undefined)
      return true
    } catch {
      submitted.current = 'created'
      setUnopened({ id, client: creator })
      setError('会话已创建，但未能打开。请打开会话，核对记录和草稿后再发送。')
      return false
    }
  }

  function closeReview(replace: boolean) {
    if (!review?.request.isCurrent()) return
    creation.invalidate()
    setReview(undefined)
    if (replace) void create(review.requestId)
  }

  async function prepare(client: ApiClient, request: FocusedRequest, isCurrent: () => boolean) {
    const selectedCommand = !lean && references.every(ref => ref.kind === 'session') &&
      matchesCommandTarget(composer.commandTarget, client, workDir) ? composer.selectedCommand : undefined
    const message = buildComposerMessage(
      serializeComposer(content, references), attachments, teamOn, sessionTargets(references, hostId), selectedCommand
    )
    const requiresRuntimeRequestId = !!runtime && preserveRuntimeProvider(runtime.config.providerId, runtime.ordinaryProvider)
    validateCliInputSize(message, client.host.auth, requiresRuntimeRequestId)
    if (local) {
      const provider = runtime?.config.providerId
      const query = provider ? '?providerId=' + encodeURIComponent(provider) : ''
      const { hasAuth } = await client.get<{ hasAuth: boolean }>(
        '/api/providers/auth-status' + query, { signal: request.signal }
      )
      if (!isCurrent()) return
      if (!hasAuth || !runtime) {
        configureModel()
        return
      }
    }
    // Refresh at submission: a checkout may have changed while this draft was open.
    const context = local ? null : await checkRepository(client, path.trim(), request.signal)
    if (!isCurrent() || !runtime) return
    if (!context && (branch || worktree)) throw new Error('电脑端暂不支持选择分支和工作树，请更新电脑端。')
    const repository = newTaskRepository(context, branch, worktree)
    const launch = {
      workDir,
      ...(lean ? { agentProfile: profile } : {}),
      permissionMode: mode,
      ...(repository ? { repository } : {}),
    }
    return { launch, message, runtime }
  }

  async function create(replaceId?: string) {
    // A cold receipt can be looked up even when its model, directory or materials are no longer available.
    const original = !replaceId ? restored : undefined
    if (
      !client || client.host.id !== hostId || !ownsEditor() || currentDraft.current !== composer ||
      currentMode.current !== mode || creating.current || busy || !ensureCurrent() ||
      (store.native && (!store.native.ready || store.native.get(composer.key) !== saved)) ||
      (!original && ((local && !workDir) || (!content.trim() && !attachments.length && !references.length)))
    ) return
    if (!original) {
      if (!binding || binding !== currentModel.current || binding.signal.aborted || binding.source === 'loading') return
      if (binding.source === 'failed' || binding.source === 'invalid') {
        setRunOpen(true)
        return
      }
    }
    let requestId = store.requestId(composer.key)
    if (replaceId && (requestId !== replaceId || saved?.creation?.received)) return
    const recovering = !!requestId && !replaceId
    const request = creation.begin()
    if (!request) return
    let opened = false
    const active = () => request.isCurrent() && ownsEditor() && currentDraft.current === composer &&
      (!!original || (binding === currentModel.current && !!binding && !binding.signal.aborted))
    // A late success supersedes an outstanding lookup and its "create another" confirmation.
    const isCurrent = () => active() && ensureCurrent() && store.requestId(composer.key) === requestId &&
      store.native?.get(composer.key)?.creation?.received === original?.received
    creating.current = 'checking'
    setReview(undefined)
    setBusy(true)
    onPosting?.(true)
    setError('')
    try {
      if (recovering && local && saved?.creation && !original?.received &&
          (!phoneInstance || saved.creation.instanceId !== phoneInstance)) {
        setError('本机服务已重新启动，请先核对原会话。')
        setReview({ request, requestId: saved.creation.requestId })
        return
      }
      const prepared = original ? undefined : await prepare(client, request, isCurrent)
      if (!isCurrent() || (!original && !prepared)) return
      // Never restore approval into the editor. Only recover-create receives the original fingerprint.
      const launch = original ? {
        workDir: original.workDir, permissionMode: original.permissionMode,
        ...(original.agentProfile && { agentProfile: original.agentProfile }),
        ...(original.repository && { repository: original.repository }),
      } : prepared?.launch
      if (!recovering) {
        requestId = randomRequestId(Platform.OS === 'web' ? globalThis.crypto : { randomUUID, getRandomValues })
        if (store.native && !saved) store.native.save(composer.key, composer)
        store.setRequestId(composer.key, requestId, {
          ...launch, requestId, ...(local && { instanceId: phoneInstance }),
        })
        if (store.native) {
          const committed = await store.native.flush(composer.key)
          if (!isCurrent()) return
          if (!committed || store.native.get(composer.key)?.creation?.requestId !== requestId) {
            store.setRequestId(composer.key, saved?.creation?.requestId, saved?.creation)
            setError('未能保存草稿和创建请求号，任务尚未创建。请检查手机剩余空间后重试。')
            return
          }
        }
      }
      creating.current = 'posting'
      const receipt = store.native?.get(composer.key)
      const result = original?.received ?? await client.createSession({
        ...launch, requestId, recoverOnly: recovering || undefined,
      })
      if (typeof result?.sessionId !== 'string' || !result.sessionId.trim() ||
          (store.native && (!validSessionTarget(result.sessionId) || result.sessionId === 'new' ||
            (result.workDir != null && typeof result.workDir !== 'string')))) throw new Error(unconfirmed)
      const sessionDir = result.workDir ?? launch?.workDir
      if (!isCurrent() || (store.native && store.native.get(composer.key) !== receipt)) {
        // A late receipt still belongs to the original project. It cannot consume the draft or send.
        if (store.native && receipt?.creation && store.native.get(composer.key)?.creation === receipt.creation) {
          store.native.setCreation(composer.key, {
            ...receipt.creation, received: { sessionId: result.sessionId, workDir: sessionDir },
          })
        }
        if (request.isCurrent() && !store.owner.aborted)
          setError('会话已创建，草稿已修改，首条消息未发送。请先核对最近会话。')
        return
      }
      if (store.native) {
        const handoff = await store.transfer(composer, result.sessionId, sessionDir, original ? team : teamOn)
        if (!active() || !handoff) {
          store.native.defer(receipt?.creation)
          return
        }
        if (original || handoff !== 'stored') {
          submitted.current = 'created'
          if (handoff === 'stored') opened = openCreatedSession(result.sessionId, client)
          else {
            store.native.defer(receipt?.creation)
            setUnopened({ id: result.sessionId, client })
            setError(handoff === 'occupied'
              ? '会话已创建，已有其他草稿。请打开会话核对，原稿已留在当前项目。'
              : '会话已创建，未能保存交接结果。请打开已创建的会话并核对草稿。')
          }
          return
        }
      }
      if (!prepared) return
      const { message, runtime } = prepared
      // The team block travels inside the content; the chat page sends it unchanged.
      const pending = putPendingTask(hostId, result.sessionId, {
        target: {
          client, workDir: sessionDir, permissionMode: mode, agentProfile: profile,
          ordinaryProvider: runtime.ordinaryProvider, editRevision: runtime.editRevision,
        },
        content: message.content,
        selectedCommand: message.selectedCommand,
        displayText: content,
        references,
        attachments,
        runtime: runtime.config,
      })
      submitted.current = 'created'
      if (!store.native) store.clear(composer.key)
      opened = openCreatedSession(result.sessionId, client)
      if (!opened && !store.owner.aborted && takePendingTask(hostId, result.sessionId, pending)) {
        const key = `${hostId}:${result.sessionId}`
        saveComposerDraft(key, {
          draft: content, attachments, references, team: teamOn, firstDraft: store.native?.get(key),
          selectedCommand: pending.selectedCommand, commandTarget: { client, workDir: sessionDir },
        }, drafts)
      }
    } catch (e) {
      if (!isCurrent()) return
      if (creating.current !== 'posting') {
        setError(errorText(e))
        return
      }
      // 写入后仍可能收到 401、499 或损坏的成功响应。只有明确拒绝的首次创建可直接重提。
      if (!recovering && e instanceof ApiError && e.status === 400 &&
          (e.code === 'BAD_REQUEST' || e.code === undefined)) {
        store.setRequestId(composer.key)
        setError(errorText(e))
        return
      }
      if (recovering && requestId) setReview({ request, requestId })
    } finally {
      onPosting?.(false)
      if (request.isCurrent()) {
        creating.current = undefined
        setBusy(opened)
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
    store.native?.error ||
    projectError ||
    binding?.error ||
    error ||
    (repo?.state === 'missing_workdir' ? '这个目录不存在，请重新选择。' : '') ||
    (!busy && restored?.received ? '会话已创建，请打开原会话核对首条消息。' :
      !busy && store.requestId(composer.key) ? unconfirmed + '再次发送会先尝试找回原会话。' : '')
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
                  maxLength={64} onChangeText={project => changeDraft({ project })} editable={!busy && (!store.native || store.native.ready)} />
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
          {saved?.missing && <Footnote>部分材料未能恢复，已保留文字。请核对并重新添加材料。</Footnote>}
          {saved?.pickAgain && !composer.selectedCommand && <Footnote>请在当前连接上重新选择命令。</Footnote>}
          {restored && !busy && !unopened && (
            <TextButton title={restored.received ? '打开已创建的会话' : '找回原会话'} onPress={() => void create()} />
          )}
          {!restored && created?.sessionId && !unopened && (
            <TextButton title="打开已创建的会话" onPress={() => {
              if (!client || !ownsEditor() || creating.current || store.native?.created(composer.key) !== created) return
              if (created.sessionId) openNativeSession(hostId, created.sessionId)
            }} />
          )}
          {binding?.source === 'loading' && <Footnote>正在读取默认模型，读取完成后请再发送。</Footnote>}
          {binding?.source === 'failed' && <TextButton title={runtime ? '重新读取所选模型' : '重新读取默认模型'} onPress={retryModel} />}
          {unopened && unopened.client === client && (
            <TextButton title="打开已创建的会话" onPress={() => openCreatedSession(unopened.id, unopened.client)} />
          )}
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
          key={`${composer.key}:${composer.editor}`}
          client={client}
          workDir={workDir}
          runtime={runtime?.config}
          draft={content}
          onDraft={(draft, selection) => changeDraft({
            draft, ...editComposerCommand(currentDraft.current, draft, selection, client, workDir),
          })}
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
          disabled={!client || !!store.native?.error || busy || !!unopened || (local && !workDir) || repo?.state === 'missing_workdir'}
          run={run}
          onOpenRun={() => setRunOpen(true)}
          onConfigureModel={local && !runtime ? configureModel : undefined}
          onSend={() => void create()}
          onError={setError}
        />
      </KeyboardViewport>

      <ConfirmSheet
        visible={!!review && !restored?.received}
        title="未能找回原会话，另建会话？"
        subject={host?.name}
        detail="原会话可能已创建。请先核对当前设备的最近会话，确认需要另建后再发送这份草稿。"
        confirmTitle="已核对，另建并发送"
        onClose={() => closeReview(false)}
        onConfirm={() => closeReview(true)}
      />
      <RunSheet
        key={directory}
        visible={runOpen}
        onClose={() => setRunOpen(false)}
        client={client}
        mode={mode}
        onMode={changeMode}
        runtime={runtime?.config}
        ordinaryProvider={runtime?.ordinaryProvider}
        editRevision={runtime?.editRevision}
        onRuntimeInvalid={() => {
          if (!binding || binding !== currentModel.current || binding.signal.aborted || !ownsEditor() ||
              binding.source === 'invalid' || creating.current) return
          publishModel({ ...binding, source: 'invalid', error: reselectModel })
        }}
        onRuntime={(value, selected, ordinaryProvider, editRevision) => {
          if (!binding || binding !== currentModel.current || binding.signal.aborted || !ownsEditor() || creating.current) return
          const effortOnly = !selected && runtime?.config.providerId === value.providerId && runtime.config.modelId === value.modelId
          if (effortOnly && binding.source !== 'selected' && binding.source !== 'default') return
          publishModel({
            client: binding.client, signal: binding.signal, source: 'selected',
            runtime: {
              config: value,
              ordinaryProvider: effortOnly ? runtime.ordinaryProvider : ordinaryProvider,
              editRevision: effortOnly ? runtime.editRevision : editRevision,
              name: selected?.name ?? (runtime?.config.modelId === value.modelId ? runtime.name : value.modelId),
            },
          })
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
        onPath={value => { if (ownsEditor()) changePath(value) }}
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
