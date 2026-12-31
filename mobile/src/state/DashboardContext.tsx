import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type PropsWithChildren,
} from 'react'
import { AppState } from 'react-native'
import { useConnection } from './AppContext'
import { isAppForeground } from '../core/appVisibility'
import { foregroundGate } from '../core/foregroundGate'
import { brandCopy } from '../ui/brandCopy'
import { connectionCopy } from '../ui/connect/connectionErrors'
import {
  DashboardPoller,
  loadDashboardSnapshot,
  type DashboardFailure,
  type DashboardSnapshot,
} from '../core/dashboardSync'

export type { DashboardFailure, DashboardSnapshot } from '../core/dashboardSync'
type DashboardView = {
  /**
   * 这台电脑最后一份成功的快照。出错或过期时仍保留（只在内存里），
   * 用 fresh / failure 判断它是否还能代表电脑当前的状态。
   */
  snapshot: DashboardSnapshot | null
  loading: boolean
  fresh: boolean
  error: string
  failure: DashboardFailure | null
}

const empty: DashboardView = {
  snapshot: null,
  loading: false,
  fresh: false,
  error: '',
  failure: null,
}

const Context = createContext<DashboardView & {
  refresh(): void
  /**
   * 聊天页聚焦期间调用：只轮询运行状态，不再反复拉整份会话列表。返回释放函数。
   */
  holdActivityScope(): () => void
}>({
  ...empty,
  refresh() {},
  holdActivityScope: () => () => {},
})

function dashboardError(message: string, kind?: DashboardFailure): Pick<DashboardView, 'error' | 'failure'> {
  if (!message && !kind) return { error: '', failure: null }
  const failure = kind ?? 'failed'
  if (failure === 'slow') {
    const copy = connectionCopy()
    return { error: message === '连接不太稳定，正在重试' ? copy.retry : copy.resync, failure }
  }
  const copy = brandCopy().diagnostics
  return { error: copy[failure === 'offline' ? 'unreachable' : failure], failure }
}

export function DashboardProvider({ children }: PropsWithChildren) {
  const { client } = useConnection()
  const [state, setState] = useState<{ owner: DashboardPoller | null; view: DashboardView }>({
    owner: null, view: empty,
  })
  // A phone restart or credential rotation can retain the registry ID. Each
  // connection owns its poller, including callbacks held by a previous screen.
  const { poller, refresh, holdActivityScope } = useMemo(() => {
    function update(patch: Partial<DashboardView>) {
      setState(current => current.owner === poller
        ? { owner: current.owner, view: { ...current.view, ...patch } }
        : current)
    }
    const poller = client ? new DashboardPoller(client, {
      snapshot: snapshot => update({ snapshot }),
      loading: loading => update({ loading }),
      fresh: fresh => update({ fresh }),
      error: (message, kind) => update(dashboardError(message, kind)),
    }, undefined, loadDashboardSnapshot, foregroundGate) : null
    const holds = new Set<symbol>()
    return {
      poller,
      refresh: () => poller?.refresh(),
      holdActivityScope() {
        const token = Symbol('activity')
        holds.add(token)
        poller?.setScope('activity')
        return () => {
          if (holds.delete(token) && !holds.size) poller?.setScope('full')
        }
      },
    }
  }, [client])

  if (state.owner !== poller) setState({ owner: poller, view: empty })

  // Stop before a child releases its activity scope in passive cleanup.
  // Start after children have had a chance to hold the foreground gate.
  useLayoutEffect(() => () => poller?.stop(), [poller])
  useEffect(() => {
    if (!poller) return
    poller.start(isAppForeground(AppState.currentState))
    const listener = AppState.addEventListener('change', (state) =>
      poller.setActive(isAppForeground(state))
    )
    return () => listener.remove()
  }, [poller])

  const current = state.owner === poller ? state.view : empty
  return (
    <Context.Provider value={{ ...current, refresh, holdActivityScope }}>
      {children}
    </Context.Provider>
  )
}
export function useDashboard() {
  return useContext(Context)
}
