/**
 * 网络换了（Wi-Fi ↔ 蜂窝、断网后又连上）：旧套接字多半已经不通，
 * 却要等心跳漏掉才发现（15–30 秒）。立即通知变化，等网络稳定后再探活。
 */
export type NetworkSnapshot = { type?: string; isConnected?: boolean }
export type NetworkSubscribe = (listener: (state: NetworkSnapshot) => void) => { remove(): void }
type NetworkWatch = {
  (): void
  baselineReady: Promise<void> | undefined
  resume(): NetworkWatch
}
type Timers = {
  set(callback: () => void, delay: number): unknown
  clear(handle: unknown): void
}
const defaultTimers: Timers = {
  set: (callback, delay) => setTimeout(callback, delay),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}
/** 切网时系统往往连着报好几次状态，等它稳定下来再探。 */
export const NETWORK_SETTLE_MS = 1000

function snapshot({ type, isConnected }: NetworkSnapshot): NetworkSnapshot {
  return { type, isConnected: type === 'NONE' ? false : isConnected }
}

const differs = (a: NetworkSnapshot, b: NetworkSnapshot) =>
  a.type !== b.type || a.isConnected !== b.isConnected

/**
 * `readCurrent` 读一次当前网络作基线（expo-network 的 getNetworkStateAsync）。
 * 原生那边只在第一个订阅者到来时开始观察并报一次当前状态，之后订阅的拿不到这一次：
 * 没有基线时，第一次真实的切网会被当成基线吞掉。
 */
export function watchNetwork(
  subscribe: NetworkSubscribe,
  onSettled: () => void,
  timers: Timers = defaultTimers,
  readCurrent?: () => Promise<NetworkSnapshot>,
  onImmediateChange?: () => void,
  lastKnown?: NetworkSnapshot
): NetworkWatch {
  let previous: NetworkSnapshot | undefined
  /** 基线读到之前收到的第一次报告：可能只是重报当前状态，也可能已经是一次变化。 */
  let early: NetworkSnapshot | undefined
  let baselineFailed = false
  let stopped = false
  let pending: unknown
  const changed = (state: NetworkSnapshot) => {
    onImmediateChange?.()
    // 断网时探也探不通；等网络回来那一次再探。
    timers.clear(pending)
    pending = undefined
    if (stopped || state.isConnected === false) return
    pending = timers.set(() => {
      pending = undefined
      onSettled()
    }, NETWORK_SETTLE_MS)
  }
  const subscription = subscribe((state) => {
    if (stopped) return
    const next = snapshot(state)
    const before = previous ?? lastKnown
    previous = next
    if (before) {
      if (differs(before, next)) {
        early = undefined
        changed(next)
      }
    } else if (baselineFailed) changed(next)
    else if (readCurrent) early = next
  })
  const baselineReady = readCurrent?.()
    .then((state) => {
      if (stopped) return
      const baseline = snapshot(state)
      if (!previous) {
        previous = baseline
        // 同一文档恢复订阅时，后台的变化可能只体现在当前快照里。
        if (lastKnown && differs(lastKnown, baseline)) changed(baseline)
      } else if (early && differs(baseline, early)) changed(early)
      early = undefined
    })
    .catch(() => {
      if (stopped) return
      // 读不到基线时，首个报告无论先到还是后到都可能是切网。
      baselineFailed = true
      if (early) changed(early)
      early = undefined
    })
  const stop: NetworkWatch = Object.assign(() => {
    if (stopped) return
    stopped = true
    timers.clear(pending)
    subscription.remove()
  }, {
    baselineReady,
    resume(): NetworkWatch {
      if (!stopped) return stop
      // 旧订阅尚未核对过的首报不能带入新订阅。
      const confirmed = early ? undefined : previous ?? lastKnown
      return watchNetwork(subscribe, onSettled, timers, readCurrent, onImmediateChange, confirmed)
    },
  })
  return stop
}
