import { expect, spyOn, test } from 'bun:test'
import type { AnyValueMap } from '@opentelemetry/api-logs'
import { type ExportResult, ExportResultCode } from '@opentelemetry/core'
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from '@opentelemetry/sdk-logs'
import axios from 'axios'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as config from '../../utils/config.js'
import * as paths from '../../utils/envUtils.js'
import type { CoreUserData } from '../../utils/user.js'
import { FirstPartyEventLoggingExporter } from './firstPartyEventLoggingExporter.js'
import type { EventMetadata } from './metadata.js'

const core = {
  model: 'fixture', sessionId: 'original-session', userType: '', clientType: 'cli',
  isInteractive: 'true', sweBenchRunId: '', sweBenchInstanceId: '', sweBenchTaskId: '',
  envContext: {
    platform: 'linux', platformRaw: 'linux', arch: 'x64', nodeVersion: 'v22',
    terminal: null, packageManagers: '', runtimes: 'bun', isRunningWithBun: true,
    isCi: false, isClaubbit: false, isClaudeCodeRemote: false, isLocalAgentMode: false,
    isConductor: false, isGithubAction: false, isClaudeCodeAction: false,
    isClaudeAiAuth: true, version: '1', buildTime: '', deploymentEnvironment: 'test',
    tags: 'alpha, beta',
  },
  processMetrics: {
    uptime: 1, rss: 2, heapTotal: 3, heapUsed: 4, external: 0, arrayBuffers: 0,
    constrainedMemory: undefined, cpuUsage: { user: 5, system: 6 }, cpuPercent: undefined,
  },
} satisfies EventMetadata

const user = {
  deviceId: 'device', sessionId: core.sessionId, appVersion: '1', platform: 'linux',
  accountUuid: 'account', email: 'fixture@example.invalid',
  githubActionsMetadata: { actorId: '123' },
} satisfies CoreUserData

function encoded(data: unknown) {
  return Buffer.from(JSON.stringify(data)).toString('base64')
}

async function exportBatch(records: AnyValueMap[], attributeCountLimit = 128) {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'event-export-'))
  using storage = spyOn(paths, 'getClaudeConfigHomeDir').mockReturnValue(dir.path)
  using trust = spyOn(config, 'checkHasTrustDialogAccepted').mockReturnValue(false)
  const memory = new InMemoryLogRecordExporter()
  const provider = new LoggerProvider({
    processors: [new SimpleLogRecordProcessor(memory)],
    logRecordLimits: { attributeCountLimit },
  })
  const exporter = new FirstPartyEventLoggingExporter({
    baseUrl: 'https://fixture.invalid', skipAuth: true,
  })
  const previous = axios.defaults.adapter
  const batches: unknown[] = []
  try {
    axios.defaults.adapter = async request => {
      batches.push(JSON.parse(request.data))
      return { data: {}, status: 200, statusText: 'OK', headers: {}, config: request }
    }
    const logger = provider.getLogger('com.anthropic.claude_code.events')
    for (const attributes of records) logger.emit({ attributes })
    await provider.forceFlush()
    const result = await new Promise<ExportResult>(resolve =>
      exporter.export(memory.getFinishedLogRecords(), resolve),
    )
    expect(result).toEqual({ code: ExportResultCode.SUCCESS })
    expect(batches).toHaveLength(1)
    return batches[0]
  } finally {
    axios.defaults.adapter = previous
    await Promise.all([provider.shutdown(), exporter.shutdown()])
  }
}

function partial(eventName: string, transformError: string) {
  return { event_data: {
    event_name: eventName,
    additional_metadata: encoded({ transform_error: transformError }),
  } }
}

test('invalid OTel metadata cannot discard other events or expose privileged fields', async () => {
  const batch = await exportBatch([
    { event_name: 'missing' },
    { event_name: 'bytes', core_metadata: new Uint8Array([1]), user_metadata: user },
    {
      event_name: 'bad-tags',
      core_metadata: { ...core, envContext: { ...core.envContext, tags: ['private'] } },
      user_metadata: user,
    },
    {
      event_name: 'bad-account', core_metadata: core,
      user_metadata: { ...user, accountUuid: { value: 'private' } },
    },
    {
      event_name: 'normal', event_id: 'id', user_id: user.deviceId,
      core_metadata: core, user_metadata: user,
      event_metadata: { count: 2, _PROTO_skill_name: 'review', _PROTO_future: 'private' },
    },
  ])
  expect(JSON.stringify(batch)).not.toContain('private')
  expect(batch).toMatchObject({
    events: [
      partial('missing', 'core_metadata attribute is missing'),
      partial('bytes', 'core_metadata attribute is invalid'),
      partial('bad-tags', 'core_metadata attribute is invalid'),
      partial('bad-account', 'user_metadata attribute is invalid'),
      {
        event_type: 'ClaudeCodeInternalEvent',
        event_data: {
          event_name: 'normal', event_id: 'id', session_id: core.sessionId, model: core.model,
          device_id: user.deviceId, email: user.email, auth: { account_uuid: user.accountUuid },
          env: { terminal: 'unknown', tags: ['alpha', 'beta'], github_actions_metadata: { actor_id: '123' } },
          process: encoded(core.processMetrics), skill_name: 'review',
          additional_metadata: encoded({ count: 2 }),
        },
      },
    ],
  })
})

test('OTel attribute limits can drop user metadata after retaining core metadata', async () => {
  const batch = await exportBatch([{
    event_name: 'limited', event_id: 'id', core_metadata: core, user_metadata: user,
  }], 3)
  expect(batch).toMatchObject({ events: [{ event_data: {
    event_id: 'id', event_name: 'limited', session_id: core.sessionId,
    additional_metadata: encoded({ transform_error: 'user_metadata attribute is missing' }),
  } }] })
})
