import React, {
  createContext,
  useContext,
  useCallback,
  useRef,
  useEffect,
  useMemo,
  useState,
} from 'react'
import { Alert, AppState, Platform } from 'react-native'
import AsyncStorage from '@react-native-async-storage/async-storage'
import * as SecureStore from 'expo-secure-store'
import { getRandomBytes } from 'expo-crypto'
import AgentMatesDuty from '../../modules/agentmates-duty'
import { Drafts, HostRepository, type Registry, type Storage } from './storage'
import { PushRegistrationCoordinator } from './pushRegistrations'
import { PushTokens } from './pushProvider'
import { BackgroundDuty } from './backgroundDuty'
import { getDevicePushToken, getExpoPushToken } from './devicePushToken'
import { createApiClient } from './api'
import { localRuntime } from '../../modules/echoflow-local-runtime'
import { openPhone, phoneId, type PhoneRuntime } from '../core/localRuntime'
import { hostLinks } from '../core/hostLink'
import { sessionHistory } from '../core/historyCache'
import { clearHostPendingTasks } from '../core/pendingTask'
import { clearHostComposers } from '../ui/chat/queue'
import { recoverHostAddress, type AddressNotice, type AddressRecovery } from './hostAddress'
import type { Host } from '../core/types'
import { h5CredentialValue, resolveH5Session, type H5Storage } from '../core/h5Session'
import { h5Location, isH5 } from './h5'

// Web is a review surface. Tokens deliberately disappear when its document reloads.
const memory = new Map<string, string>()
const secrets: Storage =
  Platform.OS === 'web'
    ? {
        getItem: async (key) => memory.get(key) ?? null,
        setItem: async (key, value) => {
          memory.set(key, value)
        },
        removeItem: async (key) => {
          memory.delete(key)
        },
      }
    : {
        getItem: SecureStore.getItemAsync,
        setItem: SecureStore.setItemAsync,
        removeItem: SecureStore.deleteItemAsync,
      }
const repository = new HostRepository(AsyncStorage, secrets)
const storedCredential = async (id: string) => (await repository.credential(id)) || null
export const pushRegistrations = new PushRegistrationCoordinator(secrets)
export const pushTokens = new PushTokens(secrets, {
  random: getRandomBytes,
  device: getDevicePushToken,
  expo: getExpoPushToken,
})
/** The Android foreground service that pulls alerts from computers registered via `desktop`. */
export const backgroundDuty = new BackgroundDuty(
  Platform.OS === 'android' ? AgentMatesDuty : null
)
const phoneSelection = 'agentmates.phone.selected'
const android = Platform.OS === 'android' ? localRuntime : null
const runtime = android?.available ? android : null
const workspaceAvailable = android?.workspaceAvailable === true
const workspaceStorage: Storage | undefined = workspaceAvailable && android?.getWorkspaceItem && android.setWorkspaceItem
  ? {
      getItem: key => android.getWorkspaceItem!(key),
      setItem: (key, value) => android.setWorkspaceItem!(key, value),
      removeItem: key => android.setWorkspaceItem!(key, null),
    }
  : undefined

type AddressOutcome = 'verified' | 'obsolete' | 'retry'

type AppContextValue = {
  workspaceAvailable?: boolean
  startPhone?: () => Promise<boolean>
  phoneBusy?: boolean
  phoneError?: string
  phoneProject?: string
  phoneInstance?: string
  registry: Registry
  ready: boolean
  error: string
  drafts: Drafts
  /** The stored credential; `null` when there is none. An H5 page may use `''` (cookie or loopback). */
  credential(id: string): Promise<string | null>
  add(host: Host, credential: string, signal?: AbortSignal): Promise<void>
  select(id: string): Promise<void>
  remove(id: string): Promise<void>
  recoverAddress?(notice: AddressNotice, signal: AbortSignal): Promise<AddressOutcome>
  addressRecovery?: ReadonlyMap<string, { issuedAt: number; status?: AddressRecovery }>
}
const Context = createContext<AppContextValue | null>(null)

export function AppProvider({ children }: React.PropsWithChildren) {
  useEffect(() => {
    const listener = AppState.addEventListener('memoryWarning', () => sessionHistory.clear())
    return () => listener.remove()
  }, [])
  return isH5 ? <H5AppProvider>{children}</H5AppProvider> : <NativeAppProvider>{children}</NativeAppProvider>
}

