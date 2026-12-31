import { expect, mock, spyOn, test } from 'bun:test'
import { getFsImplementation } from '../fsOperations.js'
import * as log from '../log.js'
import * as settings from '../settings/settings.js'
import { loadMarketplacesWithGracefulDegradation } from './marketplaceHelpers.js'
import { getMarketplace } from './marketplaceManager.js'
import type { KnownMarketplace, PluginMarketplace } from './schemas.js'

function registration(name: string): KnownMarketplace {
  const path = `/fixture/${name}.json`
  return { source: { source: 'file', path }, installLocation: path, lastUpdated: '2026-01-01' }
}

test('a registry read failure preserves cached marketplaces and skips blocked sources', async () => {
  const broken = registration('broken')
  const blocked = registration('blocked')
  const cached = registration('cached')
  const catalog: PluginMarketplace = { name: 'cached', owner: { name: 'Fixture' }, plugins: [] }
  const originalCache = getMarketplace.cache
  try {
    getMarketplace.cache = new Map([['cached', Promise.resolve(catalog)]])
    spyOn(settings, 'getSettingsForSource').mockReturnValue({ blockedMarketplaces: [blocked.source] })
    const read = spyOn(getFsImplementation(), 'readFileBytes').mockRejectedValue(new Error('fixture registry unavailable'))
    const report = spyOn(log, 'logError').mockImplementation(() => {})

    const result = await loadMarketplacesWithGracefulDegradation({ broken, blocked, cached })
    expect(result.marketplaces).toEqual([
      { name: 'broken', config: broken, data: null },
      { name: 'cached', config: cached, data: catalog },
    ])
    expect(result.failures).toEqual([
      { name: 'broken', error: expect.stringContaining('fixture registry unavailable') },
    ])
    expect(read).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledTimes(1)
    expect(getMarketplace.cache.has('blocked')).toBe(false)
  } finally {
    getMarketplace.cache = originalCache
    mock.restore()
  }
})
