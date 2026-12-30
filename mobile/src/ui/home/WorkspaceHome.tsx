import { requireNativeView } from 'expo'
import { router, useFocusEffect } from 'expo-router'
import { useCallback, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { Alert, AppState, BackHandler, Linking, Platform, View, type ViewProps } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import type { WorkspaceEvent } from '../../../../src/shared/phoneWorkspace'
import { foregroundTransitions } from '../../core/appVisibility'
import type { ApiClient } from '../../core/client'
import { FocusedRequests } from '../../core/focusedRequests'
import { hostLinks } from '../../core/hostLink'
import { phoneId } from '../../core/localRuntime'
import { bindSessionMutations } from '../../core/sessionStale'
import { createWorkspaceBridge, type WorkspaceBrowser } from '../../core/workspaceBridge'
import { saveFocusedWorkspaceFile } from '../../core/workspaceSave'
import { useApp, useConnection } from '../../state/AppContext'
import { useDashboard } from '../../state/DashboardContext'
import { nativeSocketFactory, watchDeviceNetwork } from '../../state/api'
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
  const { holdActivityScope, refresh } = useDashboard()
  const [NativeView] = useState(loadWorkspaceView)
  const [browser, setBrowser] = useState<WorkspaceBrowser>()
  const view = useRef<WorkspaceView>(null)
  const bridge = useRef<ReturnType<typeof createWorkspaceBridge> | null>(null)
  const releaseWorkspace = useRef<(() => void) | undefined>(undefined)
  const network = useRef<ReturnType<typeof watchDeviceNetwork> | undefined>(undefined)
  const backEnabled = useRef(false)
  const routeFocus = useRef<FocusedRequests | null>(null)
  const windowFocused = useRef(true)
  const hasFocus = useCallback(() => (
    routeFocus.current !== null && windowFocused.current && AppState.currentState === 'active'
  ), [])
  const host = client.host.id
  const projectRoot = host === phoneId ? phoneProject : undefined
  const releaseNetwork = useCallback(() => {
    network.current?.()
    network.current = undefined
  }, [])
  const fail = useCallback(() => {
    // A notification can arrive before React unmounts the failed document.
    if (!bridge.current) return
    bridge.current.dispose()
    setFailed(true)
  }, [setFailed])
  const post = useCallback(async (event: WorkspaceEvent) => {
    const target = view.current
    const owner = bridge.current
    if (!target || !owner) return
    try {
      await target.postMessage(JSON.stringify(event))
    } catch {
      if (view.current === target && bridge.current === owner) fail()
    }
  }, [fail])

  const syncNetwork = useCallback(() => {
    // Keep the last confirmed network until this document is disposed.
    if (!hasFocus()) return network.current?.()
    const current = bridge.current
    if (!current || !releaseWorkspace.current || host === phoneId || client.host.page) return
    // The renderer owns its sockets. A network change only invalidates its current connection assessment.
    network.current = network.current?.resume() ?? watchDeviceNetwork(() => {}, () => {
      if (bridge.current === current && hasFocus()) void post({ type: 'networkChanged' })
    })
  }, [client, hasFocus, host, post])

  // Android can lose window focus while the app stays active, even under another route.
  useLayoutEffect(() => {
    if (!NativeView || Platform.OS !== 'android') return
    const setWindowFocus = (focused: boolean) => {
      windowFocused.current = focused
      syncNetwork()
    }
    const blur = AppState.addEventListener('blur', () => setWindowFocus(false))
    const focus = AppState.addEventListener('focus', () => setWindowFocus(true))
    return () => {
      blur.remove()
      focus.remove()
    }
  }, [NativeView, syncNetwork])

  useLayoutEffect(() => {
    if (!NativeView) return
    const timeout = setTimeout(fail, 30000)
    // The covered document still owns its drafts, pending requests and session sockets.
    const canInteract = () => bridge.current === current && hasFocus()
    const beginPicker = (signal: AbortSignal) => {
      if (!canInteract() || signal.aborted) return
      const request = routeFocus.current?.begin()
      if (!request) return
      const selection = AbortSignal.any([signal, request.signal])
      // The system picker can still hold Android window focus when it returns.
      return {
        signal: selection,
        isCurrent: () => bridge.current === current && request.isCurrent() && !selection.aborted,
      }
    }
    let browserVisible = false
    let welcomed = false
    const mutations = bindSessionMutations(client)
    let background = AppState.currentState === 'background'
    const current = createWorkspaceBridge({
      client, credential, projectRoot, drafts,
      canStartPhone: !!startPhone,
      canHandoff: canInteract,
      post(event) {
        if (bridge.current !== current) return
        void post(event)
        // Restored tabs can connect before navigation is ready.
        if (event.type === 'welcome') {
          welcomed = true
          mutations.welcome((sessionId, state) => {
            if (bridge.current === current) return post({ type: 'sessionInvalidated', sessionId, state })
          })
          if (background) void post({ type: 'visibility', active: false })
        }
      },
      socketFactory: hostLinks.get(client.host)?.socketFactory ?? nativeSocketFactory,
      onPhoneActivity() {
        if (bridge.current === current && routeFocus.current && AppState.currentState === 'background') refresh()
      },
      onDispose() {
        clearTimeout(timeout)
        change.remove()
        mutations.dispose()
        if (bridge.current !== current) return
        bridge.current = null
        releaseNetwork()
        routeFocus.current?.invalidate()
        releaseWorkspace.current?.()
        releaseWorkspace.current = undefined
        backEnabled.current = false
      },
      startup(ready) {
        clearTimeout(timeout)
        if (!ready) return fail()
        mutations.ready()
        releaseWorkspace.current ??= bindWorkspaceSettings(host, (tab, control) => {
          current.dismissBrowser()
          void post({ type: 'settings', tab, control })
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
        syncNetwork()
      },
      setBackEnabled(enabled) { backEnabled.current = enabled },
      navigate(page, section) {
        if (!canInteract()) return
        if (page === 'phone') {
          if (host !== phoneId) void startPhone?.()
        } else if (page === 'settings') {
          router.push({ pathname: '/settings', params: { source: 'workspace', ...(section && { section }) } })
        } else if (page === 'activity') {
          router.push({ pathname: '/activity', params: { host } })
        } else router.push(`/${page}`)
      },
      openExternal(url) {
        if (!canInteract()) return
        const owner = routeFocus.current
        const target = markdownTarget(url)
        if (target?.kind !== 'external') return
        void Linking.openURL(target.url).catch(() => {
          if (canInteract() && owner === routeFocus.current) Alert.alert('暂时无法打开链接，请稍后重试。')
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
        const request = beginPicker(signal)
        if (!request) return []
        const { pickChatMaterial } = await import('../chatMaterials')
        if (!canInteract() || !request.isCurrent()) return []
        const images = await pickChatMaterial(source, request.signal)
        return request.isCurrent() ? images : []
      },
      async saveExport(file, signal) {
        const request = beginPicker(signal)
        if (!request) return false
        const result = await saveFocusedWorkspaceFile(request, async () => file)
        return !!result && request.isCurrent()
      },
      showBrowser(view) {
        // The viewer's own modal can take window focus while its tabs continue updating.
        if (view && !browserVisible && !canInteract()) return current.dismissBrowser()
        browserVisible = !!view
        setBrowser(view)
      },
    })
    bridge.current = current
    const transition = foregroundTransitions(AppState.currentState)
    const change = AppState.addEventListener('change', state => {
      if (bridge.current !== current) return
      const visibility = transition(state)
      if (visibility) {
        background = visibility === 'left'
        if (welcomed) void post({ type: 'visibility', active: !background })
      }
      syncNetwork()
    })
    return current.dispose
  }, [NativeView, client, credential, host, projectRoot, drafts, post, startPhone, fail, hasFocus, releaseNetwork, syncNetwork, refresh])

  // Native routes cover the document. Only the focused screen handles back and holds the activity scope.
  useFocusEffect(useCallback(() => {
    if (!NativeView) return
    const owner = new FocusedRequests()
    owner.focus()
    routeFocus.current = owner
    syncNetwork()
    const release = holdActivityScope()
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!backEnabled.current || !bridge.current || !hasFocus() || routeFocus.current !== owner) return false
      void post({ type: 'back' })
      return true
    })
    return () => {
      routeFocus.current = null
      network.current?.()
      owner.blur()
      bridge.current?.dismissBrowser()
      back.remove()
      release()
    }
  }, [NativeView, holdActivityScope, post, hasFocus, syncNetwork]))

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
