import { useState, type PropsWithChildren } from 'react'
import { Alert, Platform, Pressable, ScrollView, View } from 'react-native'
import { router } from 'expo-router'
import { Text } from '../Text'
import { brandCopy } from '../brandCopy'
import { radius, type } from '../palette'
import { useApp } from '../../state/AppContext'
import { isH5 } from '../../state/h5'
import { remoteImNames, type ApiClient } from '../../core/client'
import { formatBytes } from '../../core/changesView'
import { formatDuration } from '../../core/dashboard'
import { phoneId } from '../../core/localRuntime'
import type { Host, PermissionMode } from '../../core/types'
import {
  DangerRowButton,
  Footnote,
  Group,
  Icon,
  InlineError,
  Mono,
  NavBar,
  ScreenView,
  SectionHeader,
  Separator,
  useColors,
} from '../kit'
import { goHome, hasWorkspace, openDeviceSettings, openWorkspaceSettings, openWorkspaceTarget } from '../navigation'
import { errorText } from '../theme'
import { modeName, effortName } from '../modes'
import { StatusDot, useNow } from '../home/parts'
import { useHostCheck } from '../home/useHostCheck'
import { Glyph } from '../compose/glyphs'
import { AutoAnswerSheet } from '../settings/AutoAnswerSheet'
import { autoAnswerValue, nextAutoQuestion } from '../settings/settingsModel'
import { GaugeGlyph, SettingRow } from './parts'
import { PermissionSheet } from './PermissionSheet'
import { useComputerValues, type ComputerKey } from './useComputerValues'
import { useRemoteHostStatus } from './useRemoteHostStatus'
import {
  computerStatus,
  connectionEndpoint,
  connectionMethod,
  defaultsFootnote,
  desktopOnlyText,
  permissionAccess,
  remoteAuthLine,
  removeConfirmText,
} from './computerModel'

type DeviceProps = { host: Host; client: ApiClient | null; error: string }

