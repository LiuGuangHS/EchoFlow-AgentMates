import { requireNativeView } from 'expo'
import { router, useFocusEffect } from 'expo-router'
import { useCallback, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { BackHandler, View, type ViewProps } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useApp, useConnection } from '../../state/AppContext'
import { useDashboard } from '../../state/DashboardContext'
import { nativeSocketFactory } from '../../state/api'
import { hostLinks } from '../../core/hostLink'
import { phoneId } from '../../core/localRuntime'
import type { ApiClient } from '../../core/client'
import { createWorkspaceBridge } from '../../core/workspaceBridge'
import { Button, InlineError, Loading, ScreenView } from '../kit'
import { Dashboard } from './Dashboard'
import type { WorkspaceEvent } from '../../../../src/shared/phoneWorkspace'

type WorkspaceView = { postMessage(data: string): Promise<void> }
type NativeProps = ViewProps & {
  ref: Ref<WorkspaceView>
  onMessage(event: { nativeEvent: { data: string } }): void
  onFailure(): void
}

export function WorkspaceHome() {
  const { host, client, credential, error } = useConnection()
  // A document sends hello only once. A new client (including a credential
  // rotation on the same device) needs a new document and its own channel.
  const [binding, setBinding] = useState({ client, revision: 0 })
  const revision = binding.client === client ? binding.revision : binding.revision + 1
  if (binding.client !== client) setBinding({ client, revision })
  if (error || !host) return <Dashboard />
  if (!client || !credential) return <ScreenView><Loading /></ScreenView>
  return (
    <ConnectedWorkspace
      key={revision}
      client={client}
      credential={credential}
    />
  )
}

function ConnectedWorkspace({ client, credential }: { client: ApiClient; credential: string }) {
  const { startPhone, phoneProject } = useApp()
  const { holdActivityScope } = useDashboard()
  const [NativeView] = useState(() => requireNativeView<NativeProps>('EchoFlowLocalRuntime'))
  const [failed, setFailed] = useState(false)
  const view = useRef<WorkspaceView>(null)
  const backEnabled = useRef(false)
  const bridge = useRef<ReturnType<typeof createWorkspaceBridge> | null>(null)
  const post = useCallback((event: WorkspaceEvent) => {
    const target = view.current
    if (target) void target.postMessage(JSON.stringify(event)).catch(() => {
      if (view.current === target) setFailed(true)
    })
  }, [])

  useLayoutEffect(() => {
    if (failed) return
    backEnabled.current = false
    const timeout = setTimeout(() => setFailed(true), 30000)
    const current = createWorkspaceBridge({
      client, credential, post,
      projectRoot: phoneProject,
      socketFactory: hostLinks.get(client.host)?.socketFactory ?? nativeSocketFactory,
      startup(ready) {
        clearTimeout(timeout)
        if (!ready) setFailed(true)
      },
      setBackEnabled(enabled) { backEnabled.current = enabled },
      navigate(page) {
        if (page === 'phone') void startPhone?.()
        else if (page === 'settings') router.push({ pathname: '/settings', params: { source: 'workspace' } })
        else router.push(`/${page}`)
      },
      openFiles(id) {
        router.push({ pathname: '/files', params: { host: client.host.id, id, tab: 'all' } })
      },
    })
    bridge.current = current
    return () => {
      clearTimeout(timeout)
      current.dispose()
      bridge.current = null
    }
  }, [client, credential, phoneProject, startPhone, post, failed])

  useFocusEffect(useCallback(() => {
    if (failed) return
    const release = holdActivityScope()
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!backEnabled.current) return false
      post({ type: 'back' })
      return true
    })
    return () => {
      back.remove()
      release()
    }
  }, [failed, post, holdActivityScope]))

  if (failed) {
    return (
      <ScreenView>
        <View style={{ flex: 1, justifyContent: 'center', gap: 12, paddingHorizontal: 24 }}>
          <InlineError text={client.host.name + '的工作区加载失败。'} />
          <Button title="重新打开工作区" onPress={async () => {
            if (client.host.id === phoneId && !await startPhone?.()) return
            setFailed(false)
          }} />
          <Button title="切换设备" variant="plain" onPress={() => router.push('/hosts')} />
          <Button title="打开手机任务面板" variant="plain" onPress={() => router.push('/dashboard')} />
        </View>
      </ScreenView>
    )
  }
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
