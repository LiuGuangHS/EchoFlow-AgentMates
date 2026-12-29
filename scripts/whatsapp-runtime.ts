import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

export function whatsAppRuntimeAssets(): string[] {
  const adapters = createRequire(new URL('../adapters/package.json', import.meta.url))
  const baileys = createRequire(adapters.resolve('@whiskeysockets/baileys'))
  return [join(dirname(baileys.resolve('baileys-core')), 'wasm')]
}
