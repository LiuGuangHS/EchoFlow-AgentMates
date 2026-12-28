import { requireNativeView } from 'expo'
import { router, useFocusEffect } from 'expo-router'
import { useCallback, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { Alert, BackHandler, Linking, View, type ViewProps } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import type { WorkspaceEvent } from '../../../../src/shared/phoneWorkspace'
import type { ApiClient } from '../../core/client'
import { hostLinks } from '../../core/hostLink'
import { phoneId } from '../../core/localRuntime'
import { createWorkspaceBridge } from '../../core/workspaceBridge'
import { useApp, useConnection } from '../../state/AppContext'
import { useDashboard } from '../../state/DashboardContext'
import { nativeSocketFactory } from '../../state/api'
import { Button, InlineError, Loading, ScreenView } from '../kit'
import { markdownTarget } from '../chat/markdown'
import { bindWorkspaceSettings } from '../navigation'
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
  const view = useRef<WorkspaceView>(null)
  const bridge = useRef<ReturnType<typeof createWorkspaceBridge> | null>(null)
  const backEnabled = useRef(false)
  const host = client.host.id
  const projectRoot = host === phoneId ? phoneProject : undefined
  const post = useCallback(async (event: WorkspaceEvent) => {
    const target = view.current
    if (!target) return
    try {
      await target.postMessage(JSON.stringify(event))
    } catch {
      if (view.current === target) setFailed(true)
    }
  }, [setFailed])

  useLayoutEffect(() => {
    if (!NativeView) return
    const timeout = setTimeout(() => setFailed(true), 30000)
    let releaseSettings: (() => void) | undefined
    const current = createWorkspaceBridge({
      client, credential, projectRoot, drafts, post,
      socketFactory: hostLinks.get(client.host)?.socketFactory ?? nativeSocketFactory,
      startup(ready) {
        clearTimeout(timeout)
        if (ready) releaseSettings ??= bindWorkspaceSettings(host, tab => void post({ type: 'settings', tab }))
        else setFailed(true)
      },
      setBackEnabled(enabled) { backEnabled.current = enabled },
      navigate(page) {
        if (page === 'phone') {
          if (host !== phoneId) void startPhone?.()
        } else if (page === 'settings') router.push({ pathname: '/settings', params: { source: 'workspace' } })
        else router.push(`/${page}`)
      },
      openExternal(url) {
        const target = markdownTarget(url)
        if (target?.kind !== 'external') return
        void Linking.openURL(target.url).catch(() => {
          if (bridge.current === current) Alert.alert('暂时无法打开链接，请稍后重试。')
        })
      },
      openFiles(id) {
        router.push({ pathname: '/files', params: { host, id, tab: 'all' } })
      },
      openFile(id, path) {
        // useLocalSearchParams decodes the parsed query again. Keep literal %2F and %2E in file names.
        router.push({ pathname: '/file', params: { host, id, path: path.replaceAll('%', '%25') } })
      },
    })
    bridge.current = current
    return () => {
      clearTimeout(timeout)
      releaseSettings?.()
      bridge.current = null
      current.dispose()
    }
  }, [NativeView, client, credential, host, projectRoot, drafts, post, startPhone, setFailed])

  // Native routes cover the document. Only the focused screen handles back and holds the activity scope.
  useFocusEffect(useCallback(() => {
    if (!NativeView) return
    const release = holdActivityScope()
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!backEnabled.current) return false
      void post({ type: 'back' })
      return true
    })
    return () => {
      back.remove()
      release()
    }
  }, [NativeView, holdActivityScope, post]))

  if (!NativeView) return <Dashboard />
  return (
    <SafeAreaView style={{ flex: 1 }}>
      <NativeView
        ref={view}
        style={{ flex: 1 }}
        onMessage={event => bridge.current?.receive(event.nativeEvent.data)}
        onFailure={() => setFailed(true)}
      />
    </SafeAreaView>
  )
}
