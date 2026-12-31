import { afterEach, expect, mock, test } from 'bun:test'

const original = { ...await import('./sessionDiscovery.js') }

// The viewer binds discovery when it is imported. Reload both namespaces so
// Bun cannot retain the generated module's marker across different backends.
function resetDiscovery() {
  delete require.cache[require.resolve('./viewer.js')]
  delete require.cache[require.resolve('./sessionDiscovery.js')]
}

afterEach(() => {
  resetDiscovery()
  mock.module('./sessionDiscovery.js', () => original)
})

async function loadViewer(source: object) {
  resetDiscovery()
  mock.module('./sessionDiscovery.js', () => source)
  return (await import('./viewer.js')).discoverAssistantSessions
}

async function bindDiscovery(discoverAssistantSessions: () => Promise<unknown>) {
  const discover = await loadViewer({ discoverAssistantSessions })
  if (!discover) throw new Error('Expected a discovery backend')
  return discover
}

test('viewer discovery is unavailable for the generated module and incomplete or marked backends', async () => {
  expect((await import('./viewer.js')).discoverAssistantSessions).toBeNull()
  const discoverAssistantSessions = mock(async () => [])
  expect(await loadViewer({ __stubMissing: true, discoverAssistantSessions })).toBeNull()
  expect(await loadViewer({})).toBeNull()
  expect(await loadViewer({ discoverAssistantSessions: true })).toBeNull()
  expect(discoverAssistantSessions).not.toHaveBeenCalled()
})

const first = { id: 'session_first', title: 'First' }
const second = { id: 'session_second', title: 'Second' }

test('viewer discovers on demand and preserves empty, single and ordered chooser results', async () => {
  const source = mock(async () => [first, second])
    .mockResolvedValueOnce([]).mockResolvedValueOnce([first])
  const discover = await bindDiscovery(source)
  expect(source).not.toHaveBeenCalled()
  expect(await discover()).toEqual([])
  expect(await discover()).toEqual([first])
  expect(await discover()).toEqual([first, second])
  expect(source).toHaveBeenCalledTimes(3)
})

test.each([
  { name: 'non-array', result: null },
  { name: 'missing session', result: [null] },
  { name: 'invalid second ID', result: [first, { id: 4 }] },
  { name: 'blank ID', result: [{ id: '  ' }] },
  { name: 'missing single entry', result: new Array(1) },
])('viewer rejects $name before automatic selection or installation', async ({ result }) => {
  const discover = await bindDiscovery(async () => result)
  await expect(discover()).rejects.toThrow('Invalid assistant session list.')
})

test('a discovery failure propagates to the viewer startup error handler', async () => {
  const failure = new Error('Offline discovery failed')
  const discover = await bindDiscovery(async () => { throw failure })
  await expect(discover()).rejects.toBe(failure)
})