function NativeAppProvider({ children }: React.PropsWithChildren) {
  useEffect(() => {
    if (Platform.OS !== 'android') return
    let disposed = false
    let stop: (() => void) | undefined
    void import('./androidUpdates').then(module => {
      if (!disposed) stop = module.startAndroidUpdateChecks()
    }).catch(() => {})
    return () => {
      disposed = true
      stop?.()
    }
  }, [])
  const [registry, setRegistry] = useState<Registry>({
    version: 1,
    hosts: [],
    selectedId: null,
  })
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const [drafts] = useState(() => new Drafts(workspaceStorage, reason => {
    if (reason === 'attachment') {
      Alert.alert('部分草稿附件已丢失', '已保留草稿文字。请在发送前重新添加缺少的附件。')
    } else {
      Alert.alert('无法保存工作区', '请检查手机剩余空间。关闭应用前，请保留当前草稿。')
    }
  }))
  const [addressRecovery, setAddressRecovery] = useState(new Map<string, { issuedAt: number; status?: AddressRecovery }>())
  const [phone, setPhone] = useState<PhoneRuntime>()
  const [phoneSelected, setPhoneSelected] = useState(false)
  const [phoneBusy, setPhoneBusy] = useState(false)
  const [phoneError, setPhoneError] = useState('')
  const opening = useRef(false)
  const targetVersion = useRef(0)
  const selectionWrite = useRef(Promise.resolve())
  const saveSelection = useCallback((version: number, local: boolean) => {
    const write = selectionWrite.current.then(async () => {
      if (version !== targetVersion.current) return
      try {
        if (local) await AsyncStorage.setItem(phoneSelection, '1')
        else await AsyncStorage.removeItem(phoneSelection)
      } catch (failure) {
        const saved = await AsyncStorage.getItem(phoneSelection)
        if (saved !== (local ? '1' : null)) throw failure
      }
    })
    selectionWrite.current = write.catch(() => {})
    return write
  }, [])
  const startPhone = useCallback(async () => {
    if (!runtime || opening.current) return false
    const version = ++targetVersion.current
    opening.current = true
    setPhoneBusy(true)
    setPhoneError('')
    try {
      const connection = await openPhone(runtime, createApiClient)
      if (version !== targetVersion.current) return false
      await saveSelection(version, true)
      if (version !== targetVersion.current) return false
      setPhone(connection)
      setPhoneSelected(true)
      return true
    } catch {
      if (version === targetVersion.current) setPhoneError('手机运行环境启动失败，请重试或切换设备。')
      return false
    } finally {
      opening.current = false
      setPhoneBusy(false)
    }
  }, [saveSelection])
  // The picker reloads all registry records, even when returning to the same computer.
  // Keep that host's identity so a matching credential can reuse its live document.
  const applyRegistry = (next: Registry) => {
    setRegistry(current => {
      if (!workspaceAvailable || current.selectedId !== next.selectedId) return next
      const selected = current.hosts.find(host => host.id === current.selectedId)
      if (!selected) return next
      const hosts = next.hosts.map(host =>
        host.id === selected.id && JSON.stringify(host) === JSON.stringify(selected) ? selected : host
      )
      return { ...next, hosts }
    })
  }
  const chooseComputer = async (saving: Promise<Registry>, pairing = false) => {
    const version = ++targetVersion.current
    const next = await saving
    applyRegistry(next)
    if (version !== targetVersion.current) return
    if (runtime) {
      try {
        await saveSelection(version, false)
      } catch {
        if (version !== targetVersion.current) return
        if (!pairing) throw new Error('切换电脑失败，请重试。')
        setPhoneError('电脑配对已保存，切换失败。请点首页顶部的设备名，在“切换设备”中重试。')
        return
      }
      if (version !== targetVersion.current) return
    }
    setPhoneSelected(false)
    setPhoneError('')
  }
  const activeRegistry = useMemo(() => {
    if (!phoneSelected) return registry
    return { ...registry, selectedId: phoneId, hosts: phone ? [phone.host, ...registry.hosts] : registry.hosts }
  }, [registry, phone, phoneSelected])
  const credential = useCallback(async (id: string) =>
    id === phoneId ? phone?.credential ?? null : storedCredential(id), [phone?.credential])
  useEffect(() => {
    if (!phoneSelected || !runtime || !phone) return
    let listening = true
    const listener = AppState.addEventListener('change', state => {
      if (state !== 'active' || opening.current) return
      const version = targetVersion.current
      // A killed child gets a new receipt. Never replay a request on the new process.
      void runtime.start().then(current => {
        if (listening && version === targetVersion.current && current.instanceId !== phone.instanceId) void startPhone()
      }).catch(() => {
        if (listening && version === targetVersion.current) setPhoneError('本机服务已停止，请重新连接。')
      })
    })
    return () => {
      listening = false
      listener.remove()
    }
  }, [phoneSelected, phone, startPhone])
  const recoverAddress = useMemo(() => async (notice: AddressNotice, signal: AbortSignal): Promise<AddressOutcome> => {
    if (!ready || error || signal.aborted) return 'retry'
    const host = registry.hosts.find(item => item.id === notice.hostId)
    if (!host || host.auth !== 'remote') return 'obsolete'
    const pairing = repository.pairingSignal(host.id)
    const { fetch } = await import('expo/fetch')
    if (pairing.aborted || signal.aborted) return 'retry'
    const duty = Platform.OS === 'android' ? AgentMatesDuty : null
    const next = await recoverHostAddress(host, notice, repository, fetch, {
      signal,
      onCommitted: duty?.reconcileAddress
        ? (origin, credential) => duty.reconcileAddress?.(host.id, origin, notice.addressProof, credential)
        : undefined,
      onMoved: (origin, credential, stillCurrent) => {
        if (!duty) return
        if (duty.retireAddress) {
          backgroundDuty.retireAddress(host.id, origin, notice.addressProof, credential, pairing)
        } else if (stillCurrent && !duty.pendingAddresses) backgroundDuty.set(host.id, undefined)
      },
      onStatus: (status, issuedAt) => setAddressRecovery(current => {
        if (pairing.aborted || (current.get(host.id)?.issuedAt ?? 0) > issuedAt) return current
        return new Map(current).set(host.id, { status, issuedAt })
      }),
    })
    if (pairing.aborted) return 'retry'
    // Preserve the proof across restarts until the previous worker has retired.
    const pending = signal.aborted || backgroundDuty.retirementPending(host.id, notice.addressProof)
    if (!next) return pending ? 'retry' : 'obsolete'
    const updated = next.hosts.find(item => item.id === host.id)!
    if (updated.url !== host.url) hostLinks.forget(host.id)
    setRegistry(current => pairing.aborted ? current : ({
      ...current,
      hosts: current.hosts.map(item => item.id === updated.id &&
        (item.addressUpdatedAt ?? 0) < updated.addressUpdatedAt! ? updated : item),
    }))
    return pending ? 'retry' : 'verified'
  }, [ready, error, registry.hosts])
  useEffect(() => {
    let disposed = false
    let retry = false
    const restore = async () => {
      retry = false
      const version = targetVersion.current
      try {
        const saved = await repository.load()
        const selection = runtime && await AsyncStorage.getItem(phoneSelection)
        if (disposed || version !== targetVersion.current) return
        setRegistry(saved)
        setError('')
        // A saved computer stays selected even if it is offline. Only a fresh
        // standalone install defaults to this phone.
        if (runtime && (selection === '1' || (selection === null && !saved.hosts.length))) {
          setPhoneSelected(true)
          await startPhone()
        }
      } catch (failure) {
        if (disposed) return
        retry = true
        setError(failure instanceof Error && failure.message ? failure.message : '主机列表无法读取，原始数据已保留')
      } finally {
        if (!disposed) setReady(true)
      }
    }
    void restore()
    // The background service mutes its alerts while the app itself is on screen,
    // and can only (re)start from the foreground.
    backgroundDuty.setAppActive(AppState.currentState === 'active')
    const listener = AppState.addEventListener('change', (state) => {
      backgroundDuty.setAppActive(state === 'active')
      if (state === 'active' && retry) void restore()
    })
    return () => {
      disposed = true
      listener.remove()
    }
  }, [startPhone])
  useEffect(() => {
    if (!ready || error) return
    backgroundDuty.retain(registry.hosts.map((host) => host.id))
    // A removed computer's direct-connection link must stop signaling on every
    // foreground and network change.
    hostLinks.retain(registry.hosts.map((host) => host.id))
  }, [ready, error, registry.hosts])
  return (
    <Context.Provider
      value={{
        registry: activeRegistry,
        workspaceAvailable,
        startPhone: runtime ? startPhone : undefined,
        phoneBusy,
        phoneError,
        phoneProject: phone?.workDir,
        phoneInstance: phone?.instanceId,
        ready,
        error,
        drafts,
        credential,
        recoverAddress,
        addressRecovery,
        add: async (host, credential, signal) => {
          if (error) throw new Error(error)
          await chooseComputer(repository.add(host, credential, signal), true)
        },
        select: (id) => chooseComputer(repository.select(id)),
        remove: async (id) => {
          const host = registry.hosts.find((value) => value.id === id)
          if (!host) return
          const credential = await repository.credential(id)
          const client = credential ? createApiClient(host, credential) : null
          // Not on unmount: Android unmounts React when the activity goes away,
          // exactly when the background connection has to keep running.
          applyRegistry(
            await pushRegistrations.removeHost(
              id,
              client,
              () => repository.remove(id),
              () => backgroundDuty.set(id, undefined)
            )
          )
          setAddressRecovery(current => {
            const remaining = new Map(current)
            remaining.delete(id)
            return remaining
          })
          void pushTokens.forget(id).catch(() => {})
          // The unregister request above may have created this computer's link.
          hostLinks.forget(id)
          // Invalidate old routes before their cleanup can write back during storage I/O.
          clearHostComposers(id)
          clearHostPendingTasks(id)
          sessionHistory.forgetHost(id)
          await drafts.removeHost(id).catch(() => {
            Alert.alert('电脑已移除', '手机上的工作区数据清理失败。')
          })
        },
      }}
    >
      {children}
    </Context.Provider>
  )
}
/**
 * The page the computer serves to phone browsers: that computer is the only
 * one. Its connection was set up by the desktop H5 entry (token page or remote
 * pairing); without one the page goes back there.
 */
