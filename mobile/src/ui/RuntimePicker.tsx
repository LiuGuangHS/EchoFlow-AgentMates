import React, { useEffect, useMemo, useState } from 'react'
import { FlatList, View, useWindowDimensions } from 'react-native'
import { Text } from './Text'
import type { ApiClient } from '../core/client'
import {
  canSetRuntimeEffort,
  loadRuntimeDirectory,
  loadRuntimeModels,
  modelDetail,
  preserveRuntimeProvider,
  runtimeDefaultSelection,
  runtimeMainModelId,
  runtimeModelSelection,
  runtimeProviderIdentity,
  runtimeSourceNotice,
  runtimeSourceRoute,
  type Model,
  type RuntimeDirectory,
} from '../core/runtimeCatalog'
import type { RuntimeConfig } from '../core/types'
import {
  Button,
  Callout,
  InlineError,
  Loading,
  Sheet,
  SearchField,
  TextButton,
  useColors,
} from './kit'
import { errorText } from './theme'
import { ChoiceRow } from './newtask/ChoiceRow'

export type { Provider, Model } from '../core/runtimeCatalog'

type RuntimeChoiceOptions = {
  client?: ApiClient | null
  initial?: RuntimeConfig
  editRevision?: string
  refreshKey?: number
  defaultScope?: boolean
}

/** 重新打开时从 initial 开始。重连或手动刷新时保留当前草稿，用新目录核验选择。 */
export function useRuntimeChoice({
  client,
  initial,
  editRevision,
  refreshKey,
  defaultScope = false,
  active = true,
  epoch = 0,
}: RuntimeChoiceOptions & { active?: boolean; epoch?: number }) {
  const [revision, setRevision] = useState(0)
  const [refresh, setRefresh] = useState(0)
  const initialProvider = initial?.providerId
  const initialModel = initial?.modelId
  const initialEffort = initial?.effortLevel
  const editingDefaults = defaultScope && initialProvider === undefined
  const scope = useMemo(
    () => ({ client, initialProvider, initialModel, initialEffort, editRevision, editingDefaults, epoch, revision }),
    [client, initialProvider, initialModel, initialEffort, editRevision, editingDefaults, epoch, revision]
  )
  const request = useMemo(() => ({ scope, active, refreshKey, refresh }), [scope, active, refreshKey, refresh])
  const [draft, setDraft] = useState<{
    scope?: typeof scope
    providerId: string | null
    modelId: string
    editRevision?: string
    route?: ReturnType<typeof runtimeSourceRoute>
    effort?: string
    editedModel?: boolean
    editedEffort?: boolean
    invalid?: boolean
  }>({
    providerId: runtimeProviderIdentity(initialProvider ?? null),
    modelId: initialModel ?? '',
    effort: initialEffort,
  })
  const { providerId, modelId, effort } = draft
  const [catalog, setCatalog] = useState<{
    directory: RuntimeDirectory
    id: string | null
    models: Model[]
    signal: AbortSignal
  } | null>(null)
  const [modelError, setModelError] = useState<{
    directory: RuntimeDirectory
    id: string | null
    message: string
  } | null>(null)
  const [catalogRevision, setCatalogRevision] = useState(0)
  const [loaded, setLoaded] = useState<{
    request: typeof request
    directory?: RuntimeDirectory
    error?: string
  } | null>(null)
  useEffect(() => {
    const { scope } = request
    if (!request.active || !scope.client) return
    const controller = new AbortController()
    loadRuntimeDirectory(scope.client, controller.signal, scope.editingDefaults)
      .then((directory) => {
        if (controller.signal.aborted) return
        setLoaded({ request, directory })
        const initialId = scope.initialProvider === undefined
          ? directory.activeId
          : runtimeProviderIdentity(scope.initialProvider)
        setDraft(previous => {
          // Only untouched defaults follow the host. A picked source is already a draft.
          const keep = previous.scope === scope &&
            (!scope.editingDefaults || previous.editedModel || previous.editedEffort || previous.invalid)
          const id = keep ? previous.providerId : initialId
          const source = directory.sources.find(row => row.id === id)
          const provider = directory.providers.find(row => row.id === id)
          const route = runtimeSourceRoute(provider)
          const protectedChoice = preserveRuntimeProvider(id, source?.ordinaryProvider)
          const next: typeof previous = keep ? previous : {
            scope,
            providerId: id,
            route,
            modelId: scope.initialModel || directory.current?.modelId || runtimeMainModelId(provider),
            effort: scope.initialEffort ?? directory.current?.effortLevel,
            editRevision: scope.editRevision ?? (scope.initialModel && protectedChoice ? undefined : source?.editRevision),
          }
          // An unversioned ID may reappear under a different account after a reload.
          if (source?.auth === 'ambiguous') return { ...next, modelId: '' }
          // A refresh must never stamp a previous selection with the new version.
          if (next.modelId && (!source || next.route !== route || next.editRevision !== source.editRevision))
            return { ...next, modelId: '', invalid: true }
          return next
        })
      })
      .catch((e) => {
        if (!controller.signal.aborted)
          setLoaded({ request, error: errorText(e) })
      })
    return () => controller.abort()
  }, [request])
  const loading = Boolean(active && client) && loaded?.request !== request
  const directory = active && client && loaded?.request === request ? loaded.directory ?? null : null
  const error =
    (!loading && loaded?.error) ||
    (directory &&
    modelError?.directory === directory &&
    modelError.id === providerId
      ? modelError.message
      : '') ||
    (directory && draft.invalid ? '服务商或模型已变更，请重新选择模型。' : '')
  const source = directory?.sources.find((value) => value.id === providerId)
  useEffect(() => {
    if (!directory || !client) return
    const controller = new AbortController()
    loadRuntimeModels(client, directory, providerId, controller.signal)
      .then((models) => {
        if (controller.signal.aborted) return
        setCatalog({ directory, id: providerId, models, signal: controller.signal })
        if (source?.auth === 'ready') {
          setDraft(previous => previous.modelId && !models.some(row => row.id === previous.modelId)
            ? { ...previous, modelId: '', invalid: true }
            : previous)
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted)
          setModelError({ directory, id: providerId, message: errorText(e) })
      })
    return () => controller.abort()
  }, [client, directory, providerId, source, catalogRevision])
  const catalogReady = Boolean(
    directory && catalog?.directory === directory && catalog.id === providerId
  )
  const models = catalogReady ? catalog!.models : []
  const model = models.find((value) => value.id === modelId)
  const canSetEffort = canSetRuntimeEffort(providerId, defaultScope)
  const selectConfig = (next: Model) =>
    runtimeModelSelection(providerId, next, { ...initial, effortLevel: effort } as RuntimeConfig, defaultScope)
  const recheck = () => setRefresh(value => value + 1)
  let selection: RuntimeConfig | null = null
  if (directory && model && source?.auth === 'ready') {
    selection = editingDefaults
      ? runtimeDefaultSelection(directory, source, model, !!draft.editedModel, draft.editedEffort ? effort : undefined)
      : selectConfig(model)
  }
  return {
    loading,
    directory,
    error,
    source,
    providerId,
    selectProvider(id: string | null) {
      // Retrying this source must not reload the directory and reset to initial.
      if (id === providerId && modelError?.directory === directory && modelError.id === id)
        setCatalogRevision((value) => value + 1)
      if (id !== providerId) {
        setCatalog(null)
        setDraft({ scope, providerId: id, modelId: '', editedModel: true, effort, editedEffort: draft.editedEffort })
      }
      setModelError(null)
    },
    catalogReady,
    models,
    modelId,
    model,
    selectModel(id: string) {
      // A native row can deliver its tap after a refresh has retired the catalog.
      if (!catalogReady || catalog?.signal.aborted || !models.some(row => row.id === id)) return false
      setDraft(previous => ({
        ...previous, modelId: id, editRevision: source?.editRevision, editedModel: true, invalid: false,
        route: runtimeSourceRoute(directory?.providers.find(row => row.id === providerId)),
      }))
      return true
    },
    effort,
    setEffort(value: string | undefined) {
      setDraft(previous => ({ ...previous, effort: value, editedEffort: true }))
    },
    canSetEffort,
    selectConfig,
    reload: directory ? () => setRevision(value => value + 1) : recheck,
    recheck,
    selection,
  }
}
export type RuntimeChoice = ReturnType<typeof useRuntimeChoice>

