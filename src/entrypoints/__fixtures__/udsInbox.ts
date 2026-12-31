import { mock, spyOn } from 'bun:test'
import assert from 'node:assert/strict'
import { writeSync } from 'node:fs'
import { resolve } from 'node:path'
import * as preconnect from '../../utils/apiPreconnect.js'
import * as keychain from '../../utils/secureStorage/keychainPrefetch.js'
import * as mdm from '../../utils/settings/mdm/rawRead.js'

const scenario = process.env.UDS_INBOX_FIXTURE
assert.ok(scenario)
const record = (event: string) => writeSync(2, event + '\n')
spyOn(preconnect, 'preconnectAnthropicApi').mockImplementation(() => {})
spyOn(keychain, 'startKeychainPrefetch').mockImplementation(() => {})
spyOn(mdm, 'startMdmRawRead').mockImplementation(() => {})
const network = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network disabled'))
process.on('exit', () => {
  if (network.mock.calls.length) record('unexpected network request')
})
process.prependListener('unhandledRejection', error => {
  record('unhandled ' + String(error))
  process.exit(1)
})

// Exercise the CLI, queue, QueryEngine, SDK initialization and acknowledgements
// with no listener or provider outside the fixture process.
const { enqueue } = await import('../../utils/messageQueueManager.js')
if (scenario === 'skipped') {
  mock.module('../../setup.js', () => ({ async setup() { record('skipped') } }))
}
if (scenario !== 'shipped' && scenario !== 'skill') {
  let bound: string | undefined
  mock.module('../../utils/udsMessaging.js', () => ({
    ...(scenario === 'marked' && { __stubMissing: true }),
    getDefaultUdsSocketPath: scenario === 'explicit-only' ? undefined : () => {
      record('default')
      return 'default.sock'
    },
    startUdsMessaging: scenario === 'no-start' ? undefined : async (path: string, options: { isExplicit: boolean }) => {
      record(`start ${path} ${options.isExplicit}`)
      await new Promise<void>(done => setImmediate(done))
      if (scenario === 'bind-error') throw new Error('fixture bind error')
      if (scenario === 'unbound') return
      bound = scenario === 'absolute' ? resolve(path) : path
    },
    getUdsMessagingSocketPath: scenario === 'no-getter' ? undefined : () => {
      if (scenario === 'read-error') throw new Error('fixture read error')
      if (scenario === 'foreign') return process.env.CLAUDE_CODE_MESSAGING_SOCKET
      return bound
    },
    setOnEnqueue: scenario === 'no-listener' ? false : (callback: () => void) => {
      record('listen')
      if (scenario === 'listen-error') throw new Error('fixture listen error')
      if (scenario === 'replaced') bound = 'other.sock'
      if (scenario === 'wake' || scenario === 'wake-error') {
        enqueue({ mode: 'prompt', value: 'from inbox', uuid: '720b0149-5915-43b0-a19e-3de84048b4fe' })
        callback()
        if (scenario === 'wake-error') throw new Error('fixture failure after wakeup')
      }
    },
  }))
}

const api = await import('../../services/api/claude.js')
const { createAssistantMessage, normalizeMessagesForAPI } = await import('../../utils/messages.js')
let calls = 0
spyOn(api, 'queryModelWithStreaming').mockImplementation(async function* ({ messages, tools, systemPrompt }) {
  record('model')
  calls++
  if (scenario === 'skill') {
    const content = JSON.stringify(normalizeMessagesForAPI(messages, tools, 'fixture-model'))
    if (calls === 1) {
      assert.ok(tools.some(tool => tool.name === 'Skill'), 'Missing Skill tool')
      assert.ok(!tools.some(tool => tool.name === 'ListPeers'), 'Unexpected peer discovery tool')
      assert.match(content, /Check local fixture files/)
      assert.doesNotMatch(JSON.stringify(systemPrompt), /Relevant skills are automatically surfaced/)
      yield createAssistantMessage({ content: [{
        type: 'tool_use', name: 'Skill', id: 'read_local', input: { skill: 'offline-review' },
      }] })
      return
    }
    assert.match(content, /LOCAL_REVIEW_MARKER/)
  }
  yield createAssistantMessage({ content: 'fixture reply' })
})
