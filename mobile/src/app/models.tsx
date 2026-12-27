import { Fragment, useRef, useState } from 'react'
import { ScrollView, View } from 'react-native'
import { useLocalSearchParams } from 'expo-router'
import { useApp, useConnection } from '../state/AppContext'
import { ApiError, type ApiClient } from '../core/client'
import { phoneId } from '../core/localRuntime'
import {
  effortUnavailableReason,
  savePhoneModel,
  saveRuntimeDefaults,
  type LocalModel,
  type Provider,
} from '../core/runtimeCatalog'
import { KeyboardViewport } from '../ui/KeyboardViewport'
import { useRuntimeChoice } from '../ui/RuntimePicker'
import { effortSegments } from '../ui/compose/runLogic'
import { ChoiceRow } from '../ui/newtask/ChoiceRow'
import { EffortTrack } from '../ui/computer/EffortTrack'
import { ModelOption, SettingRow, ErrorCallout } from '../ui/computer/parts'
import { effortIndex, modelRow, providerSummary } from '../ui/computer/computerModel'
import { Text } from '../ui/Text'
import {
  BottomBar,
  Button,
  Callout,
  FieldRow,
  Footnote,
  Group,
  Loading,
  NavBar,
  ScreenView,
  SectionHeader,
  Segmented,
  Separator,
  Sheet,
  useColors,
} from '../ui/kit'
import { errorText } from '../ui/theme'

export default function Models() {
  const { host: id } = useLocalSearchParams<{ host?: string }>()
  const { host, client, error } = useConnection(id)
  const { phoneInstance, ready } = useApp()
  return (
    <ScreenView>
      <NavBar floating title="模型配置" subtitle={host?.name} />
      {client ? (
        <DefaultPicker key={host?.id === phoneId ? phoneInstance : host?.id} client={client} />
      ) : error || (ready && !host) ? (
        <ErrorCallout text={error || '设备已断开，请返回工作区重新选择。'} />
      ) : <Loading />}
    </ScreenView>
  )
}

function DefaultPicker({ client }: { client: ApiClient }) {
  const colors = useColors()
  const choice = useRuntimeChoice({ client, defaultScope: true })
  const local = client.host.id === phoneId
  const [editing, setEditing] = useState<'new' | Provider>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const saving = useRef(false)
  const selected = choice.directory?.providers.find(item => item.id === choice.providerId)
  const first = local && choice.directory?.providers.length === 0
  const [providerOpen, setProviderOpen] = useState(false)

  function edit(provider?: Provider) {
    setStatus('')
    setError('')
    setEditing(provider ?? 'new')
  }

  async function save(write: () => Promise<void>) {
    if (saving.current) return
    saving.current = true
    setBusy(true)
    setError('')
    setStatus('')
    try {
      await write()
      setStatus('已保存' + client.host.name + '的默认模型。')
      setEditing(undefined)
      choice.reload()
    } catch (e) {
      if (e instanceof ApiError) {
        // A lost response can follow a successful create. Reload before another write.
        setEditing(undefined)
        choice.reload()
        setError(errorText(e) + '。请核对已保存的设置。')
      } else setError(errorText(e))
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  const sources = choice.directory?.sources ?? []
  const provider = providerSummary(sources, choice.providerId)
  const authReady = choice.source?.auth === 'ready'
  const supported = choice.model?.supportedReasoningEfforts ?? []
  const segments = choice.model
    ? effortSegments({ canSetEffort: choice.canSetEffort, authReady, efforts: supported })
    : []
  const defaultEffort = choice.model?.defaultReasoningEffort
  const at = effortIndex(
    segments.map((item) => item.value),
    choice.effort,
    defaultEffort
  )
  const banner = (
    <>
      <ErrorCallout text={error} style={{ marginTop: 8 }} />
      <ErrorCallout text={choice.error} onRetry={choice.directory ? choice.recheck : choice.reload} style={{ marginTop: 8 }} />
      {status ? <Callout tone="info" icon="circle-check" style={{ marginTop: 8 }}>{status}</Callout> : null}
    </>
  )
  if (!choice.directory) return choice.loading ? <Loading /> : banner
  if (local && (first || editing)) {
    const existing = editing === 'new' ? undefined : editing
    return (
      <KeyboardViewport style={{ flex: 1 }}>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, gap: 12 }}>
          {banner}
          <ProviderFields
            selected={existing}
            busy={busy}
            onSave={form => void save(() => savePhoneModel(client, form, existing))}
          />
          {!first && <Button title="取消" variant="plain" disabled={busy} onPress={() => {
            setEditing(undefined)
            setError('')
          }} />}
        </ScrollView>
      </KeyboardViewport>
    )
  }
  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        style={{ flex: 1 }}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 24 }}
      >
        {banner}
        <SectionHeader
          title="服务商"
          style={{ paddingTop: 22 }}
          action={!local && !busy ? { label: '重新读取', onPress: choice.recheck } : undefined}
        />
        <Group>
          <SettingRow
            title={provider.name || '选择服务商'}
            value={provider.others}
            valueSize={14}
            titleGrow
            disabled={busy || !sources.length}
            onPress={() => setProviderOpen(true)}
            label={['服务商', provider.name || '请选择', provider.others].filter(Boolean).join('，')}
          />
          {local && (
            <View style={{ flexDirection: 'row', justifyContent: 'space-evenly' }}>
              {selected && <Button title="编辑服务商" variant="plain" disabled={busy} onPress={() => edit(selected)} />}
              <Button title="添加服务商" variant="plain" disabled={busy} onPress={() => edit()} />
            </View>
          )}
        </Group>

        <SectionHeader title="模型" style={{ paddingTop: 20 }} />
        {!authReady ? (
          <Callout>
            {choice.source?.auth === 'missing'
              ? '请先在电脑上登录或配置此供应商，再重新读取。'
              : choice.source?.auth === 'error'
                ? '尚未确认此供应商的授权状态，请重新读取后再选模型。'
                : '当前供应商已不可用，请重新选择。'}
          </Callout>
        ) : !choice.catalogReady && !choice.error ? (
          <Loading />
        ) : choice.models.length ? (
          <Group>
            <View accessibilityRole="radiogroup" accessibilityLabel="模型">
              {choice.models.map((model, index) => {
                const row = modelRow(model, model.description)
                const selected = model.id === choice.modelId
                return (
                  <Fragment key={model.id}>
                    {index > 0 && <Separator inset={48} />}
                    <ModelOption
                      title={row.title}
                      detail={row.detail}
                      mono={row.mono}
                      selected={selected}
                      disabled={busy}
                      label={[row.title, row.detail, selected ? '已选中' : '']
                        .filter(Boolean)
                        .join('，')}
                      onPress={() => choice.selectModel(model.id)}
                    />
                  </Fragment>
                )
              })}
            </View>
          </Group>
        ) : choice.catalogReady ? (
          <Callout>这个供应商没有可用模型。</Callout>
        ) : null}

        <SectionHeader title="思考强度" style={{ paddingTop: 20 }} />
        {!choice.model ? (
          <Text style={{ paddingHorizontal: 4, fontSize: 14, lineHeight: 20, color: colors.ink3 }}>
            选好模型后可以调整。
          </Text>
        ) : segments.length ? (
          <EffortTrack
            label="思考强度"
            options={segments}
            value={at >= 0 ? (segments[at]?.value ?? '') : ''}
            disabled={busy}
            onChange={choice.setEffort}
          />
        ) : (
          <Callout>{effortUnavailableReason(choice)}</Callout>
        )}

        <Footnote style={{ paddingTop: 14 }}>只影响之后新建的任务，已经在跑的不变。</Footnote>
      </ScrollView>
      <BottomBar>
        <Button
          title="保存"
          size="lg"
          busy={busy}
          disabled={!choice.selection}
          onPress={() => {
            const config = choice.selection
            if (config) void save(() => saveRuntimeDefaults(client, config))
          }}
        />
      </BottomBar>
      <Sheet visible={providerOpen} onClose={() => setProviderOpen(false)} title="服务商">
        <Group>
          {sources.map((source, index) => (
            <Fragment key={source.id ?? 'claude-official'}>
              {index > 0 && <Separator />}
              <ChoiceRow
                title={source.name}
                selected={source.id === choice.providerId}
                detail={
                  source.auth === 'missing'
                    ? '尚未登录'
                    : source.auth === 'error'
                      ? '授权状态待确认'
                      : undefined
                }
                disabled={busy}
                onPress={() => {
                  choice.selectProvider(source.id)
                  setProviderOpen(false)
                }}
              />
            </Fragment>
          ))}
        </Group>
      </Sheet>
    </View>
  )
}

