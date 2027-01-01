import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Alert, Platform, Pressable, View } from 'react-native'
import { openDeviceSettings } from '../navigation'
import { Text } from '../Text'
import { type } from '../palette'
import { DetentSheet } from '../DetentSheet'
import { Button, Callout, Footnote, Group, Icon, InlineError, Segmented, Spinner, useColors } from '../kit'
import { Glyph } from './glyphs'
import { EffortSlider } from './EffortSlider'
import type { ApiClient } from '../../core/client'
import { phoneId } from '../../core/localRuntime'
import { projectKey } from '../../core/newTask'
import type { ClientMessage, PermissionMode, RuntimeConfig } from '../../core/types'
import type { AntigravityView } from '../../core/chatRuntime'
import { currentModelEfforts, effortUnavailableReason, preserveRuntimeProvider } from '../../core/runtimeCatalog'
import { modes, profileDescription, profileName } from '../modes'
import { RuntimeSheet, useRuntimeChoice, type Model } from '../RuntimePicker'
import {
  effortSegments,
  effortToCommit,
  modeChange,
  modeConfirmation,
  modelRowLabel,
  runSheetReasons,
  type RunProfile,
} from './runLogic'

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  const colors = useColors()
  return (
    <View>
      <Text
        accessibilityRole="header"
        style={{ paddingTop: 14, paddingBottom: 6, paddingHorizontal: 4, ...type.section, color: colors.ink2 }}
      >
        {title}
      </Text>
      {children}
    </View>
  )
}

function Tag({ text, tone }: { text: string; tone: 'attn' | 'err' }) {
  const colors = useColors()
  return (
    <View style={{ borderRadius: 6, paddingHorizontal: 6, paddingVertical: 1, backgroundColor: tone === 'err' ? colors.errSoft : colors.attnSoft }}>
      <Text style={{ ...type.caption, fontWeight: '600', color: tone === 'err' ? colors.err : colors.attn }}>{text}</Text>
    </View>
  )
}

function ModeRow({ id, title, description, selected, disabled, onPress }: {
  id?: PermissionMode
  title: string
  description: string
  selected: boolean
  disabled?: string
  onPress(): void
}) {
  const colors = useColors()
  const danger = id === 'bypassPermissions'
  const tint = danger ? colors.err : colors.run
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={`${title}${id === 'auto' ? '，需同意' : danger ? '，有风险' : ''}，${disabled ?? description}`}
      accessibilityState={{ checked: selected, disabled: !!disabled }}
      aria-checked={selected}
      disabled={!!disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 54,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 14,
        paddingVertical: 6,
        opacity: disabled ? 0.45 : 1,
        backgroundColor: pressed ? colors.fill : 'transparent',
      })}
    >
      <View
        style={{
          width: 22,
          height: 22,
          borderRadius: 11,
          backgroundColor: selected ? tint : 'transparent',
          boxShadow: selected ? undefined : `inset 0 0 0 1.5px ${danger ? `${colors.err}8C` : colors.chevron}`,
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        {selected ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: '#FFFFFF' }} /> : null}
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
          {danger ? <Glyph name="shield-alert" size={16} color={colors.err} strokeWidth={2} /> : null}
          <Text style={{ ...type.body, fontWeight: '500', color: danger ? colors.err : colors.ink }}>{title}</Text>
          {id === 'auto' ? <Tag text="需同意" tone="attn" /> : null}
          {danger ? <Tag text="有风险" tone="err" /> : null}
        </View>
        {disabled || description ? <Text numberOfLines={1} style={{ ...type.meta, color: colors.ink3 }}>{disabled ?? description}</Text> : null}
      </View>
    </Pressable>
  )
}

