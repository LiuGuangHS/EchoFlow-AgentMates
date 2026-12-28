import { LEGACY_STORAGE_KEY_MAP } from '../../../src/shared/brandCompatibility'

export const APP_ZOOM_STORAGE_KEY = 'agentmates-app-zoom'
export const LEGACY_UI_ZOOM_STORAGE_KEY = LEGACY_STORAGE_KEY_MAP.uiZoom
export const DEFAULT_APP_ZOOM = 1
export const MIN_APP_ZOOM = 0.5
export const MAX_APP_ZOOM = 2
export const APP_ZOOM_STEP = 0.1
export const APP_ZOOM_CONTROL_STEP = 0.01

export type AppZoomAction = 'in' | 'out' | 'reset'

function roundZoom(value: number): number {
  return Math.round(value * 100) / 100
}

export function normalizeAppZoomLevel(value: unknown): number {
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : DEFAULT_APP_ZOOM
  if (!Number.isFinite(numeric)) return DEFAULT_APP_ZOOM
  return roundZoom(Math.min(Math.max(numeric, MIN_APP_ZOOM), MAX_APP_ZOOM))
}

export function isValidStoredAppZoomLevel(value: string | null): boolean {
  if (value === null) return true
  if (value.trim() === '') return false
  const numeric = Number(value)
  return Number.isFinite(numeric) && numeric >= MIN_APP_ZOOM && numeric <= MAX_APP_ZOOM
}

export function nextAppZoomLevel(current: number, action: AppZoomAction): number {
  if (action === 'reset') return DEFAULT_APP_ZOOM
  const delta = action === 'in' ? APP_ZOOM_STEP : -APP_ZOOM_STEP
  return normalizeAppZoomLevel(roundZoom(current + delta))
}
