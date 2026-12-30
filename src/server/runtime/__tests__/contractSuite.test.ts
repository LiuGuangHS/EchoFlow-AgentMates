import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { createFakeDshShapedDriver, createFakeMinimalDriver, createMemoryContractDriver } from '../__fixtures__/fakeDrivers.js'
import { runRuntimeContractSuite, runRuntimeCapabilitySuite, runScriptedTurn, startContractDriver } from '../__fixtures__/contractSuite.js'
import type { RuntimeEvent } from '../contract.js'
import { createDshDriver } from '../dshDriver.js'

runRuntimeContractSuite('fake dsh-shaped', createFakeDshShapedDriver)
runRuntimeContractSuite('fake minimal', createFakeMinimalDriver)

for (const [label, factory] of [
  ['scripted dsh-shaped fixture', createFakeDshShapedDriver],
  ['scripted minimal fixture (shared implementation)', createFakeMinimalDriver],
] as const) {
  runRuntimeCapabilitySuite(label, factory, { text: 'hello', approval: 'ask', usage: 'usage' })
}
runRuntimeCapabilitySuite('independent memory fixture, not a production engine', createMemoryContractDriver, {
  text: 'ordinary text', approval: 'approval fixture', usage: 'usage fixture',
})
const acpFixture = join(import.meta.dir, '..', '__fixtures__', 'fixtureAcpAgent.ts')
runRuntimeContractSuite('acp fixture', () => createDshDriver({
  resolveCommand: installation => {
    expect(installation).toMatchObject({ engineId: 'dsh', driverId: 'dsh-acp', executablePath: process.execPath })
    return [installation.executablePath, acpFixture, JSON.stringify({ contractScript: true })]
  },
}))

describe('the two fakes are interchangeable', () => {
  test('produce the same contract events for the same script', async () => {
    const streams: ReturnType<typeof stripVolatile>[][] = []
    for (const makeDriver of [createFakeDshShapedDriver, createFakeMinimalDriver]) {
      const connection = await startContractDriver(makeDriver(), 'run-1')
      const session = await connection.openSession({ sessionId: 'session-1', cwd: '/tmp' })
      streams.push((await runScriptedTurn(session, 'hello')).map(stripVolatile))
      await connection.close()
    }
    expect(streams[0]).toEqual(streams[1])
  })
})

function stripVolatile(event: RuntimeEvent) {
  const { eventId, at, ...rest } = event
  if ('native' in rest) {
    const { native, ...stable } = rest
    return stable
  }
  return rest
}