function useModeConfirmation({ owner, visible, mode, workDir, blocked, local, onMode }: {
  owner: ApiClient | AntigravityView['configuration'] | null
  visible: boolean
  mode?: PermissionMode
  workDir?: string
  blocked?: string
  local?: boolean
  onMode(value: PermissionMode): void
}) {
  // 确认仅对打开弹框时的连接、目录和本次可选状态有效，同一目标仍用最新回调。
  const directory = projectKey(workDir?.trim() ?? '')
  const selection = useMemo(
    () => ({ owner, directory, visible, mode, blocked }),
    [owner, directory, visible, mode, blocked]
  )
  const latest = useRef<{ selection: typeof selection; onMode: typeof onMode } | null>(null)
  const pending = useRef<symbol | null>(null)
  const [webPrompt, setWebPrompt] = useState<{
    selection: typeof selection
    copy: ReturnType<typeof modeConfirmation>
    finish(confirmed: boolean): void
  }>()
  useLayoutEffect(() => {
    if (!selection.visible || selection.blocked) return
    latest.current = { selection, onMode }
    return () => { latest.current = null }
  }, [selection, onMode])
  function cancel() {
    pending.current = null
    if (Platform.OS === 'web') setWebPrompt(undefined)
  }
  function chooseMode(next: PermissionMode) {
    if (latest.current?.selection !== selection) return
    pending.current = null
    const change = modeChange(next, mode)
    if (change === 'apply') latest.current.onMode(next)
    if (change !== 'confirm' || !owner) return
    const copy = modeConfirmation(next === 'auto' ? 'auto' : 'bypassPermissions', workDir, local)
    const prompt = Symbol(next)
    pending.current = prompt
    const finish = (confirmed: boolean) => {
      if (pending.current !== prompt || latest.current?.selection !== selection) return
      pending.current = null
      if (Platform.OS === 'web') setWebPrompt(undefined)
      if (confirmed) latest.current.onMode(next)
    }
    // react-native-web 的 Alert.alert 是空实现。会话和新任务共用同一确认。
    if (Platform.OS === 'web') {
      setWebPrompt({ selection, copy, finish })
      return
    }
    Alert.alert(copy.title, copy.message, [
      { text: '取消', style: 'cancel', onPress: () => finish(false) },
      { text: copy.confirm, style: copy.destructive ? 'destructive' : 'default', onPress: () => finish(true) },
    ])
  }
  function isCurrent() {
    return latest.current?.selection === selection
  }
  const prompt = webPrompt?.selection === selection ? webPrompt : undefined
  const sheet = prompt && (
    <DetentSheet visible={visible} onClose={() => prompt.finish(false)} title={prompt.copy.title} initialDetent="full">
      <Callout>{prompt.copy.message}</Callout>
      <Button title={prompt.copy.confirm} size="lg" variant={prompt.copy.destructive ? 'destructive' : 'primary'}
        onPress={() => prompt.finish(true)} />
      <Button title="取消" size="lg" variant="secondary" onPress={() => prompt.finish(false)} />
    </DetentSheet>
  )
  return { chooseMode, isCurrent, cancel, sheet }
}

type RuntimeChange = Extract<ClientMessage, { type: 'set_permission_mode' | 'set_antigravity_config' }>