function H5AppProvider({ children }: React.PropsWithChildren) {
  const [state, setState] = useState<{
    registry: Registry
    credential: string | null
    ready: boolean
  }>({ registry: { version: 1, hosts: [], selectedId: null }, credential: null, ready: false })
  const [error, setError] = useState('')
  const [drafts] = useState(() => new Drafts())
  useEffect(() => {
    const controller = new AbortController()
    resolveH5Session({
      location: h5Location(),
      storage: safeLocalStorage(),
      fetch: (url, init) => fetch(url, init),
      signal: controller.signal,
    })
      .then((result) => {
        if (controller.signal.aborted) return
        if ('entry' in result) {
          window.location.replace(result.entry)
          return
        }
        setState({
          registry: { version: 1, hosts: [result.host], selectedId: result.host.id },
          credential: h5CredentialValue(result.credential),
          ready: true,
        })
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure))
      })
    return () => controller.abort()
  }, [])
  const value = useMemo<AppContextValue>(() => {
    const unsupported = async () => {
      throw new Error('网页版只连接打开它的这台电脑')
    }
    return {
      registry: state.registry,
      ready: state.ready,
      error,
      drafts,
      credential: async (id) =>
        state.registry.hosts.some((host) => host.id === id) ? state.credential : null,
      add: unsupported,
      select: unsupported,
      remove: unsupported,
    }
  }, [state, error, drafts])
  return <Context.Provider value={value}>{children}</Context.Provider>
}

