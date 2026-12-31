import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { env } from './env.js'
import * as executables from './which.js'

const packageManagerCache = env.getPackageManagers.cache
const runtimeCache = env.getRuntimes.cache

beforeEach(() => {
  env.getPackageManagers.cache = new Map<undefined, Promise<string[]>>()
  env.getRuntimes.cache = new Map<undefined, Promise<string[]>>()
})

afterEach(() => {
  env.getPackageManagers.cache = packageManagerCache
  env.getRuntimes.cache = runtimeCache
})

test('empty or failed executable lookups produce empty environment lists', async () => {
  using lookup = spyOn(executables, 'which').mockResolvedValue(null)
  lookup.mockRejectedValueOnce(new Error('unavailable'))
  expect(await env.getPackageManagers()).toEqual([])
  expect(await env.getRuntimes()).toEqual([])
})

test('environment lists retain probe order and continue after an individual failure', async () => {
  using lookup = spyOn(executables, 'which').mockImplementation(async command => {
    if (command === 'yarn') throw new Error('unavailable')
    return '/fixture/' + command
  })
  expect(await env.getPackageManagers()).toEqual(['npm', 'pnpm'])
  expect(await env.getRuntimes()).toEqual(['bun', 'deno', 'node'])
  expect(lookup.mock.calls.flat()).toEqual(['npm', 'yarn', 'pnpm', 'bun', 'deno', 'node'])
})
