import { requireNativeView } from 'expo'
import { router, useFocusEffect } from 'expo-router'
import { useCallback, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { Alert, AppState, BackHandler, Linking, Platform, View, type ViewProps } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import type { WorkspaceEvent } from '../../../../src/shared/phoneWorkspace'
import type { ApiClient } from '../../core/client'
import { hostLinks } from '../../core/hostLink'
import { phoneId } from '../../core/localRuntime'
import { createWorkspaceBridge, type WorkspaceBrowser } from '../../core/workspaceBridge'
import { useApp, useConnection } from '../../state/AppContext'
import { useDashboard } from '../../state/DashboardContext'
import { nativeSocketFactory } from '../../state/api'
import { Button, InlineError, Loading, ScreenView } from '../kit'
import { BrowserSheet } from '../chat/BrowserSheet'
import { markdownTarget } from '../chat/markdown'
import { bindWorkspaceSettings, openWorkspaceFile } from '../navigation'
import { Dashboard } from './Dashboard'

type WorkspaceView = { postMessage(data: string): Promise<void> }
type NativeProps = ViewProps & {
  ref: Ref<WorkspaceView>
  onMessage(event: { nativeEvent: { data: string } }): void
  onFailure(): void
}

export function WorkspaceHome() {
  const { host, client, credential, error } = useConnection()
  const { startPhone, phoneBusy } = useApp()
  // Each document sends hello once. Address and credential changes need a new document too.
  const [binding, setBinding] = useState({ client, revision: 0, failed: false })
  let current = binding
  if (binding.client !== client) {
    current = { client, revision: binding.revision + 1, failed: false }
    setBinding(current)
  }
  const setFailed = useCallback((failed: boolean) => {
    setBinding(owner => owner === current ? { ...owner, failed } : owner)
  }, [current])
  if (!host || error || (client && !credential)) return <Dashboard />
  if (!client || !credential) return <ScreenView><Loading /></ScreenView>
  if (current.failed) {
    return (
      <ScreenView>
        <View style={{ flex: 1, justifyContent: 'center', gap: 12, paddingHorizontal: 24 }}>
          <InlineError text={host.name + '的工作区加载失败。'} />
          <Button title="重新打开工作区" busy={phoneBusy} onPress={async () => {
            if (host.id === phoneId && !await startPhone?.()) return
            setFailed(false)
          }} />
          <Button title="切换设备" variant="plain" onPress={() => router.push('/hosts')} />
          <Button title="打开手机任务面板" variant="plain" onPress={() => router.push('/dashboard')} />
        </View>
      </ScreenView>
    )
  }
  return <ConnectedWorkspace key={current.revision} client={client} credential={credential} setFailed={setFailed} />
}

function loadWorkspaceView() {
  try {
    return requireNativeView<NativeProps>('EchoFlowLocalRuntime')
  } catch {
    return null
  }
}

function ConnectedWorkspace({ client, credential, setFailed }: {
  client: ApiClient
  credential: string
  setFailed(failed: boolean): void
}) {
  const { startPhone, phoneProject, drafts } = useApp()
  const { holdActivityScope } = useDashboard()
  const [NativeView] = useState(loadWorkspaceView)
  const [browser, setBrowser] = useState<WorkspaceBrowser>()
  const view = useRef<WorkspaceView>(null)
  const bridge = useRef<ReturnType<typeof createWorkspaceBridge> | null>(null)
  const releaseWorkspace = useRef<(() => void) | undefined>(undefined)
  const backEnabled = useRef(false)
  const routeFocused = useRef(false)
  const windowFocused = useRef(true)
  const hasFocus = useCallback(() => (
    routeFocused.current && windowFocused.current && AppState.currentState === 'active'
  ), [])
  const host = client.host.id
  const projectRoot = host === phoneId ? phoneProject : undefined
  const fail = useCallback(() => {
    // A notification can arrive before React unmounts the failed document.
    releaseWorkspace.current?.()
    bridge.current?.dismissBrowser()
    bridge.current = null
    setFailed(true)
  }, [setFailed])
  const post = useCallback(async (event: WorkspaceEvent) => {
    const target = view.current
    if (!target) return
    try {
      await target.postMessage(JSON.stringify(event))
    } catch {
      if (view.current === target) fail()
    }
  }, [fail])

  // Android can lose window focus while the app stays active, even under another route.
  useLayoutEffect(() => {
    if (!NativeView || Platform.OS !== 'android') return
    const blur = AppState.addEventListener('blur', () => { windowFocused.current = false })
    const focus = AppState.addEventListener('focus', () => { windowFocused.current = true })
    return () => {
      blur.remove()
      focus.remove()
    }
  }, [NativeView])

  useLayoutEffect(() => {
    if (!NativeView) return
    const timeout = setTimeout(fail, 30000)
    // The covered document still owns its drafts, pending requests and session sockets.
    const canInteract = () => bridge.current === current && hasFocus()
    const current = createWorkspaceBridge({
      client, credential, projectRoot, drafts, post,
      socketFactory: hostLinks.get(client.host)?.socketFactory ?? nativeSocketFactory,
      startup(ready) {
        clearTimeout(timeout)
        if (!ready) return fail()
        releaseWorkspace.current ??= bindWorkspaceSettings(host, tab => {
          current.dismissBrowser()
          void post({ type: 'settings', tab })
        }, {
          drafts,
          open(target) {
            current.dismissBrowser()
            void post({ type: 'target', target })
          },
          imported(sessionId, path) {
            if (host === phoneId) void post({ type: 'workspaceImported', sessionId, path })
          },
        })
      },
      setBackEnabled(enabled) { backEnabled.current = enabled },
      navigate(page) {
        if (!canInteract()) return
        if (page === 'phone') {
          if (host !== phoneId) void startPhone?.()
        } else if (page === 'settings') router.push({ pathname: '/settings', params: { source: 'workspace' } })
        else router.push(`/${page}`)
      },
      openExternal(url) {
        if (!canInteract()) return
        const target = markdownTarget(url)
        if (target?.kind !== 'external') return
        void Linking.openURL(target.url).catch(() => {
          if (canInteract()) Alert.alert('暂时无法打开链接，请稍后重试。')
        })
      },
      openFiles(id) {
        if (!canInteract()) return
        router.push({ pathname: '/files', params: { host, id, tab: 'all' } })
      },
      openFile(id, path) {
        if (!canInteract()) return
        openWorkspaceFile(host, id, path)
      },
      async pickImages(source, signal) {
        const visible = () => canInteract() && !signal.aborted
        if (!visible()) return []
        const { pickChatMaterial } = await import('../chatMaterials')
        if (!visible()) return []
        const images = await pickChatMaterial(source, signal)
        return visible() ? images : []
      },
      showBrowser(view) {
        if (view && !canInteract()) current.dismissBrowser()
        else setBrowser(view)
      },
    })
    bridge.current = current
    return () => {
      clearTimeout(timeout)
      releaseWorkspace.current?.()
      releaseWorkspace.current = undefined
      bridge.current = null
      current.dispose()
    }
  }, [NativeView, client, credential, host, projectRoot, drafts, post, startPhone, fail, hasFocus])

  // Native routes cover the document. Only the focused screen handles back and holds the activity scope.
  useFocusEffect(useCallback(() => {
    if (!NativeView) return
    routeFocused.current = true
    const release = holdActivityScope()
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!backEnabled.current || !hasFocus()) return false
      void post({ type: 'back' })
      return true
    })
    return () => {
      routeFocused.current = false
      bridge.current?.dismissBrowser()
      back.remove()
      release()
    }
  }, [NativeView, holdActivityScope, post, hasFocus]))

  if (!NativeView) return <Dashboard />
  return (
    <SafeAreaView style={{ flex: 1 }}>
      <NativeView
        ref={view}
        style={{ flex: 1 }}
        onMessage={event => bridge.current?.receive(event.nativeEvent.data)}
        onFailure={fail}
      />
      {browser && (
        <BrowserSheet
          client={client}
          tabs={browser.tabs}
          ready={browser.ready}
          syncEpoch={browser.syncEpoch}
          initialKey={browser.initialKey}
          onClose={() => bridge.current?.dismissBrowser()}
        />
      )}
    </SafeAreaView>
  )
}
