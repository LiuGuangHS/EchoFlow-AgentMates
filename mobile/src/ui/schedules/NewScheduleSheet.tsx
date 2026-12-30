import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Platform, Pressable, ScrollView, TextInput, View } from 'react-native'
import { getRandomValues, randomUUID } from 'expo-crypto'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { hasPhoneProviderKey } from '../../../../src/shared/pairedProviderCatalog'
import type { ApiClient } from '../../core/client'
import { phoneId, projectDirectory } from '../../core/localRuntime'
import { projectChoices, projectNameFromPath, type RecentProject } from '../../core/newTask'
import { randomRequestId } from '../../core/requestId'
import { configurePhoneModel, createScheduleInput, newScheduleDraft, type ScheduleCreateOptions } from '../../core/scheduleDraft'
import { projectLabel } from '../../core/schedulesView'
import { checkRuntimeProvider, currentModelId, type CurrentModel, type ProviderList } from '../../core/runtimeCatalog'
import { Button, Chevron, FieldRow, Group, InlineError, PageSheet, Separator, TextButton, useColors } from '../kit'
import { type } from '../palette'
import { Text } from '../Text'
import { KeyboardViewport } from '../KeyboardViewport'
import { ProjectPickerSheet } from './ProjectPickerSheet'
import { ScheduleFields } from './ScheduleFields'
import { ScheduleExecutionFields } from './ScheduleExecutionFields'

const emptyOptions = (local: boolean): ScheduleCreateOptions => ({
  name: '', prompt: '', execution: { kind: 'new-session' }, folderPath: '',
  useWorktree: false, notificationPolicy: 'none', channels: local ? [] : ['desktop'],
})

type ScheduleModel = Pick<ScheduleCreateOptions, 'runtime' | 'followDefaultRuntime'> & {
  client: ApiClient
  signal: AbortSignal
  selected?: boolean
  error?: string
}

function phoneProjects(projects: RecentProject[], root?: string) {
  if (!root) return []
  return projectChoices(projects, '').filter(({ realPath }) => {
    try {
      return projectDirectory(root, projectNameFromPath(realPath)) === realPath
    } catch {
      return false
    }
  })
}

async function scheduleRuntime(client: ApiClient, signal: AbortSignal) {
  if (client.host.id === phoneId) {
    const { activeId, providers } = await client.get<ProviderList>('/api/providers', { signal })
    if (!activeId || !providers.some(provider => provider.id === activeId && hasPhoneProviderKey(provider)))
      throw new Error(configurePhoneModel)
    const current = await client.get<CurrentModel>('/api/models/current', { signal })
    if (!current.model?.id?.trim()) throw new Error(configurePhoneModel)
    checkRuntimeProvider(activeId, current.providerId)
    return { runtime: { providerId: activeId, modelId: currentModelId(current) } }
  }
  const [current, catalog] = await Promise.all([
    client.get<CurrentModel>('/api/models/current', { signal }),
    client.get<{ provider: { id: string } | null; runtimeSource?: 'standalone' }>('/api/models', { signal }),
  ])
  if (!current.model?.id) throw new Error('电脑没有可用的默认模型，请在执行设置中选择模型')
  return {
    runtime: { providerId: checkRuntimeProvider(catalog.provider?.id ?? null, current.providerId), modelId: currentModelId(current) },
    followDefaultRuntime: catalog.runtimeSource === 'standalone',
  }
}

