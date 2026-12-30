import type { TranslationKey } from '@/i18n'
import { THEME_MODES, type ThemeMode } from '@/types/settings'

const paletteLabels: Record<ThemeMode, TranslationKey> = {
  white: 'settings.general.appearance.white',
  paper: 'settings.general.appearance.paper',
  'warm-classic': 'settings.general.appearance.warmClassic',
  celadon: 'settings.general.appearance.celadon',
  dark: 'settings.general.appearance.dark',
  'ink-blue': 'settings.general.appearance.inkBlue',
}

export function paletteOptions(translate: (key: TranslationKey) => string, modes: readonly ThemeMode[] = THEME_MODES) {
  return modes.map(value => ({ value, label: translate(paletteLabels[value]) }))
}
