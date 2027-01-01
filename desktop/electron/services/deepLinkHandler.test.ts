import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { ScriptTarget, transpile } from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { encodeConfigPayload } from '../../src/lib/configShare'
import type { ShareableConfig } from '../../src/types/configShare'
import { ELECTRON_IPC_CHANNELS } from '../ipc/channels'
import { DeepLinkHandler, extractDeepLinkFromArgs } from './deepLinkHandler'

const config: ShareableConfig = {
  version: 1,
  source: 'test',
  timestamp: Date.now(),
  config: { providers: [{
    presetId: 'anthropic',
    name: 'Test Provider',
    baseUrl: 'https://api.test.com',
    apiFormat: 'anthropic',
    models: { main: 'opus', haiku: 'haiku', sonnet: 'sonnet', opus: 'opus' },
  }] },
}

describe('deep link handler', () => {
  it('passes the complete authorized callback to login without disturbing a pending import', () => {
    const check = vi.fn()
    const handler = new DeepLinkHandler(vi.fn(), check)
    handler.handle('echoflowcode://config/import?v=1&data=' + encodeConfigPayload(config))
    const callback = 'echoflowcode://oauth/callback?code=fixture%2Dcode&state=' + 's'.repeat(43)
    handler.handle(callback)
    expect(handler.take()).toEqual({ config })
    expect(check).toHaveBeenCalledOnce()
    expect(check).toHaveBeenCalledWith(callback)
  })

  it('accepts the single access-denied result and rejects malformed OAuth callbacks without logging their URL', () => {
    const check = vi.fn()
    const handler = new DeepLinkHandler(vi.fn(), check)
    const state = 's'.repeat(43)
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const denied = 'echoflowcode://oauth/callback?error=access_denied&state=' + state
    handler.handle(denied)
    expect(check).toHaveBeenCalledOnce()
    expect(check).toHaveBeenCalledWith(denied)

    const invalid = [
      'echoflowcode://oauth/callback?code=x&state=' + state + '&state=' + state,
      'echoflowcode://oauth/callback?code=x&code=y&state=' + state,
      'echoflowcode://oauth/callback?code=x&state=' + state + '&extra=y',
      'echoflowcode://oauth/callback?error=server_error&state=' + state,
      'echoflowcode://oauth/callback?code=x&error=access_denied&state=' + state,
      'echoflowcode://oauth/callback?code=x&state=invalid',
      'echoflowcode://other/callback?code=x&state=' + state,
      'echoflowcode:/oauth/callback?code=x&state=' + state,
    ]
    for (const url of invalid) handler.handle(url)
    expect(check).toHaveBeenCalledOnce()
    expect(warning.mock.calls.flat().join(' ')).not.toContain('fixture')
    warning.mockRestore()
  })

  it('keeps oversized and malformed handoffs out of both authorization and config delivery', () => {
    const notify = vi.fn()
    const login = vi.fn()
    const handler = new DeepLinkHandler(notify, login)
    handler.handle('echoflowcode://config/import?v=1&data=' + encodeConfigPayload(config))
    const pending = handler.takeWithReceipt()
    for (const code of ['x'.repeat(2049), 'fixture\ncode', 'x%00y', 'x#']) {
      handler.handle('echoflowcode://oauth/callback?state=' + 's'.repeat(43) + '&code=' + code)
    }
    expect(login).not.toHaveBeenCalled()
    expect(handler.takeWithReceipt()).toEqual(pending)
    expect(notify).toHaveBeenCalledOnce()
  })

  it('accepts only a payload-free app launch and preserves a pending import', () => {
    const notify = vi.fn()
    const handler = new DeepLinkHandler(notify)
    handler.handle('echoflowcode://open')
    expect(notify).not.toHaveBeenCalled()
    handler.handle('echoflowcode://config/import?v=1&data=' + encodeConfigPayload(config))
    handler.handle('echoflowcode://open/')
    expect(handler.take()).toEqual({ config })
    handler.handle('echoflowcode://open?code=unexpected')
    expect(handler.take()).toEqual({ invalid: true })
  })

  it('keeps an import received before the window is ready until the renderer acknowledges it', () => {
    const notify = vi.fn()
    const handler = new DeepLinkHandler(notify)
    const url = `echoflowcode://config/import?v=1&data=${encodeConfigPayload(config)}`

    handler.handle(url)
    expect(notify).toHaveBeenCalledOnce()
    expect(handler.take()).toEqual({ config })
    expect(handler.take()).toEqual({ config })

    handler.ack()
    expect(handler.take()).toBeNull()
  })

  it('does not let an old acknowledgement consume an unread replacement', () => {
    const handler = new DeepLinkHandler(vi.fn())
    const url = 'echoflowcode://config/import?v=1&data=' + encodeConfigPayload(config)
    handler.handle(url)
    expect(handler.take()).toEqual({ config })
    handler.handle(url)
    handler.ack()
    expect(handler.take()).toEqual({ config })
    handler.ack()
    expect(handler.take()).toBeNull()
  })

  it('binds each config import to its receipt across remounts, invalid links and identical arrivals', () => {
    const handler = new DeepLinkHandler(vi.fn())
    const url = 'echoflowcode://config/import?v=1&data=' + encodeConfigPayload(config)
    handler.handle(url)
    const first = handler.takeWithReceipt()!
    expect(first).toEqual({ config, receipt: expect.any(Number) })
    expect(handler.takeWithReceipt()).toEqual(first)
    handler.handle('echoflowcode://unknown')
    handler.ack(first.receipt)
    const invalid = handler.takeWithReceipt()!
    expect(invalid).toEqual({ invalid: true, receipt: expect.any(Number) })
    expect(invalid.receipt).not.toBe(first.receipt)
    handler.handle(url)
    const latest = handler.takeWithReceipt()!
    expect(latest.receipt).not.toBe(first.receipt)
    handler.ack(first.receipt)
    handler.ack(invalid.receipt)
    expect(handler.take()).toEqual({ config })
    handler.ack()
    expect(handler.takeWithReceipt()).toEqual(latest)
    handler.ack(latest.receipt)
    handler.ack(latest.receipt)
    expect(handler.takeWithReceipt()).toBeNull()
  })

  it('only serves config import reads and acknowledgements from the live main frame', () => {
    const main = readFileSync(resolve(__dirname, '../main.ts'), 'utf8')
    const start = main.indexOf('const canReceiveConfigImport =')
    const source = main.slice(start, main.indexOf('ipcMain.on(', start))
    const handlers = new Map<string, (event: unknown, payload?: unknown) => unknown>()
    const sender = { mainFrame: {} }
    const event = { sender, senderFrame: sender.mainFrame }
    const deepLinkHandler = new DeepLinkHandler(vi.fn())
    const context = {
      mainWindow: { webContents: sender, isDestroyed: () => false }, isQuitting: false,
      deepLinkHandler, ELECTRON_IPC_CHANNELS, registerHandler: handlers.set.bind(handlers),
    }
    runInNewContext(transpile(source, { target: ScriptTarget.ES2022 }), context)
    const take = handlers.get(ELECTRON_IPC_CHANNELS.configImportTake)!
    const ack = handlers.get(ELECTRON_IPC_CHANNELS.configImportAck)!
    const url = 'echoflowcode://config/import?v=1&data=' + encodeConfigPayload(config)
    deepLinkHandler.handle(url)
    const first = take(event, 'withReceipt') as { receipt: number }
    deepLinkHandler.handle(url)
    const latest = take(event, 'withReceipt') as { receipt: number }
    ack(event, first.receipt)
    expect(take(event)).toEqual({ config })
    const foreign = { mainFrame: {} }
    for (const denied of [{ sender: foreign, senderFrame: foreign.mainFrame }, { sender, senderFrame: {} }]) {
      expect(take(denied, 'withReceipt')).toBeNull()
      expect(take(denied)).toBeNull()
      ack(denied, latest.receipt)
    }
    context.isQuitting = true
    expect(take(event)).toBeNull()
    ack(event, latest.receipt)
    context.isQuitting = false
    expect(take(event, 'withReceipt')).toEqual(latest)
    ack(event, latest.receipt)
    expect(take(event)).toBeNull()
  })

  it('replaces malformed links with a safe invalid-link result', () => {
    const handler = new DeepLinkHandler(vi.fn())
    handler.handle('echoflowcode://config/import?v=1&data=broken')
    expect(handler.take()).toEqual({ invalid: true })
  })

  it('extracts protocol links from launch arguments', () => {
    expect(extractDeepLinkFromArgs(['/app', 'echoflowcode://config/import?v=1'])).toBe('echoflowcode://config/import?v=1')
    expect(extractDeepLinkFromArgs(['/app'])).toBeNull()
  })
})