/** One task, one schedule, and optional execution settings; presets need a single tap. */
export function NewScheduleSheet({ visible, client, phoneProject, onClose, onCreated }: {
  visible: boolean
  client: ApiClient | null
  phoneProject?: string
  onClose(): void
  onCreated(): void
}) {
  const colors = useColors()
  const insets = useSafeAreaInsets()
  const local = client?.host.id === phoneId
  const [draft, setDraft] = useState(() => emptyOptions(local))
  const [schedule, setSchedule] = useState(() => newScheduleDraft())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [advanced, setAdvanced] = useState(false)
  const [picking, setPicking] = useState(false)
  const [pickerKey, setPickerKey] = useState(0)
  const [projects, setProjects] = useState<RecentProject[] | null>(null)
  const [projectsError, setProjectsError] = useState('')
  const [model, setModel] = useState<ScheduleModel>()
  const currentModel = useRef<ScheduleModel | undefined>(undefined)
  function publishModel(next?: ScheduleModel) {
    currentModel.current = next
    setModel(next)
  }
  const selection = visible && model?.client === client && !model?.signal.aborted ? model : undefined
  const options = { ...draft, runtime: selection?.runtime, followDefaultRuntime: selection?.followDefaultRuntime }
  const [reload, setReload] = useState(0)
  const request = useRef<AbortController | null>(null)
  const creation = useRef<{ signature: string; id: string } | null>(null)
  const [binding, setBinding] = useState({ client, visible, owner: client })
  const active = useRef<typeof binding | null>(null)
  let current = binding
  if (binding.client !== client || binding.visible !== visible) {
    // Retain the draft across a temporary disconnect, but never across a new pairing.
    const switched = client && binding.owner !== client && !binding.owner?.sameConnection(client)
    current = { client, visible, owner: switched ? client : binding.owner }
    setBinding(current)
    if (switched) {
      setDraft(emptyOptions(local))
      setSchedule(newScheduleDraft())
      setProjects(null)
      setProjectsError('')
      setModel(undefined)
      setPicking(false)
      setAdvanced(false)
    }
    setBusy(false)
    setError('')
  }
  useLayoutEffect(() => { creation.current = null }, [current.owner, visible])
  useLayoutEffect(() => { currentModel.current = undefined }, [current.owner])
  useLayoutEffect(() => {
    active.current = current.visible ? current : null
    return () => {
      active.current = null
      request.current?.abort()
      request.current = null
    }
  }, [current])
  useEffect(() => {
    if (!visible || !client) return
    const controller = new AbortController()
    const signal = controller.signal
    client.get<{ projects: RecentProject[] }>('/api/sessions/recent-projects?limit=10', { signal })
      .then(data => {
        if (signal.aborted) return
        const projects = data.projects ?? []
        setProjects(local ? phoneProjects(projects, phoneProject) : projects)
        setProjectsError('')
        if (!local) setDraft(current => current.folderPath ? current : { ...current, folderPath: projects[0]?.realPath ?? '' })
      }).catch(e => { if (!signal.aborted) setProjectsError(e instanceof Error ? e.message : '读取最近项目失败') })
    const previous = currentModel.current
    if (previous?.selected) {
      publishModel({ ...previous, client, signal })
    } else {
      const read = { client, signal }
      publishModel(read)
      scheduleRuntime(client, signal).then(defaults => {
        if (!signal.aborted && currentModel.current === read) publishModel({ ...read, ...defaults })
      }).catch(e => {
        if (!signal.aborted && currentModel.current === read)
          publishModel({ ...read, error: e instanceof Error ? e.message : '读取默认模型失败' })
      })
    }
    return () => controller.abort()
  }, [visible, client, reload, local, phoneProject])
  const edit = ({ runtime, ...patch }: Partial<ScheduleCreateOptions>) => {
    if (active.current !== current || request.current) return
    if (runtime) {
      if (!selection || selection.signal.aborted) return
      publishModel({ client: selection.client, signal: selection.signal, runtime, selected: true })
    }
    setDraft(value => ({ ...value, ...patch }))
    setError('')
  }
  const close = () => {
    if (active.current !== current || busy || request.current || picking) return
    onClose()
  }
  const create = async () => {
    if (!client || active.current !== current || busy || request.current) return
    if (!selection || selection.signal.aborted || currentModel.current?.signal !== selection.signal) return
    if (options.execution.kind === 'new-session' && (!options.runtime || selection !== currentModel.current)) return
    let payload: ReturnType<typeof createScheduleInput>
    try { payload = createScheduleInput({ ...options, local }, schedule) }
    catch (e) { setError((e as Error).message); return }
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError('')
    try {
      const signature = JSON.stringify(payload)
      if (creation.current?.signature !== signature) {
        const id = randomRequestId(Platform.OS === 'web' ? globalThis.crypto : { randomUUID, getRandomValues })
        creation.current = { signature, id }
      }
      const path = `/api/scheduled-tasks?requestId=${creation.current.id}`
      const reply = await client.post<{ task: { id: string } }>(path, payload, { signal: controller.signal })
      if (controller.signal.aborted) return
      if (typeof reply?.task?.id !== 'string' || !reply.task.id.trim()) throw new Error('创建未确认，请刷新后检查')
      creation.current = null
      publishModel()
      setDraft(emptyOptions(local))
      setSchedule(newScheduleDraft())
      setAdvanced(false)
      onCreated()
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '创建未确认，请刷新后检查')
    } finally {
      if (request.current === controller) { request.current = null; setBusy(false) }
    }
  }
  const project = options.folderPath
    ? projects?.find(item => item.realPath === options.folderPath)?.projectName ?? projectLabel(options.folderPath)
    : local ? '默认项目' : '选择电脑上的项目'
  return <PageSheet
    visible={visible}
    onClose={close}
    title="新建定时任务"
    dismissable={!busy && !picking}
  >
    <KeyboardViewport style={{ flex: 1 }}>
      <ScrollView key={visible ? 'open' : 'closed'} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 16, gap: 16 }}>
        <Group>
          <View style={{ gap: 6, padding: 14 }}>
            <Text style={{ fontSize: 16, color: colors.ink }}>要做什么</Text>
            <TextInput accessibilityLabel="要做什么" value={options.prompt} onChangeText={prompt => edit({ prompt })} editable={!busy} multiline placeholder="例如：检查项目构建，把失败原因告诉我" placeholderTextColor={colors.ink3} style={{ minHeight: 66, ...type.callout, color: colors.ink, padding: 0, textAlignVertical: 'top' }} />
          </View>
          <Separator />
          <FieldRow
            compact
            label="名称"
            autoCapitalize={undefined}
            autoCorrect={undefined}
            accessibilityLabel="名称（可选）"
            value={options.name}
            onChangeText={name => edit({ name })}
            editable={!busy}
            placeholder="可选，默认使用执行内容"
          />
          {options.execution.kind === 'new-session' ? <><Separator /><Pressable accessibilityRole="button" accessibilityLabel={`项目，${project}`} disabled={busy} onPress={() => { setPickerKey(value => value + 1); setPicking(true) }} style={({ pressed }) => ({ minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, backgroundColor: pressed ? colors.fill : undefined })}>
            <Text style={{ width: 64, fontSize: 16, color: colors.ink }}>项目</Text><Text numberOfLines={1} style={{ flex: 1, fontSize: 16, color: colors.ink2 }}>{project}</Text><Chevron />
          </Pressable></> : null}
        </Group>
        <ScheduleFields value={schedule} disabled={busy} onChange={value => { setSchedule(value); setError('') }} />
        {!local && <TextButton title={advanced ? '收起执行设置' : '执行设置 · 模型、会话、工作树、通知'} disabled={busy} onPress={() => setAdvanced(!advanced)} />}
        {(local ? visible : advanced) ? <ScheduleExecutionFields client={client} value={options} onChange={edit} disabled={busy} /> : null}
        {options.execution.kind === 'new-session' && !options.runtime ? <View><InlineError text={selection?.error ?? ''} /><TextButton title="重新读取默认模型" disabled={busy} onPress={() => setReload(value => value + 1)} /></View> : null}
        {!local && (
          <Text style={{ ...type.meta, color: colors.ink3 }}>
            {options.execution.kind === 'session' ? '到点后在所选会话中发送执行内容，沿用会话的项目、模型与权限。'
              : `到点后新建会话，${options.followDefaultRuntime ? '沿用电脑默认模型' : `使用 ${options.runtime?.modelId ?? '电脑默认模型'}`} 无人值守执行，可修改文件和执行命令。`}
          </Text>
        )}
        <InlineError text={error} />
      </ScrollView>
      <View style={{ paddingHorizontal: 16, paddingTop: 12, paddingBottom: Math.max(insets.bottom, 16) }}>
        <Button title="创建定时任务" size="lg" busy={busy} disabled={!client || !options.prompt.trim() || (options.execution.kind === 'new-session' && !options.runtime)} onPress={() => void create()} />
      </View>
    </KeyboardViewport>
    <ProjectPickerSheet key={pickerKey} local={local} visible={picking} value={options.folderPath || null} projects={projects ?? []} loading={projects === null && !projectsError} error={projectsError} onPick={path => { edit({ folderPath: path ?? '' }); setPicking(false) }} onClose={() => setPicking(false)} />
  </PageSheet>
}
