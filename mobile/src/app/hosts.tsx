import { Fragment, useMemo, useRef, useState } from 'react'
import { Alert, Animated, PanResponder, Pressable, RefreshControl, ScrollView, View } from 'react-native'
import { Redirect, router } from 'expo-router'
import { Text } from '../ui/Text'
import { type } from '../ui/palette'
import { useApp } from '../state/AppContext'
import { phoneId } from '../core/localRuntime'
import type { Host } from '../core/types'
import {
  EmptyState,
  Footnote,
  Group,
  Icon,
  InlineError,
  ListRow,
  Mono,
  NavBar,
  ScreenView,
  Separator,
  Spinner,
  useColors,
} from '../ui/kit'
import { goHome } from '../ui/navigation'
import { deviceRecoveryError, deviceWriteError } from '../ui/brandCopy'
import { ConnectionDiagnostics, PhoneConnectionDiagnostics } from '../ui/computer/ConnectionDiagnostics'
import { hostCheckBadge, hostCheckLine } from '../ui/home/homeModel'
import { StatusDot, useNow, useToneColor } from '../ui/home/parts'
import { connectionAddress, removeConfirmText } from '../ui/computer/computerModel'
import { useHostCheck } from '../ui/home/useHostCheck'
import { isH5 } from '../state/h5'
import { PRODUCT_NAME } from '../config/productIdentity.generated'

const actionWidth = 84