export function AntigravitySheet({ visible, onClose, view, model, mode, workDir, blocked, error, onChange }: {
  visible: boolean
  onClose(): void
  view: AntigravityView
  model?: string
  mode?: PermissionMode
  workDir?: string
  blocked?: string
  error?: string
  onChange(message: RuntimeChange): void
}) {
  const config = view.configuration
  const reason = blocked || (!view.canConfigure ? '请在电脑上更改' : undefined)
  const { chooseMode, isCurrent, cancel, sheet } = useModeConfirmation({
    owner: config, visible, mode, workDir, blocked: reason,
    onMode(next) {
      if (config?.permissionModes.some(mode => mode === next)) onChange({ type: 'set_permission_mode', mode: next })
    },
  })
  function close() {
    cancel()
    onClose()
  }
  if (sheet) return sheet
  return (
    <DetentSheet visible={visible} onClose={close} title="Antigravity" initialDetent="full"
      footer={<Button title="完成" size="lg" onPress={close} />}>
      {view.state === 'resume' ? <Callout>请在电脑上恢复这个会话。</Callout> : null}
      {view.configStatus === 'deferred' ? <Callout>本轮结束后应用新配置。</Callout> : null}
      {view.configStatus === 'failed' ? <Callout tone="error">电脑未能应用配置，请核对当前选项。</Callout> : null}
      {error ? <InlineError text={error} /> : null}
      {(['model', 'effort'] as const).map(key => {
        const choice = config?.[key]
        const value = choice?.current ?? (key === 'model' ? model : undefined)
        if (!value) return null
        const label = key === 'model' ? '模型' : '思考强度'
        const options = view.canConfigure ? choice?.options ?? [] : []
        return (
          <Section key={key} title={label}>
            <View accessibilityRole="radiogroup" accessibilityLabel={label}>
              {!options.some(option => option.value === value) ? (
                <Footnote>{choice?.options.find(option => option.value === value)?.name ?? value}</Footnote>
              ) : null}
              {options.map(option => (
                <ModeRow key={option.value} title={option.name} description={option.description ?? ''}
                  selected={option.value === value} disabled={reason}
                  onPress={() => {
                    if (isCurrent() && config && option.value !== value)
                      onChange({ type: 'set_antigravity_config', key, value: option.value, revision: config.revision })
                  }} />
              ))}
            </View>
          </Section>
        )
      })}
      {mode || config?.permissionModes.length ? (
        <Section title="权限">
          {modes.filter(item => item.id === mode || (view.canConfigure &&
            config?.permissionModes.some(value => value === item.id))).map(item => (
            <ModeRow key={item.id} {...item} selected={item.id === mode} disabled={reason} onPress={() => chooseMode(item.id)} />
          ))}
        </Section>
      ) : null}
      {reason ? <Footnote>{reason}</Footnote> : null}
    </DetentSheet>
  )
}

/**
 * 怎么跑：权限、模型、思考强度放在同一张底单里（Agent 团队和操作电脑在「＋」里，和桌面端一致）。
 * 受控组件——真正改会话设置的是页面传进来的回调，这里只负责呈现和转发。
 */
