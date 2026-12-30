import Anthropic from '@anthropic-ai/sdk'
import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import * as clients from '../../services/api/client.js'
import * as auth from '../auth.js'
import * as debug from '../debug.js'
import { getModelCapability, refreshModelCapabilities } from './modelCapabilities.js'

test('clients without model listing keep cached capabilities without reporting a fetch failure', async () => {
  const previous = { ...process.env }
  const dir = await mkdtemp(join(tmpdir(), 'model-capabilities-'))
  try {
    const env = createSandboxedTestEnvironment(dir, { USER_TYPE: 'ant', PATH: previous.PATH ?? '' })
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, env)

    const model = { id: 'fixture-model', max_input_tokens: 8192, max_tokens: 1024 }
    const client = new Anthropic({
      apiKey: 'fixture-only',
      fetch: async () => Response.json({ data: [model], has_more: false }),
    })
    using makeClient = spyOn(clients, 'getAnthropicClient').mockResolvedValue(client)
    using subscriber = spyOn(auth, 'isClaudeAISubscriber').mockReturnValue(false)
    using log = spyOn(debug, 'logForDebugging').mockImplementation(() => {})

    await refreshModelCapabilities()
    expect(getModelCapability(model.id)).toEqual(model)

    Object.defineProperty(client.models, 'list', { value: undefined })
    await refreshModelCapabilities()
    Object.defineProperty(client, 'models', { value: undefined })
    await refreshModelCapabilities()
    expect(makeClient).toHaveBeenCalledTimes(3)
    expect(getModelCapability(model.id)).toEqual(model)
    expect(log.mock.calls.filter(([message]) => message.startsWith('[modelCapabilities] fetch failed'))).toEqual([])

    makeClient.mockRejectedValueOnce(new Error('fixture unavailable'))
    await refreshModelCapabilities()
    expect(log).toHaveBeenCalledWith('[modelCapabilities] fetch failed: fixture unavailable')
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, previous)
    await rm(dir, { recursive: true, force: true })
  }
})