function safeLocalStorage(): H5Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function useApp() {
  const context = useContext(Context)
  if (!context) throw new Error('AppProvider is missing')
  return context
}
export function useConnection(id?: string) {
  const { registry, credential: credentialOf, phoneInstance, workspaceAvailable, drafts } = useApp()
  const host = registry.hosts.find(
    (item) => item.id === (id ?? registry.selectedId)
  )
  // Reselecting the current computer must still recheck its stored credential.
  const selection = workspaceAvailable && host?.id === registry.selectedId ? registry : undefined
  const [restored, setRestored] = useState<{
    host: Host
    credential: string | null
    issue: 'missing' | 'unavailable' | null
    message: string
  } | null>(null)
  // Forget the previous selection before rendering any new host-bound client.
  if (restored && restored.host !== host) setRestored(null)
  useEffect(() => {
    if (!host) return
    let alive = true
    let active = AppState.currentState === 'active'
    let resolved = false
    let generation = 0
    let retries = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const restore = async () => {
      if (!alive || !active || resolved) return
      const attempt = ++generation
      const current = () => alive && active && attempt === generation
      try {
        const credential = await credentialOf(host.id)
        if (!current()) return
        // Restore native drafts before navigation decides whether the WebView can own this target.
        const tasks = credential && drafts.native(host.id)
        if (tasks) {
          await tasks.load()
          if (!current()) return
        }
        resolved = true
        setRestored({
          host,
          credential,
          issue: credential === null ? 'missing' : null,
          message: credential === null ? '未找到这台电脑的连接凭据，请检查手机上的连接设置' : '',
        })
      } catch {
        if (!current()) return
        // A locked/unavailable secret store says nothing about server authorization.
        setRestored({
          host,
          credential: null,
          issue: 'unavailable',
          message: '暂时无法读取连接凭据，请解锁手机后重试',
        })
        const delay = [1000, 3000, 10000][retries++]
        if (delay !== undefined) timer = setTimeout(() => void restore(), delay)
      }
    }
    const listener = AppState.addEventListener('change', (state) => {
      const next = state === 'active'
      if (active === next) return
      active = next
      generation++
      clearTimeout(timer)
      if (active) {
        retries = 0
        void restore()
      }
    })
    void restore()
    return () => {
      alive = false
      clearTimeout(timer)
      listener.remove()
    }
  }, [host, credentialOf, selection, drafts])
  const current = restored?.host === host ? restored : null
  const credential = current?.credential ?? undefined
  const localInstance = host?.id === phoneId ? phoneInstance : undefined
  const client = useMemo(
    () =>
      host && credential !== undefined
        ? createApiClient(host, credential, localInstance)
        : null,
    [host, credential, localInstance]
  )
  return {
    host,
    client,
    credential,
    error: current?.message ?? '',
    credentialIssue: current?.issue ?? null,
  }
}
