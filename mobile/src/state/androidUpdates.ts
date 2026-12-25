import { AppState } from 'react-native'
import { createAndroidUpdater } from '../../modules/echoflow-android-update'
import type { AndroidUpdater } from '../core/androidUpdate'
import type { UpdateRelay } from '../core/androidUpdateDownload'
import { watchDeviceNetwork } from './api'

export function watchAndroidUpdates(updater: AndroidUpdater, relay?: UpdateRelay, automatic = false) {
  let started = false
  let active = false
  let disposed = false
  const change = (state: string | null) => {
    if (disposed) return
    if (state === 'background' && active) {
      active = false
      updater.pause()
    } else if (state === 'active' && !active) {
      active = true
      if (started) void updater.resume()
      else {
        started = true
        void updater.focus(relay, automatic)
      }
    }
  }
  const listener = AppState.addEventListener('change', change)
  const stopNetwork = watchDeviceNetwork(() => {
    if (active) void updater.networkChanged()
  })
  change(AppState.currentState ?? null)
  return () => {
    if (disposed) return
    disposed = true
    active = false
    listener.remove()
    stopNetwork()
    updater.blur()
  }
}

export function startAndroidUpdateChecks() {
  const updater = createAndroidUpdater(state => {
    if (state.phase !== 'checking' && state.issue !== 'network') queueMicrotask(() => stop())
  })
  if (!updater) return
  const stop = watchAndroidUpdates(updater, undefined, true)
  return stop
}
