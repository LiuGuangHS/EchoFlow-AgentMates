import { View, useWindowDimensions } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { brandCopy } from '../brandCopy'
import {
  Button,
  FieldRow,
  Footnote,
  Group,
  IconButton,
  InlineError,
  Segmented,
  Separator,
  Sheet,
  Spinner,
  TextButton,
  useColors,
} from '../kit'
import { type } from '../palette'
import { Text } from '../Text'
import { connectLabels } from './connectLabels'
import {
  addressPlaceholder,
  formFootnote,
  needsToken,
  primaryTitle,
  shouldMaskAddress,
  type ConnectMode,
} from './connectForm'
import { useKeyboardShown } from './motion'

/** 设计稿里面板顶边在 844 高屏幕的 214pt 处；其他屏幕按比例。 */
const sheetRatio = 630 / 844
/** 抓手 15 + 头部 48 + 滚动区底部留白 8 + 按钮区上边距 12 + 按钮 50。 */
const sheetChrome = 15 + 48 + 8 + 12 + 50

/** 「手动连接」：局域网 / 公网两种方式，进度与错误都内联在面板里。 */
export function ManualSheet({
  locale,
  visible,
  onClose,
  mode,
  onModeChange,
  name,
  onNameChange,
  address,
  onAddressChange,
  token,
  onTokenChange,
  onPasteToken,
  busy,
  status,
  error,
  onConnect,
  onCancel,
  onRescan,
}: {
  locale?: string
  visible: boolean
  onClose(): void
  mode: ConnectMode
  onModeChange(mode: ConnectMode): void
  name: string
  onNameChange(value: string): void
  address: string
  onAddressChange(value: string): void
  token: string
  onTokenChange(value: string): void
  onPasteToken(): void
  busy: boolean
  status: string
  error: string
  onConnect(): void
  onCancel(): void
  /** 公网配对出错（多半是链接过期）时给一个回到扫码的入口。 */
  onRescan(): void
}) {
  const colors = useColors()
  const copy = connectLabels(locale)
  const insets = useSafeAreaInsets()
  const { height, width, fontScale } = useWindowDimensions()
  // Segmented uses a single 14 pt line. Reserve room for seven full-width
  // characters plus padding inside each half of the sheet.
  const compactModes = (width - 32) / 2 < 8 * 14 * fontScale
  const keyboard = useKeyboardShown()
  const rescan = mode === 'remote' && Boolean(error) && !busy
  const footerBottom = Math.max(insets.bottom, 16)
  // Keyboard open: drop the fixed height so the focused field stays visible.
  const minHeight = keyboard
    ? 0
    : Math.max(0, Math.round(height * sheetRatio) - sheetChrome - footerBottom - (rescan ? 52 : 0))
  const showToken = needsToken(mode, address)

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      dismissable={!busy}
      left={
        <Text
          accessibilityRole="header"
          style={{ ...type.title, color: colors.ink, paddingLeft: 4 }}
        >
          {copy.title}
        </Text>
      }
      right={
        <IconButton
          label={copy.close}
          icon="x"
          size={32}
          iconSize={14}
          color={colors.ink2}
          strokeWidth={3}
          hitSlop={8}
          filled
          disabled={busy}
          onPress={busy ? undefined : onClose}
        />
      }
      footer={
        <View style={{ gap: 8 }}>
          {busy ? (
            <Button title={copy.cancelConnect} variant="secondary" size="lg" onPress={onCancel} />
          ) : (
            <Button
              title={primaryTitle(mode, copy)}
              size="lg"
              disabled={!address.trim()}
              onPress={onConnect}
            />
          )}
          {rescan && <Button title={copy.rescan} variant="plain" onPress={onRescan} />}
        </View>
      }
    >
      <View
        // Android Fabric must not reparent the segmented controls or fields while
        // the native sheet/screen retains its outgoing views for a transition.
        collapsable={false}
        collapsableChildren={false}
        style={{ minHeight }}
      >
        <Segmented
          label={copy.mode}
          height={48}
          value={mode}
          disabled={busy}
          style={{ marginTop: 8 }}
          options={[
            { label: compactModes ? brandCopy(locale).diagnostics.lan : copy.lan, value: 'lan' },
            { label: compactModes ? copy.badge : copy.remote, value: 'remote' },
          ]}
          onChange={onModeChange}
        />
        <Group style={{ marginTop: 16 }}>
          <FieldRow
            label={copy.name}
            value={name}
            onChangeText={onNameChange}
            placeholder={copy.defaultName}
            editable={!busy}
            returnKeyType="next"
          />
          <Separator />
          <FieldRow
            label={copy.address}
            mono
            value={address}
            onChangeText={onAddressChange}
            placeholder={addressPlaceholder(mode)}
            editable={!busy}
            keyboardType="url"
            autoComplete="off"
            textContentType="none"
            secureTextEntry={shouldMaskAddress(address)}
            returnKeyType={showToken ? 'next' : 'go'}
            onSubmitEditing={showToken ? undefined : onConnect}
          />
          {showToken && (
            <>
              <Separator />
              <FieldRow
                label={copy.token}
                value={token}
                onChangeText={onTokenChange}
                placeholder={copy.required}
                editable={!busy}
                autoComplete="off"
                textContentType="none"
                secureTextEntry
                returnKeyType="go"
                onSubmitEditing={onConnect}
                trailing={
                  <TextButton
                    title={copy.paste}
                    accessibilityLabel={copy.pasteToken}
                    disabled={busy}
                    onPress={onPasteToken}
                    fontSize={type.meta.fontSize}
                    color={colors.ink}
                    hitSlop={0}
                    style={{ minHeight: 44, height: 'auto', paddingHorizontal: 10, borderRadius: 8, backgroundColor: colors.fill }}
                  />
                }
              />
            </>
          )}
        </Group>
        <Footnote style={{ paddingTop: 10 }}>{formFootnote(mode, address, copy)}</Footnote>
        {status ? (
          <View
            style={{ marginTop: 16, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 4 }}
          >
            <Spinner size={15} />
            <Text
              accessibilityLiveRegion="polite"
              style={{ flex: 1, ...type.sub, color: colors.ink2 }}
            >
              {status}
            </Text>
          </View>
        ) : null}
        <InlineError text={error} style={{ marginTop: 16 }} />
      </View>
    </Sheet>
  )
}