export function RunSheet({
  visible,
  onClose,
  client,
  mode,
  onMode,
  runtime,
  ordinaryProvider,
  editRevision,
  refreshEpoch,
  onRuntimeInvalid,
  onRuntime,
  lean,
  disabled,
  warning,
  error,
  profile,
  workDir,
}: {
  visible: boolean
  onClose(): void
  client: ApiClient | null
  mode?: PermissionMode
  onMode(mode: PermissionMode): void
  runtime?: RuntimeConfig
  ordinaryProvider?: boolean
  editRevision?: string
  refreshEpoch?: number
  onRuntimeInvalid?(): void
  onRuntime(value: RuntimeConfig, model?: Model, ordinaryProvider?: boolean, editRevision?: string): void
  lean: boolean
  /** 各项现在不能改的原因；有值就置灰并显示这段文字。 */
  disabled?: { mode?: string; runtime?: string }
  /** 例如换模型会停掉后台任务。 */
  warning?: string
  error?: string
  /** 新任务页专有：运行档位（完整工具 / 轻量）。 */
  profile?: RunProfile
  /** 切到全权限时确认框里写明的目录。 */
  workDir?: string
}) {
  const colors = useColors()
  const local = client?.host?.id === phoneId
  const reasons = runSheetReasons({ lean, teams: 'on', disabled })
  // 每次打开都重读电脑上的来源和设置，丢掉上一次没保存的选择。
  const opening = useMemo(() => ({ visible, client, refreshEpoch }), [visible, client, refreshEpoch])
  const [shown, setShown] = useState(opening)
  const [epoch, setEpoch] = useState(0)
  // 旧手势不能把一次选择交给换过的连接、模型或重新解锁的底单。
  const source = useMemo(
    () => ({ opening, providerId: runtime?.providerId, modelId: runtime?.modelId, ordinaryProvider, editRevision, blocked: reasons.runtime }),
    [opening, runtime?.providerId, runtime?.modelId, ordinaryProvider, editRevision, reasons.runtime]
  )
  const [picker, setPicker] = useState<{ source: typeof source }>()
  const openSheet = useRef<{
    opening: typeof opening
    source?: typeof source
    invalid?: typeof source
    picker?: typeof picker
    submitEffort?: () => void
  } | null>(null)
  // 滑动中的思考强度只记在这里，关掉底单时才提交（见 effortToCommit）。
  const [draft, setEffortDraft] = useState<{ source: typeof source; value: string }>()
  if (shown !== opening) {
    setShown(opening)
    if (visible) {
      setEpoch(epoch + 1)
      setEffortDraft(undefined)
    }
  }
  const { chooseMode, cancel, sheet } = useModeConfirmation({
    owner: client, visible, mode, workDir, blocked: reasons.mode, local, onMode,
  })
  const effortDraft = draft?.source === source ? draft.value : undefined
  // 这里只用它查当前供应商和模型的能力；不带强度，改强度时不会重读整个目录、让滑块闪成转圈。
  const choice = useRuntimeChoice({
    client,
    initial: runtime ? { providerId: runtime.providerId, modelId: runtime.modelId } : undefined,
    editRevision,
    active: visible,
    epoch,
  })
  // 重读目录只核对旧选择，只有点选模型才能换用新的修订号。
  const listed = choice.source?.id === runtime?.providerId ? choice.source : undefined
  const selectedOrdinary = ordinaryProvider ?? listed?.ordinaryProvider
  const protectedSelection = runtime && preserveRuntimeProvider(runtime.providerId, selectedOrdinary)
  const changedKind = ordinaryProvider !== undefined && listed?.ordinaryProvider !== undefined &&
    ordinaryProvider !== listed.ordinaryProvider
  const changedRevision = (protectedSelection || editRevision !== undefined) && listed?.editRevision !== editRevision
  const unavailable = protectedSelection && (!listed || listed.auth === 'missing' ||
    (choice.catalogReady && !choice.models.some(model => model.id === runtime.modelId)))
  const stale = !!(runtime && choice.directory && (changedKind || changedRevision || unavailable))
  const blockEffort = stale || (protectedSelection && (!choice.catalogReady || choice.source?.auth !== 'ready'))
  useLayoutEffect(() => {
    if (!opening.visible) return
    openSheet.current = { opening }
    return () => { openSheet.current = null }
  }, [opening])
  useLayoutEffect(() => {
    const current = openSheet.current
    if (!current) return
    current.source = source
    // 抓手可能仍持有上一帧的关闭回调。提交时只取最新可用的配置。
    const next = !blockEffort && effortToCommit({ runtime, draft: effortDraft, blocked: source.blocked })
    current.submitEffort = next ? () => onRuntime(next, undefined, selectedOrdinary, editRevision) : undefined
    if (stale && current.invalid !== source && onRuntimeInvalid) {
      current.invalid = source
      onRuntimeInvalid()
    }
  })
  function closePicker() {
    const current = openSheet.current
    if (current?.source !== source || picker?.source !== source || current.picker !== picker) return false
    current.picker = undefined
    current.submitEffort = undefined
    setPicker(undefined)
    setEpoch(value => value + 1)
    return true
  }
  function close() {
    // 完成按钮和系统返回可能先后触发，只消费本次打开的草稿一次。
    const current = openSheet.current
    if (current?.opening !== opening) return
    openSheet.current = null
    cancel()
    current.submitEffort?.()
    onClose()
  }
  // 旧主机的普通来源仍可使用通用强度档位。
  const current =
    runtime && (choice.catalogReady || choice.error) ? currentModelEfforts(choice.models, runtime.modelId) : undefined
  const efforts = effortSegments({
    canSetEffort: choice.canSetEffort,
    authReady: !blockEffort && choice.source?.auth === 'ready',
    efforts: current?.efforts,
  })
  const effortWaiting =
    !!runtime && (choice.loading || (!choice.catalogReady && !choice.error && choice.source?.auth === 'ready'))
  const effortValue = runtime?.effortLevel ?? current?.defaultEffort
  const needsProvider = local && choice.directory?.sources.length === 0
  const modelLabel = needsProvider ? '添加服务商' : modelRowLabel({
    source: choice.source?.name,
    model: choice.model?.name ?? runtime?.modelId ?? (local ? '本机默认模型' : undefined),
  })

  if (sheet) return sheet

  return (
    <DetentSheet
      visible={visible}
      onClose={close}
      title="运行方式"
      initialDetent="full"
      footer={<Button title="完成" size="lg" onPress={close} />}
    >
      <Section title="权限">
        <Group accessibilityRole="radiogroup" accessibilityLabel="权限">
          {modes.map((item, index) => (
            <View key={item.id}>
              {index > 0 ? <View style={{ height: 1, backgroundColor: colors.hair, marginLeft: 48 }} /> : null}
              <ModeRow
                id={item.id}
                title={item.title}
                description={local && item.id === 'auto' ? '按本机的自动审批规则处理' : item.description}
                selected={(mode ?? 'default') === item.id}
                disabled={reasons.mode ?? (item.id === 'plan' ? reasons.plan : undefined)}
                onPress={() => chooseMode(item.id)}
              />
            </View>
          ))}
        </Group>
        {reasons.mode ? <Footnote>{reasons.mode}</Footnote> : null}
      </Section>

      <Section title="模型">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`模型：${modelLabel}`}
          accessibilityState={{ disabled: !!reasons.runtime || !client }}
          disabled={!!reasons.runtime || !client}
          onPress={() => {
            if (openSheet.current?.source !== source || reasons.runtime || !client) return
            if (needsProvider) {
              onClose()
              openDeviceSettings(phoneId, 'providers')
            } else {
              const next = { source }
              openSheet.current.picker = next
              setPicker(next)
            }
          }}
          style={({ pressed }) => ({
            height: 52,
            borderRadius: 16,
            backgroundColor: colors.card,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 12,
            paddingHorizontal: 14,
            opacity: reasons.runtime || !client ? 0.5 : pressed ? 0.7 : 1,
          })}
        >
          <Icon name="cpu" size={20} color={colors.ink2} />
          <Text numberOfLines={1} style={{ flex: 1, fontSize: 16, color: colors.ink }}>
            {modelLabel}
          </Text>
          <Icon name="chevron-right" size={16} color={colors.chevron} strokeWidth={2.2} />
        </Pressable>
        {reasons.runtime ? <Footnote>{reasons.runtime}</Footnote> : null}
        {warning ? <Callout style={{ marginTop: 8 }}>{warning}</Callout> : null}
      </Section>

      <Section title="思考强度">
        {stale ? (
          <Footnote>服务商或模型已变更，请重新选择模型。</Footnote>
        ) : efforts.length ? (
          <EffortSlider
            label="思考强度"
            disabled={!!reasons.runtime}
            options={efforts}
            value={effortDraft ?? effortValue ?? ''}
            onChange={(value) => {
              if (openSheet.current?.source !== source || reasons.runtime) return
              if (efforts.some((option) => option.value === value)) setEffortDraft({ source, value })
            }}
          />
        ) : effortWaiting ? (
          <View style={{ height: 44, alignItems: 'center', justifyContent: 'center' }}>
            <Spinner size={18} />
          </View>
        ) : (
          <Footnote style={{ paddingTop: 0 }}>
            {!runtime ? '先选定模型，再调思考强度。' : effortUnavailableReason(choice)}
          </Footnote>
        )}
      </Section>

      {profile ? (
        <Section title="运行档位">
          <Segmented
            label="运行档位"
            height={44}
            disabled={!!profile.disabled}
            options={[
              { label: profileName('standard'), value: 'standard' as const },
              { label: profileName('lean'), value: 'lean' as const },
            ]}
            value={profile.value}
            onChange={profile.onChange}
          />
          <Footnote>{profile.disabled ?? profileDescription(profile.value)}</Footnote>
        </Section>
      ) : null}

      <InlineError text={error} />

      <RuntimeSheet
        visible={picker?.source === source}
        onClose={closePicker}
        client={client}
        initial={runtime}
        editRevision={editRevision}
        refreshKey={refreshEpoch}
        warning={warning}
        onApply={(value, model, ordinary, revision?: string) => {
          if (!closePicker()) return
          // 换了模型就以新模型的强度为准，之前滑的草稿作废。
          setEffortDraft(undefined)
          onRuntime(value, model, ordinary, revision)
        }}
      />
    </DetentSheet>
  )
}
