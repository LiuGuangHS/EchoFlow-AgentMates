import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import { AppState, Linking, Pressable, ScrollView, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { CameraView, scanFromURLAsync, useCameraPermissions } from 'expo-camera'
import { getPendingResultAsync, launchImageLibraryAsync, type ImagePickerResult } from 'expo-image-picker'
import { Icon, useColors, type IconName } from '../kit'
import { Logo } from '../Logo'
import { Text } from '../Text'
import { dark, type } from '../palette'
import { brandCopy } from '../brandCopy'
import { connectionMessage, type ConnectionIssue } from './connectionErrors'
import { connectLabels } from './connectLabels'
import { ScanLine } from './motion'
import { simulatedPhoneChrome } from '../webChrome'
import { PRODUCT_NAME } from '../../config/productIdentity.generated'

/** 扫码页固定用暗色取景：相机画面之上只有白色线条与文字。 */
const scannerBackground = '#121110'
const frameSize = 240

/**
 * 「首次打开 · 扫码」：全屏相机取景、扫描框、说明和底部白卡（相册 / 粘贴 / 手动）。
 * 只识别二维码；扫到的内容交给 onScanned，同一内容被拒后不会反复触发。
 */
export function Scanner({
  locale,
  active,
  firstRun,
  notice,
  onNotice,
  onClose,
  onScanned,
  onPaste,
  onManual,
}: {
  locale?: string
  /** 页面在前台且没有打开手动面板 / 批准页时才开相机。 */
  active: boolean
  /** 还没有任何电脑：左上角显示品牌，而不是关闭按钮。 */
  firstRun: boolean
  /** 粘贴、二维码内容或闪光灯的提示，只在这一处显示。 */
  notice: string
  onNotice(issue: ConnectionIssue): void
  onClose(): void
  onScanned(data: string): void
  onPaste(): void
  onManual(): void
}) {
  const colors = useColors()
  const copy = connectLabels(locale)
  const brand = brandCopy(locale)
  const insets = useSafeAreaInsets()
  // iOS card-style modals report no top inset; keep the header off the card edge.
  const top = simulatedPhoneChrome ? 47 : Math.max(insets.top, 12)
  const [permission, requestPermission, getPermission] = useCameraPermissions()
  const [cameraError, setCameraError] = useState<'' | 'permission' | 'settings' | 'camera' | 'cameraCheck'>('')
  const [torch, setTorch] = useState(false)
  const [selectingPhoto, setSelectingPhoto] = useState(false)
  const scanSession = useRef({ active, disposed: false, revision: 0, pending: 0 })
  const settingsRevision = useRef<number | null>(null)
  const handled = useRef<string | null>(null)
  const cameraOn = active && !selectingPhoto && Boolean(permission?.granted) && !cameraError

  useEffect(() => {
    const session = scanSession.current
    session.disposed = false
    return () => {
      session.disposed = true
    }
  }, [])

  useEffect(() => {
    const session = scanSession.current
    session.active = active
    if (active) void recoverPhoto()
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active' || !session.active) return
      if (settingsRevision.current === session.revision) {
        settingsRevision.current = null
        void checkCamera()
      }
      void recoverPhoto()
    })
    return () => {
      subscription.remove()
      session.active = false
      session.revision++
    }
  }, [active])

  async function selectPhoto() {
    const session = scanSession.current
    if (!session.active || session.disposed || session.pending) return
    const request = ++session.revision
    const current = () => session.active && !session.disposed && request === session.revision
    session.pending = request
    setSelectingPhoto(true)
    setTorch(false)
    onNotice('')
    try {
      // The system photo picker grants access to the selected image only. It
      // works even when camera permission was denied; keep the QR uncompressed.
      const result = await launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: false,
        quality: 1,
      })
      if (current()) await readPhoto(result, current)
    } catch {
      if (current()) onNotice('photoFailed')
    } finally {
      if (!session.disposed && session.pending === request) {
        session.pending = 0
        setSelectingPhoto(false)
      }
    }
  }

  async function readPhoto(result: ImagePickerResult, current: () => boolean) {
    if (result.canceled || !result.assets[0]) return
    const codes = await scanFromURLAsync(result.assets[0].uri, ['qr'])
    if (!current()) return
    const values = [...new Set(codes.map((code) => code.data).filter(Boolean))]
    if (values.length === 0) {
      onNotice('noCode')
    } else if (values.length > 1) {
      onNotice('multipleCodes')
    } else {
      // Reuse the camera/paste parser and confirmation form. Importing a QR
      // never makes a network request or saves credentials by itself.
      onScanned(values[0])
    }
  }

  // Android may recreate the Activity while its system picker is open. In
  // that case Expo stores the result here instead of resolving the old promise.
  const recoverPhoto = useEffectEvent(async () => {
    const session = scanSession.current
    const revision = session.revision
    const current = () => session.active && !session.disposed && session.revision === revision
    let result: Awaited<ReturnType<typeof getPendingResultAsync>>
    try {
      result = await getPendingResultAsync()
    } catch {
      if (current()) {
        session.revision++
        session.pending = 0
        setSelectingPhoto(false)
        onNotice('photoFailed')
      }
      return
    }
    if (!result || !current()) return
    const request = ++session.revision
    session.pending = request
    const recoveredCurrent = () => session.active && !session.disposed && session.revision === request
    setSelectingPhoto(true)
    setTorch(false)
    onNotice('')
    try {
      if ('code' in result) throw new Error('Image picker failed')
      await readPhoto(result, recoveredCurrent)
    } catch {
      if (recoveredCurrent()) onNotice('photoFailed')
    } finally {
      if (!session.disposed && session.pending === request) {
        session.pending = 0
        setSelectingPhoto(false)
      }
    }
  })

  const leave = (next: () => void) => () => {
    scanSession.current.revision++
    scanSession.current.pending = 0
    setSelectingPhoto(false)
    setTorch(false)
    next()
  }

  // The permission hook reads on mount. Returning from Settings keeps this
  // screen mounted, so read the new status without requesting access again.
  const checkCamera = useEffectEvent(() => cameraAccess('cameraCheck'))

  async function cameraAccess(action: 'settings' | 'permission' | 'cameraCheck') {
    const session = scanSession.current
    const revision = session.revision
    try {
      if (action === 'settings') {
        settingsRevision.current = revision
        await Linking.openSettings()
      } else if (action === 'cameraCheck') await getPermission()
      else await requestPermission()
    } catch {
      if (!session.active || session.disposed || session.revision !== revision) return
      settingsRevision.current = null
      setCameraError(action)
    }
  }

  let frame: ReactNode
  if (cameraError)
    frame = (
      <View style={{ alignItems: 'center', gap: 16, paddingHorizontal: 8 }}>
        <Text
          accessibilityRole="alert"
          style={{
            ...type.sub,
            color: 'rgba(255,255,255,0.85)',
            textAlign: 'center',
          }}
        >
          {connectionMessage(cameraError, locale)}
        </Text>
        <PillButton
          title={copy.retry}
          onPress={() => {
            handled.current = null
            setCameraError('')
            if (cameraError === 'cameraCheck') void cameraAccess('cameraCheck')
          }}
        />
      </View>
    )
  else if (permission && !permission.granted)
    frame = (
      <View style={{ alignItems: 'center', gap: 16, paddingHorizontal: 8 }}>
        {(permission.status === 'denied' || permission.canAskAgain === false) && (
          <Text style={{ ...type.sub, color: '#FFFFFF', textAlign: 'center' }}>{copy.denied}</Text>
        )}
        <PillButton
          title={permission.canAskAgain === false ? copy.settings : copy.allow}
          onPress={() => void cameraAccess(permission.canAskAgain === false ? 'settings' : 'permission')}
        />
      </View>
    )

  return (
    <View style={{ flex: 1, backgroundColor: scannerBackground }}>
      {cameraOn && (
        <CameraView
          style={StyleSheet.absoluteFill}
          facing="back"
          enableTorch={torch}
          barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
          onCameraReady={() => {
            handled.current = null
          }}
          onMountError={() => {
            const session = scanSession.current
            if (!session.active || session.disposed || session.pending) return
            setTorch(false)
            setCameraError('camera')
          }}
          onBarcodeScanned={({ data }) => {
            const session = scanSession.current
            if (!session.active || session.disposed || session.pending || data === handled.current) return
            handled.current = data
            setTorch(false)
            onScanned(data)
          }}
        />
      )}
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1, paddingTop: top }}>
        <View
          style={{
            height: 44,
            marginHorizontal: 16,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          {firstRun ? (
            <View
              accessibilityRole="header"
              style={{ flexShrink: 1, flexDirection: 'row', alignItems: 'center', gap: 8 }}
            >
              <Logo size={22} label="" />
              <Text
                numberOfLines={1}
                adjustsFontSizeToFit
                style={{ flexShrink: 1, fontSize: 16, fontWeight: '600', color: '#FFFFFF' }}
              >
                {PRODUCT_NAME}
              </Text>
            </View>
          ) : (
            <GlassButton icon="x" label={copy.closeScan} onPress={leave(onClose)} />
          )}
          <GlassButton
            icon="flashlight"
            label={torch ? copy.torchOff : copy.torchOn}
            selected={torch && cameraOn}
            onPress={() => {
              if (cameraOn) setTorch((value) => !value)
              else onNotice('torch')
            }}
          />
        </View>
        <View style={{ flex: 74, minHeight: 12 }} />
        <View
          style={{
            width: '100%',
            maxWidth: frameSize,
            minHeight: frameSize,
            alignSelf: 'center',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {frame ?? (
            <>
              {(['tl', 'tr', 'bl', 'br'] as const).map((corner) => (
                <Corner key={corner} corner={corner} />
              ))}
              {cameraOn && <ScanLine />}
            </>
          )}
        </View>
        <View
          style={{ marginTop: 28, paddingHorizontal: 24, alignItems: 'center', gap: 8 }}
        >
          <Text
            accessibilityRole="header"
            style={{
              fontSize: 22,
              lineHeight: 28,
              fontWeight: '600',
              color: '#FFFFFF',
              textAlign: 'center',
            }}
          >
            {copy.scan}
          </Text>
          <Text
            style={{
              ...type.sub,
              color: 'rgba(255,255,255,0.7)',
              textAlign: 'center',
            }}
          >
            {copy.instructions(firstRun, brand.settings)}
          </Text>
          {notice ? (
            <View
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
              style={{
                marginTop: 4,
                flexDirection: 'row',
                justifyContent: 'center',
                gap: 6,
              }}
            >
              <View style={{ marginTop: 2 }}>
                <Icon name="circle-alert" size={15} color={dark.err} strokeWidth={2} />
              </View>
              <Text style={{ flexShrink: 1, ...type.meta, color: dark.err }}>
                {notice}
              </Text>
            </View>
          ) : null}
        </View>
        <View style={{ flex: 139, minHeight: 16 }} />
        <View
          style={{
            marginHorizontal: 12,
            marginBottom: Math.max(insets.bottom, 34),
            backgroundColor: colors.card,
            borderRadius: 26,
            padding: 8,
          }}
        >
          <CardRow
            icon="image"
            title={selectingPhoto ? copy.reading : copy.pick}
            disabled={selectingPhoto}
            onPress={() => void selectPhoto()}
          />
          <View style={{ height: 1, backgroundColor: colors.hair, marginLeft: 44 }} />
          <CardRow icon="link" title={copy.pasteLink} onPress={leave(onPaste)} />
          <View style={{ height: 1, backgroundColor: colors.hair, marginLeft: 44 }} />
          <CardRow icon="pencil" title={brand.manual} chevron onPress={leave(onManual)} />
          <Text
            style={{
              paddingTop: 6,
              paddingHorizontal: 12,
              paddingBottom: 8,
              ...type.meta,
              color: colors.ink3,
            }}
          >
            {copy.privacy}
          </Text>
        </View>
      </ScrollView>
    </View>
  )
}

function Corner({ corner }: { corner: 'tl' | 'tr' | 'bl' | 'br' }) {
  const isTop = corner[0] === 't'
  const isLeft = corner[1] === 'l'
  return (
    <View
      pointerEvents="none"
      style={{
        position: 'absolute',
        width: 44,
        height: 44,
        borderColor: '#FFFFFF',
        ...(isTop ? { top: 0, borderTopWidth: 3 } : { bottom: 0, borderBottomWidth: 3 }),
        ...(isLeft ? { left: 0, borderLeftWidth: 3 } : { right: 0, borderRightWidth: 3 }),
        borderTopLeftRadius: corner === 'tl' ? 22 : 0,
        borderTopRightRadius: corner === 'tr' ? 22 : 0,
        borderBottomLeftRadius: corner === 'bl' ? 22 : 0,
        borderBottomRightRadius: corner === 'br' ? 22 : 0,
      }}
    />
  )
}

/** 取景画面上的 44 圆按钮（关闭 / 闪光灯）。闪光灯打开时反白。 */
function GlassButton({
  icon,
  label,
  onPress,
  selected,
}: {
  icon: IconName
  label: string
  onPress(): void
  selected?: boolean
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={selected === undefined ? undefined : { selected }}
      hitSlop={4}
      onPress={onPress}
      style={({ pressed }) => ({
        width: 44,
        height: 44,
        borderRadius: 22,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: selected ? '#FFFFFF' : 'rgba(255,255,255,0.14)',
        opacity: pressed ? 0.6 : 1,
      })}
    >
      <Icon name={icon} size={20} color={selected ? scannerBackground : '#FFFFFF'} />
    </Pressable>
  )
}

/** 扫描框位置上的白色胶囊（允许相机 / 去系统设置 / 重试相机）。 */
function PillButton({ title, onPress }: { title: string; onPress(): void }) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 44,
        maxWidth: '100%',
        paddingVertical: 10,
        paddingHorizontal: 20,
        borderRadius: 22,
        backgroundColor: '#FFFFFF',
        alignItems: 'center',
        justifyContent: 'center',
        opacity: pressed ? 0.7 : 1,
      })}
    >
      <Text style={{ fontSize: 15, fontWeight: '600', color: scannerBackground, textAlign: 'center' }}>{title}</Text>
    </Pressable>
  )
}

function CardRow({
  icon,
  title,
  chevron,
  disabled,
  onPress,
}: {
  icon: IconName
  title: string
  chevron?: boolean
  disabled?: boolean
  onPress(): void
}) {
  const colors = useColors()
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 52,
        paddingVertical: 10,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 12,
        borderRadius: 18,
        backgroundColor: pressed ? colors.fill : 'transparent',
        opacity: disabled ? 0.6 : 1,
      })}
    >
      <Icon name={icon} size={20} color={colors.ink2} />
      <Text style={{ flex: 1, fontSize: 16, color: colors.ink }}>{title}</Text>
      {chevron && (
        <Icon name="chevron-right" size={14} color={colors.chevron} strokeWidth={2.2} />
      )}
    </Pressable>
  )
}