export function DeviceSettings({
  host,
  client,
  error,
  status,
  pairedOnline,
  children,
}: PropsWithChildren<DeviceProps & { status?: ReturnType<typeof computerStatus>; pairedOnline?: boolean }>) {
  const colors = useColors()
  const local = host.id === phoneId
  const { phoneProject, phoneInstance, registry } = useApp()
  const activeInstance = local && !isH5 && registry.selectedId === phoneId && client?.host.id === phoneId && !error
    ? phoneInstance : undefined
  const { values, patch, runtime, storage, previewStorage } = useComputerValues(client, activeInstance)
  const storageCopy = Platform.OS === 'android' && activeInstance && runtime ? brandCopy().storagePreview : undefined
  const storageSize = (key: 'project' | 'config') => {
    if (typeof storage !== 'object') return
    const size = storage[key]
    return typeof size === 'number' ? formatBytes(size) : storageCopy?.[size]
  }
  const [permissionOpen, setPermissionOpen] = useState(false)
  const [autoOpen, setAutoOpen] = useState(false)

  const access = permissionAccess(host)
  const connected = hasWorkspace(host.id)
  const go = (pathname: '/schedules' | '/activity') => {
    if (pathname === '/schedules' && openWorkspaceTarget(host.id, { type: 'scheduled' })) return
    router.push({ pathname, params: { host: host.id } })
  }
  function openPermission() {
    if (openWorkspaceSettings(host.id, 'general', 'permission')) return
    if (access.editable && values.mode !== undefined) setPermissionOpen(true)
  }
  function openAutoAnswer() {
    if (openWorkspaceSettings(host.id, 'general', 'autoQuestion')) return
    if (values.autoQuestion) setAutoOpen(true)
  }
  // 一项读到就显示值；读失败显示“读取失败”；还没回来显示“读取中…”。
  const shown = (key: ComputerKey, value: string | undefined) =>
    value ?? (values.errors[key] !== undefined ? '读取失败' : '读取中…')
  const firstError = Object.values(values.errors).find(Boolean)
  const permission = shown('mode', values.mode && modeName(values.mode))

  async function savePermission(mode: PermissionMode) {
    if (!client) throw new Error(local ? '正在连接本机' : '正在连接电脑')
    await client.put('/api/permissions/mode', { mode })
    patch({ mode })
  }
  async function saveAutoAnswer(minutes: number) {
    if (!client || !values.autoQuestion) throw new Error('还没读到设置，请稍后再试')
    const autoQuestion = nextAutoQuestion(values.autoQuestion, minutes)
    await client.put('/api/settings/user', { autoQuestion })
    patch({ autoQuestion })
  }

  return (
    <ScreenView>
      <NavBar floating />
      <ScrollView
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 48 }}
        keyboardShouldPersistTaps="handled"
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingTop: 18, paddingHorizontal: 4, paddingBottom: 6 }}>
          <View
            style={{
              width: 52,
              height: 52,
              borderRadius: 14,
              backgroundColor: colors.card,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Icon name={local ? 'smartphone' : 'laptop'} size={28} color={colors.ink} strokeWidth={1.6} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
            <Text
              accessibilityRole="header"
              numberOfLines={1}
              style={{ fontSize: 24, lineHeight: 30, fontWeight: '600', color: colors.ink }}
            >
              {host.name}
            </Text>
            {status && (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                <StatusDot tone={status.tone} size={6} />
                <Text numberOfLines={1} style={{ flexShrink: 1, ...type.meta, color: colors.ink3 }}>
                  {status.text}
                </Text>
              </View>
            )}
          </View>
          {isH5 ? null : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={local ? '切换设备' : '切换电脑'}
              onPress={() => router.push('/hosts')}
              style={({ pressed }) => ({
                height: 34,
                paddingHorizontal: 12,
                borderRadius: 17,
                backgroundColor: colors.fill,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 4,
                opacity: pressed ? 0.6 : 1,
              })}
            >
              <Text style={{ fontSize: 14, fontWeight: '600', color: colors.ink }}>切换</Text>
              <Icon name="chevron-down" size={14} color={colors.ink} strokeWidth={2.4} />
            </Pressable>
          )}
        </View>
        <InlineError text={error || firstError} style={{ marginTop: 8 }} />

        <SectionHeader title="新任务默认" />
        <Group>
          <SettingRow
            icon="cpu"
            title="模型"
            value={shown('model', values.model)}
            onPress={() => openDeviceSettings(host.id, 'providers')}
          />
          <Separator inset={48} />
          <SettingRow
            glyph={<GaugeGlyph color={colors.ink2} />}
            title="思考强度"
            value={shown('effort', values.effort && effortName(values.effort))}
            onPress={() => openDeviceSettings(host.id, 'general', 'effort')}
          />
          <Separator inset={48} />
          <SettingRow
            icon="shield"
            title="权限"
            value={permission}
            disabled={!connected && access.editable && values.mode === undefined}
            onPress={connected || access.editable ? openPermission : undefined}
            label={`权限，${permission}${access.editable ? '' : '，公网连接下只能在电脑上改'}`}
          />
        </Group>
        <Footnote>{defaultsFootnote(host)}</Footnote>
        {pairedOnline && (
          <Footnote>{connected
            ? '点「模型」可添加、编辑或切换服务商，也可更换 API Key。已保存的密钥不会显示。'
            : isH5
              ? '在浏览器中点「模型」，可从电脑已配置的服务商中选择。要添加、编辑服务商或更换 API Key，请在电脑上操作。'
              : '点「模型」可切换电脑上已配置的服务商。要添加、编辑服务商或更换 API Key，请在电脑上操作。'}
          </Footnote>
        )}

        <SectionHeader title="我不在的时候" />
        <Group>
          <SettingRow
            glyph={<Glyph name="bot" color={colors.ink2} />}
            title="提问没人回，AI 代答"
            subtitle="按推荐选项作答，审批永远不代答"
            minHeight={60}
            value={shown(
              'autoQuestion',
              values.autoQuestion && autoAnswerValue(values.autoQuestion)
            )}
            disabled={!connected && !values.autoQuestion}
            onPress={openAutoAnswer}
          />
        </Group>

        <SectionHeader title="运行情况" />
        <Group>
          <SettingRow
            icon="clock"
            title="定时任务"
            value={shown('schedules', values.schedules)}
            onPress={() => go('/schedules')}
          />
          <Separator inset={48} />
          <SettingRow
            icon="activity"
            title="后台活动"
            value={shown('activity', values.activity)}
            onPress={() => go('/activity')}
          />
        </Group>

        {activeInstance && (
          <>
            <SectionHeader title="本机核心" />
            <Group>
              <SettingRow
                title="运行状态"
                value={runtime === undefined ? '核实中…' : runtime ? '运行中' : '无法核实'}
              />
              {runtime && (
                <>
                  <Separator />
                  <SettingRow title="核心版本" value={runtime.version ?? '无法核实'} />
                  <Separator />
                  <SettingRow
                    title="已运行"
                    value={runtime.uptime === undefined ? '未提供' : formatDuration(runtime.uptime / 1000)}
                  />
                  <Separator />
                  <SettingRow title="进程内存（RSS）" value={formatBytes(runtime.rssBytes) || '未提供'} />
                </>
              )}
            </Group>
          </>
        )}
        {local && phoneProject && (
          <>
            <SectionHeader title={storageCopy?.title ?? '本机项目目录'} />
            <Group>
              {storageCopy && <SettingRow title={storageCopy.projects} value={storageSize('project')} />}
              <Mono selectable style={{ padding: 14, fontSize: 14, lineHeight: 20, color: colors.ink2 }}>
                {phoneProject}
              </Mono>
              {storageCopy && typeof storage === 'object' && (
                <>
                  <Separator />
                  <SettingRow title={storageCopy.data} value={storageSize('config')} />
                  {storage.config !== 'unavailable' && phoneProject.endsWith('/project') && (
                    <Mono selectable style={{ padding: 14, fontSize: 14, lineHeight: 20, color: colors.ink2 }}>
                      {phoneProject.slice(0, -'project'.length) + '.claude'}
                    </Mono>
                  )}
                </>
              )}
              {storageCopy && (
                <>
                  <Separator />
                  <SettingRow
                    title={storage === 'loading' ? storageCopy.loading : storageCopy.preview}
                    disabled={storage === 'loading'}
                    onPress={previewStorage}
                  />
                </>
              )}
            </Group>
            {storageCopy && (
              <>
                {storage === 'failed' && <InlineError text={storageCopy.failed} style={{ marginTop: 8 }} />}
                {storage === 'unsupported' && <Footnote>{storageCopy.unsupported}</Footnote>}
                <Footnote>{storageCopy.note}</Footnote>
              </>
            )}
          </>
        )}
        {children}
      </ScrollView>
      <PermissionSheet
        visible={permissionOpen}
        local={local}
        current={values.mode ?? ''}
        onClose={() => setPermissionOpen(false)}
        onSelect={savePermission}
      />
      {values.autoQuestion && (
        <AutoAnswerSheet
          visible={autoOpen}
          hostName={host.name}
          current={values.autoQuestion}
          onClose={() => setAutoOpen(false)}
          onSelect={saveAutoAnswer}
        />
      )}
    </ScreenView>
  )
}

