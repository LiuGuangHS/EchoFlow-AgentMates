import { useCallback, useRef, useState } from 'react'
import { Platform, View } from 'react-native'
import { getStringAsync } from 'expo-clipboard'
import { randomUUID } from 'expo-crypto'
import { StatusBar } from 'expo-status-bar'
import { Redirect, router, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { createApiClient } from '../state/api'
import { connectHost, type ConnectPhase } from '../core/connectHost'
import { takeIncomingConnection } from '../core/connection'
import { useApp } from '../state/AppContext'
import { goBack } from '../ui/kit'
import { goHome } from '../ui/navigation'
import { useTheme } from '../ui/theme'
import { connectionCopy, connectionError } from '../ui/connect/connectionErrors'
import { Scanner } from '../ui/connect/Scanner'
import { ManualSheet } from '../ui/connect/ManualSheet'
import { PairingView, type PairingState } from '../ui/connect/PairingView'
import {
  connectionBlocker,
  defaultHostName,
  initialStage,
  modeForAddress,
  needsToken,
  receivedConnection,
  remoteBadge,
  type ConnectMode,
  type ConnectStage,
} from '../ui/connect/connectForm'
import { isH5 } from '../state/h5'

/** 连接其他电脑只属于原生 App；网页版只连接打开它的这台电脑，直接回首页。 */
export default function ConnectRoute() {
  return isH5 ? <Redirect href="/" /> : <Connect />
}

/**
 * 连接电脑：扫码页 → 手动连接面板 →（公网）等电脑批准页。
 * 凭据只有在真实验证 / 批准之后才写入 SecureStore。
 */
function Connect() {
  const { add, registry } = useApp()
  const { dark } = useTheme()
  const params = useLocalSearchParams<{ mode?: string; incoming?: string; invalidLink?: string }>()
  const [stage, setStage] = useState<ConnectStage>(() => initialStage(params.mode))
  // 欢迎页「手动输入地址」直达表单：收起表单就离开本页，不绕去扫码页（还没开过相机）。
  const [direct, setDirect] = useState(() => initialStage(params.mode) === 'form')
  const [mode, setMode] = useState<ConnectMode>('lan')
  const [name, setName] = useState(defaultHostName)
  const [address, setAddress] = useState('')
  const [token, setToken] = useState('')
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [pairing, setPairing] = useState<PairingState | null>(null)
  const [notice, setNotice] = useState('')
  const [focused, setFocused] = useState(false)
  const attempt = useRef<AbortController | null>(null)
  const clipboardRead = useRef(0)
  const incomingUrl = params.incoming

  const cancel = useCallback(() => {
    clipboardRead.current++
    attempt.current?.abort()
    attempt.current = null
    setBusy(false)
    setStatus('')
    setPairing(null)
  }, [])

  function close() {
    cancel()
    goBack()
  }
  function closeForm() {
    cancel()
    setError('')
    setDirect(false)
    setStage('scan')
  }
  /** 表单面板自己的收起（下滑 / 点遮罩）。 */
  function dismissForm() {
    if (!direct) return closeForm()
    setStage('scan')
    close()
  }
  function rescan() {
    cancel()
    setDirect(false)
    setAddress('')
    setToken('')
    setName(defaultHostName)
    setMode('lan')
    setError('')
    setNotice('')
    setStage('scan')
  }
  const receive = useCallback((value: string) => {
    try {
      const next = receivedConnection(value)
      cancel()
      setAddress(next.address)
      setName(next.name)
      setMode(next.mode)
      setToken('')
      setError('')
      setNotice('')
      setDirect(false)
      setStage('form')
    } catch (e) {
      setNotice(connectionError(e))
    }
  }, [cancel])
  useFocusEffect(
    useCallback(() => {
      setFocused(true)
      if (incomingUrl) {
        const value = takeIncomingConnection(Number(incomingUrl))
        if (value) receive(value)
      }
      return () => {
        cancel()
        setFocused(false)
      }
    }, [cancel, incomingUrl, receive])
  )

  async function paste(field: 'address' | 'token') {
    if (attempt.current) return
    const request = ++clipboardRead.current
    const report = field === 'token' ? setError : setNotice
    try {
      const value = (await getStringAsync()).trim()
      if (request !== clipboardRead.current) return
      if (!value) {
        const copy = connectionCopy()
        report(field === 'token' ? copy.noToken : copy.noLink)
      } else if (field === 'token') {
        setToken(value)
        setError('')
      } else receive(value)
    } catch {
      if (request === clipboardRead.current) report(connectionCopy().clipboard)
    }
  }
  async function connect() {
    if (attempt.current || busy || !address.trim()) return
    clipboardRead.current++
    const blocker = connectionBlocker(mode, address, connectionCopy())
    if (blocker) {
      setError(blocker)
      return
    }
    const controller = new AbortController()
    attempt.current = controller
    const badge = remoteBadge(address)
    let phase: ConnectPhase | undefined
    let saving = false
    setError('')
    setBusy(true)
    try {
      const result = await connectHost(
        {
          value: address,
          token: needsToken(mode, address) ? token : '',
          name,
          id: randomUUID(),
          platform: Platform.OS,
          signal: controller.signal,
          onStatus: (value, next) => {
            if (controller.signal.aborted) return
            phase = next
            setStatus(value)
            if (next === 'approval') setPairing({ badge, phase: 'waiting' })
          },
        },
        { client: createApiClient }
      )
      if (controller.signal.aborted) return
      saving = true
      setStatus('连接成功，正在安全保存…')
      if (phase === 'approval') setPairing({ badge, phase: 'saving' })
      await add(result.host, result.credential, controller.signal)
      if (!controller.signal.aborted && attempt.current === controller) {
        setAddress('')
        setToken('')
        goHome()
      }
    } catch (e) {
      if (controller.signal.aborted) return
      const message = connectionError(e, saving ? 'saving' : phase)
      // After the approval page is up, the failure belongs there; before it, inline in the form.
      if (phase === 'approval') setPairing({ badge, phase: 'failed', error: message })
      else setError(message)
    } finally {
      if (attempt.current === controller) {
        attempt.current = null
        setBusy(false)
        setStatus('')
      }
    }
  }

  return (
    <View style={{ flex: 1, backgroundColor: '#121110' }}>
      <StatusBar style={pairing && !dark ? 'dark' : 'light'} />
      {pairing ? (
        <PairingView state={pairing} onCancel={closeForm} onRescan={rescan} />
      ) : (
        <Scanner
          active={focused && stage === 'scan'}
          // 全屏呈现不能下滑关闭：只要有页面可回，就给关闭按钮；直接打开（无处可回）才显示品牌。
          firstRun={registry.hosts.length === 0 && !router.canGoBack()}
          notice={notice || (params.invalidLink ? connectionCopy().invalidLink : '')}
          onNotice={setNotice}
          onClose={close}
          onScanned={receive}
          onPaste={() => void paste('address')}
          onManual={() => {
            clipboardRead.current++
            setNotice('')
            setError('')
            setStage('form')
          }}
        />
      )}
      <ManualSheet
        visible={stage === 'form' && !pairing}
        onClose={dismissForm}
        mode={mode}
        onModeChange={(value) => {
          clipboardRead.current++
          setMode(value)
          setError('')
        }}
        name={name}
        onNameChange={setName}
        address={address}
        onAddressChange={(value) => {
          clipboardRead.current++
          setAddress(value)
          setError('')
          setMode((current) => modeForAddress(value, current))
        }}
        token={token}
        onTokenChange={value => {
          clipboardRead.current++
          setToken(value)
          setError('')
        }}
        onPasteToken={() => void paste('token')}
        busy={busy}
        status={status}
        error={error}
        onConnect={() => void connect()}
        onCancel={cancel}
        onRescan={rescan}
      />
    </View>
  )
}