function HostRow({
  host,
  current,
  disabled,
  refresh,
  onSelect,
  onRemove,
}: {
  host: Host
  current: boolean
  disabled: boolean
  refresh: number
  onSelect(): void
  onRemove(): void
}) {
  const colors = useColors()
  const toneColor = useToneColor()
  const check = useHostCheck(host, refresh)
  const now = useNow(60000)
  const [offset] = useState(() => new Animated.Value(0))
  const [opened, setOpened] = useState(false)
  const swipe = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, gesture) =>
          !disabled &&
          Math.abs(gesture.dx) > 12 &&
          Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.5,
        onPanResponderMove: (_, gesture) =>
          offset.setValue(
            Math.min(0, Math.max(-actionWidth, gesture.dx + (opened ? -actionWidth : 0)))
          ),
        onPanResponderRelease: (_, gesture) => {
          const next = gesture.dx < -30 || (opened && gesture.dx < 30)
          setOpened(next)
          Animated.spring(offset, {
            toValue: next ? -actionWidth : 0,
            useNativeDriver: true,
          }).start()
        },
        onPanResponderTerminate: () =>
          Animated.spring(offset, {
            toValue: opened ? -actionWidth : 0,
            useNativeDriver: true,
          }).start(),
      }),
    [offset, opened, disabled]
  )
  const detail = hostCheckLine(host, check, now)
  const reason = check.state === 'offline' ? check.message : undefined
  const badge = hostCheckBadge(check)
  const tone =
    check.state === 'online' ? 'ok' : check.state === 'unauthorized' ? 'err' : 'faint'
  const address = connectionAddress(host)
  const target = `${host.name}，${address}`
  const row = (
    <View style={{ backgroundColor: colors.err }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`移除 ${target}`}
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={onRemove}
        style={{
          position: 'absolute',
          right: 0,
          top: 0,
          bottom: 0,
          width: actionWidth,
          alignItems: 'center',
          justifyContent: 'center',
          gap: 4,
        }}
      >
        <Icon name="trash" size={20} color="#FFFFFF" />
        <Text style={{ color: colors.onErr, fontSize: 12, fontWeight: '600' }}>移除</Text>
      </Pressable>
      <Animated.View
        {...swipe.panHandlers}
        style={{ backgroundColor: colors.card, transform: [{ translateX: offset }] }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${target}，${detail}${reason ? '，' + reason : ''}${badge ? `，${badge.text}` : ''}${current ? '，当前电脑' : ''}`}
          accessibilityActions={[{ name: 'delete', label: `移除连接 ${target}` }]}
          accessibilityState={{ disabled }}
          disabled={disabled}
          onAccessibilityAction={(event) => {
            if (!disabled && event.nativeEvent.actionName === 'delete') onRemove()
          }}
          onLongPress={onRemove}
          onPress={() => {
            if (opened) {
              setOpened(false)
              Animated.spring(offset, { toValue: 0, useNativeDriver: true }).start()
            } else onSelect()
          }}
          style={({ pressed }) => ({
            minHeight: 72,
            paddingHorizontal: 14,
            paddingVertical: 12,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 12,
            backgroundColor: pressed ? colors.fill : colors.card,
          })}
        >
          <View style={{ marginHorizontal: 6 }}>
            <StatusDot tone={tone} size={8} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text
              numberOfLines={1}
              style={{
                ...type.body,
                color: check.state === 'online' ? colors.ink : colors.ink2,
              }}
            >
              {host.name}
            </Text>
            <Text style={{ ...type.meta, color: colors.ink3 }}>
              {detail}
            </Text>
            {reason && <Text style={{ ...type.meta, color: colors.err }}>{reason}</Text>}
            <Mono numberOfLines={1} ellipsizeMode="head" style={{ ...type.meta, color: colors.ink3 }}>
              {address}
            </Mono>
          </View>
          {check.state === 'checking' ? (
            <Spinner color={colors.ink3} track={colors.fill} />
          ) : badge ? (
            <Text style={{ maxWidth: '30%', fontSize: 13, color: toneColor(badge.tone) }}>{badge.text}</Text>
          ) : null}
          {current ? (
            <Icon name="check" size={18} color={colors.ink} strokeWidth={2.2} />
          ) : null}
        </Pressable>
      </Animated.View>
    </View>
  )
  return (
    <>
      {row}
      {current && !disabled && check.state === 'online' && (
        <ConnectionDiagnostics hostId={host.id} inspect={check.inspect} expiresAt={check.expiresAt} />
      )}
    </>
  )
}

/** 管理多台电脑只属于原生 App；网页版只连接打开它的这台电脑，直接回首页。 */
export default function HostsRoute() {
  return isH5 ? <Redirect href="/" /> : <Hosts />
}

function Hosts() {
  const { registry, select, remove, error: storageError, startPhone, phoneBusy, phoneError } = useApp()
  const computers = registry.hosts.filter(host => host.id !== phoneId)
  const colors = useColors()
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const disabled = busy || !!phoneBusy

  // 列表和本机入口共用一个同步互斥，挡住同一帧里的第二次点击。
  async function runAction(action: () => Promise<void>, target?: Host) {
    if (pending.current || disabled) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (e) {
      const message = deviceWriteError(e)
      setError(target ? `${connectionAddress(target)}：${message}` : message)
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  function removeHost(host: Host) {
    if (pending.current || disabled) return
    const text = removeConfirmText(host)
    Alert.alert(text.title, text.message, [
      { text: '取消', style: 'cancel' },
      {
        text: '移除连接',
        style: 'destructive',
        onPress: () => {
          void runAction(() => remove(host.id), host)
        },
      },
    ])
  }
  return (
    <ScreenView>
      <NavBar floating title={startPhone ? '切换设备' : '你的电脑'} />
      <ScrollView
        refreshControl={
          <RefreshControl
            refreshing={false}
            onRefresh={() => setRefresh((value) => value + 1)}
            tintColor={colors.ink3}
          />
        }
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 32 }}
      >
        <InlineError text={error || deviceRecoveryError(storageError, phoneError)} style={{ marginBottom: 12 }} />
        {startPhone ? (
          <Group style={{ marginBottom: 16 }}>
            <ListRow
              title="此手机"
              subtitle={phoneBusy ? '正在启动…' : phoneError ? '重新连接本机' : '使用手机上的项目与模型'}
              trailing={registry.selectedId === phoneId && !phoneError ? <Icon name="check" size={18} color={colors.ink} /> : undefined}
              disabled={disabled}
              onPress={() => runAction(async () => {
                const current = registry.selectedId === phoneId && !phoneError
                if (current || await startPhone()) goHome()
              })}
            />
            {registry.selectedId === phoneId && !disabled && !phoneError && <PhoneConnectionDiagnostics />}
          </Group>
        ) : null}
        {computers.length ? (
          <>
            <Group>
              {computers.map((host, index) => (
                <Fragment key={host.id}>
                  {index > 0 && <Separator inset={46} />}
                  <HostRow
                    host={host}
                    current={registry.selectedId === host.id}
                    disabled={disabled}
                    refresh={refresh}
                    onSelect={() => runAction(async () => {
                      await select(host.id)
                      goHome()
                    })}
                    onRemove={() => removeHost(host)}
                  />
                </Fragment>
              ))}
            </Group>
            <Footnote>
              {'电脑休眠或没打开 ' + PRODUCT_NAME + ' 时连不上。左滑或长按可移除，只会删掉手机上的连接，电脑上的会话还在。'}
            </Footnote>
          </>
        ) : startPhone ? null : (
          <EmptyState
            icon="laptop"
            title="先连接第一台电脑"
            detail={`打开电脑上的 ${PRODUCT_NAME}，在「设置 → 手机连接」中开启局域网，或选择 Cloudflare 快速连接 / 固定域名，再用手机扫码。`}
          />
        )}
        <Group style={{ marginTop: 22 }}>
          <ListRow
            leading={<Icon name="plus" size={20} color={colors.ink} strokeWidth={2} />}
            title="添加电脑"
            minHeight={52}
            disabled={disabled}
            onPress={() => router.push('/connect')}
          />
        </Group>
      </ScrollView>
    </ScreenView>
  )
}