export function PairedComputer(props: DeviceProps) {
  const { host, client } = props
  const colors = useColors()
  const { remove, registry, addressRecovery } = useApp()
  const check = useHostCheck(host)
  const now = useNow(60000)
  const { address, hostname, suffix } = connectionEndpoint(host)
  const showAddress = !!suffix || registry.hosts?.some(other => other.id !== host.id && other.name === host.name)
  const addressStyle = { fontSize: 14, color: colors.ink3 }
  const [removing, setRemoving] = useState(false)
  const [removeError, setRemoveError] = useState('')
  const recovery = addressRecovery?.get(host.id)?.status
  const selected = registry.selectedId === host.id && registry.hosts?.includes(host)
  const remoteClient = selected && !isH5 && Platform.OS !== 'web' && !removing && !props.error &&
    recovery !== 'checking' && recovery !== 'repair' && check.state !== 'unauthorized' &&
    host.auth === 'remote' && !host.page && client?.host.auth === 'remote' && !client.host.page &&
    client.host.id === host.id && client.host.url === host.url
    ? client : null
  const remote = useRemoteHostStatus(remoteClient, check, now)
  const authLine = remoteClient && remote.expired ? '已失效' : remoteAuthLine(host, check)

  function removeHost() {
    if (removing) return
    const text = removeConfirmText(host)
    let active = true
    Alert.alert(text.title, text.message, [
      { text: '取消', style: 'cancel', onPress: () => { active = false } },
      {
        text: '移除连接',
        style: 'destructive',
        onPress: () => {
          if (!active) return
          active = false
          remote.cancel()
          setRemoving(true)
          setRemoveError('')
          remove(host.id)
            .then(() => goHome())
            .catch((e) => setRemoveError(errorText(e)))
            .finally(() => setRemoving(false))
        },
      },
    ])
  }

  return (
    <DeviceSettings {...props} status={computerStatus(host, check, now)}
      pairedOnline={check.state === 'online' && !!props.client && !props.error}>
      <SectionHeader title="连接" />
      <Group>
        <SettingRow title="方式" value={connectionMethod(host)} />
        <Separator />
        <SettingRow
          title="地址"
          mono
          value={suffix ? (
            <View
              accessible
              accessibilityLabel={address}
              style={{ flexDirection: 'row', maxWidth: '100%', alignItems: 'flex-end' }}
            >
              <Mono style={{ ...addressStyle, minWidth: 0, flexShrink: 1, textAlign: 'right' }}>
                {hostname}
              </Mono>
              <Mono style={addressStyle}>{suffix}</Mono>
            </View>
          ) : address}
        />
        {authLine ? (
          <>
            <Separator />
            <SettingRow title="公网授权" value={authLine} />
          </>
        ) : null}
      </Group>

      {remoteClient && check.state === 'online' && (
        <>
          <SectionHeader title="IM 与扩展同步" />
          <Group>
            <SettingRow
              title={remote.status ? '刷新授权状态' : '查看授权状态'}
              label={remote.status ? '刷新授权状态' : '查看授权状态，会在电脑上登记此手机'}
              value={remote.loading ? '核验中…' : undefined}
              disabled={remote.loading || remote.expired}
              onPress={remote.refresh}
            />
            {remote.status && (
              <>
                <Separator />
                <SettingRow title="IM" value={remote.status.im ? '可用' : '当前不可用'} />
                {remote.status.im && (
                  <>
                    <Separator />
                    <SettingRow
                      title="运行中的渠道"
                      value={remote.status.running.length ? (
                        <Text style={{ ...type.sub, textAlign: 'right', color: colors.ink3 }}>
                          {remote.status.running.map(id => remoteImNames[id]).join('、')}
                        </Text>
                      ) : '暂无运行中的渠道'}
                    />
                  </>
                )}
                <Separator />
                <SettingRow title="扩展同步" value={remote.status.extensions ? '可用' : '当前不可用'} />
              </>
            )}
          </Group>
          <InlineError text={remote.error} style={{ marginTop: 8 }} />
          <Footnote>
            {remote.status ? '显示上次核验结果。' : '点击查看会在电脑上登记此手机。'}
            返回本页或回到前台时会重新核验。请在电脑上授权或撤销。
          </Footnote>
        </>
      )}

      <SectionHeader title="只能在电脑上改" />
      <Group>
        <View
          style={{
            minHeight: 72,
            flexDirection: 'row',
            alignItems: 'flex-start',
            gap: 12,
            paddingHorizontal: 14,
            paddingVertical: 14,
          }}
        >
          <View style={{ marginTop: 1 }}>
            <Glyph name="monitor" color={colors.ink2} />
          </View>
          <Text style={{ flex: 1, ...type.sub, color: colors.ink2 }}>
            {desktopOnlyText}
          </Text>
        </View>
      </Group>

      {isH5 ? null : (
        <>
          <DangerRowButton
            title="从这台手机移除"
            accessibilityLabel={`从这台手机移除 ${host.name}${showAddress ? `，${address}` : ''}`}
            disabled={removing}
            onPress={removeHost}
            style={{ marginTop: 28, minHeight: 52, borderRadius: radius.group }}
          />
          <InlineError text={removeError} style={{ marginTop: 8 }} />
          <Footnote>只删掉手机上的连接，电脑上的会话都还在。</Footnote>
        </>
      )}
    </DeviceSettings>
  )
}