/** Two short steps in one bottom sheet; source and model lists scroll independently. */
export function RuntimeChoiceView({
  choice,
  busy = false,
  warning,
  onApply,
}: {
  choice: RuntimeChoice
  busy?: boolean
  warning?: string
  onApply?(value: RuntimeConfig, model: Model, ordinaryProvider?: boolean, editRevision?: string): void
}) {
  const colors = useColors()
  const { height } = useWindowDimensions()
  const [step, setStep] = useState<'providers' | 'models'>('providers')
  const [query, setQuery] = useState('')
  const search = query.trim().toLocaleLowerCase()
  const sources = (choice.directory?.sources ?? []).filter((source) =>
    !search || source.name.toLocaleLowerCase().includes(search)
  )
  const models = choice.models.filter((model) =>
    !search || `${model.name} ${model.id} ${model.description ?? ''}`.toLocaleLowerCase().includes(search)
  )
  return (
    <View style={{ height: Math.min(480, height * 0.58), flexShrink: 1, gap: 8 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', minHeight: 36 }}>
        {step === 'models' ? (
          <TextButton title="‹ 供应商" onPress={() => { setStep('providers'); setQuery('') }} />
        ) : null}
        <Text numberOfLines={1} style={{ flex: 1, fontSize: 14, color: colors.ink2, paddingHorizontal: 4 }}>
          {step === 'providers' ? '先选择供应商' : choice.source?.name ?? '供应商已不可用'}
        </Text>
      </View>
      <SearchField
        value={query}
        onChangeText={setQuery}
        placeholder={step === 'providers' ? '搜索供应商' : '搜索模型'}
        editable={!busy}
      />
      <InlineError text={choice.error} />
      {choice.loading ? <Loading /> : step === 'providers' ? (
        <FlatList
          style={{ flex: 1 }}
          keyboardShouldPersistTaps="handled"
          data={sources}
          keyExtractor={(source) => source.id ?? 'claude-official'}
          renderItem={({ item }) => (
            <ChoiceRow
              title={item.name}
              selected={item.id === choice.providerId}
              detail={item.auth === 'missing' ? '尚未登录' : item.auth === 'error' ? '授权状态待确认' : undefined}
              trailingText="›"
              disabled={busy}
              onPress={() => { choice.selectProvider(item.id); setStep('models'); setQuery('') }}
            />
          )}
          ListEmptyComponent={<Text style={{ color: colors.ink3, padding: 16 }}>没有匹配的供应商。</Text>}
        />
      ) : choice.source?.auth !== 'ready' ? (
        <Callout>{runtimeSourceNotice(choice.source)}</Callout>
      ) : !choice.catalogReady && !choice.error ? <Loading /> : (
        <FlatList
          style={{ flex: 1 }}
          keyboardShouldPersistTaps="handled"
          data={models}
          keyExtractor={(model) => model.id}
          renderItem={({ item }) => (
            <ChoiceRow
              title={item.name}
              detail={modelDetail(item) || undefined}
              selected={item.id === choice.modelId}
              disabled={busy}
              onPress={() => {
                const source = choice.source
                if (!source || source.id !== choice.providerId || !choice.selectModel(item.id)) return
                onApply?.(choice.selectConfig(item), item, source.ordinaryProvider, source.editRevision)
              }}
            />
          )}
          ListEmptyComponent={<Text style={{ color: colors.ink3, padding: 16 }}>{query ? '没有匹配的模型。' : '这个供应商没有可用模型。'}</Text>}
        />
      )}
      {warning ? <Callout>{warning}</Callout> : null}
      <TextButton title="重新读取" disabled={busy || choice.loading} onPress={choice.directory ? choice.recheck : choice.reload} />
    </View>
  )
}

/** 内嵌选择器（带应用按钮）。新代码优先用 RuntimeSheet。 */
export function RuntimePicker({
  client,
  initial,
  editRevision,
  refreshKey,
  onApply,
  applyLabel = '应用选择',
  busy = false,
  defaultScope = false,
}: RuntimeChoiceOptions & {
  client: ApiClient
  onApply(value: RuntimeConfig, model?: Model, ordinaryProvider?: boolean, editRevision?: string): void
  applyLabel?: string
  busy?: boolean
}) {
  const choice = useRuntimeChoice({ client, initial, editRevision, refreshKey, defaultScope })
  return (
    <View style={{ gap: 12 }}>
      <RuntimeChoiceView choice={choice} busy={busy} />
      <Button
        title={applyLabel}
        size="lg"
        disabled={!choice.selection || busy}
        busy={busy}
        onPress={() => {
          if (choice.selection)
            onApply(choice.selection, choice.model, choice.source?.ordinaryProvider, choice.source?.editRevision)
        }}
      />
    </View>
  )
}

/**
 * 模型选择弹层。会话输入框、计划执行模型、新任务都用它，接口保持稳定：
 * 先选供应商，再点模型应用；关闭不保存。思考强度由独立控件设置。
 */
export function RuntimeSheet({
  visible,
  onClose,
  title = '模型',
  client,
  initial,
  editRevision,
  refreshKey,
  onApply,
  busy,
  defaultScope,
  warning,
}: RuntimeChoiceOptions & {
  visible: boolean
  onClose(): void
  title?: string
  onApply(value: RuntimeConfig, model?: Model, ordinaryProvider?: boolean, editRevision?: string): void
  busy?: boolean
  warning?: string
}) {
  // Each opening re-reads sources and starts from `initial`; closing discards the draft.
  const [shown, setShown] = useState(visible)
  const [epoch, setEpoch] = useState(0)
  if (shown !== visible) {
    setShown(visible)
    if (visible) setEpoch(epoch + 1)
  }
  const choice = useRuntimeChoice({
    client,
    initial,
    editRevision,
    refreshKey,
    defaultScope,
    active: visible,
    epoch,
  })
  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      title={title}
      left={
        <View style={{ paddingHorizontal: 4 }}>
          <TextButton title="取消" onPress={onClose} />
        </View>
      }
      scroll={false}
    >
      <View style={{ flexShrink: 1, minHeight: 0 }}>
        {client ? (
          <RuntimeChoiceView
            key={epoch}
            choice={choice}
            busy={busy}
            warning={warning}
            onApply={onApply}
          />
        ) : warning ? (
          <Callout>{warning}</Callout>
        ) : null}
      </View>
    </Sheet>
  )
}