function ProviderFields({ selected, busy, onSave }: {
  selected?: Provider
  busy: boolean
  onSave(value: LocalModel): void
}) {
  const [form, setForm] = useState<LocalModel>(() => ({
    baseUrl: selected?.baseUrl ?? '',
    apiFormat: (selected?.apiFormat ?? 'openai_chat') as LocalModel['apiFormat'],
    model: selected?.models.main ?? '',
    apiKey: '',
  }))
  return (
    <>
      <SectionHeader title={selected ? '编辑服务商' : '添加服务商'} />
      <Segmented<LocalModel['apiFormat']>
        label="接口协议"
        value={form.apiFormat}
        options={[
          { label: 'OpenAI Chat', value: 'openai_chat' },
          { label: 'Responses', value: 'openai_responses' },
          { label: 'Anthropic', value: 'anthropic' },
        ]}
        disabled={busy}
        onChange={apiFormat => setForm({ ...form, apiFormat, apiKey: '' })}
      />
      <Group>
        <FieldRow label="服务地址" keyboardType="url" value={form.baseUrl} editable={!busy}
          placeholder={form.apiFormat === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'}
          onChangeText={baseUrl => setForm({ ...form, baseUrl, apiKey: '' })} />
        <Separator />
        <FieldRow label="模型 ID" value={form.model} editable={!busy} placeholder="服务商提供的模型名称"
          onChangeText={model => setForm({ ...form, model })} />
        <Separator />
        <FieldRow label="API 密钥" secureTextEntry autoComplete="off" editable={!busy}
          placeholder={selected?.hasApiKey ? '留空沿用原密钥' : '输入 API Key'}
          value={form.apiKey} onChangeText={apiKey => setForm({ ...form, apiKey })} />
      </Group>
      <Footnote>项目和会话保存在手机上。发送消息时，对话和相关文件内容会发给你配置的模型服务。</Footnote>
      <Button title="保存并使用" size="lg" busy={busy} onPress={() => onSave(form)} />
    </>
  )
}
