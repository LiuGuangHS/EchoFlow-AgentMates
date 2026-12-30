import '../../../preload.ts'
import { beforeEach, expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import { getFlagSettingsInline, setFlagSettingsInline } from '../../bootstrap/state.js'
import { getAutoMemPath, isAutoMemoryEnabled } from '../../memdir/paths.js'
import { FILE_UNEXPECTEDLY_MODIFIED_ERROR } from '../../tools/FileEditTool/constants.js'
import { createAssistantAPIErrorMessage, createAssistantMessage, createUserMessage } from '../../utils/messages.js'
import { settingsChangeDetector } from '../../utils/settings/changeDetector.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { forkTool, receipt, withMemoryFork, writeRequest } from '../__tests__/memoryFork.js'
import * as growthbook from '../analytics/growthbook.js'
import { executeExtractMemories, initExtractMemories } from './extractMemories.js'

beforeEach(initExtractMemories)

test('disabling automatic memory cancels the active and queued extraction through a quick re-enable', () => withMemoryFork(async fork => {
  const previous = getFlagSettingsInline()
  delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY
  const toggle = (enabled: boolean) => {
    setFlagSettingsInline({ ...previous, autoMemoryEnabled: enabled })
    settingsChangeDetector.notifyChange('flagSettings')
  }
  const topic = join(getAutoMemPath(), 'topic.md')
  const decisions: string[] = []
  try {
    toggle(true)
    fork.output = [writeRequest('old', topic), receipt('old')]
    fork.beforeReply = async () => {
      fork.beforeReply = undefined
      await executeExtractMemories({
        ...fork.context,
        messages: [...fork.context.messages, createUserMessage({ content: 'Queued before disable' })],
      }, fork.append)
      toggle(false)
      decisions.push(isAutoMemoryEnabled() ? 'enabled' : 'disabled')
      toggle(true)
      decisions.push(await fork.read(topic))
    }
    await executeExtractMemories(fork.context, fork.append)
    expect(decisions).toEqual(['disabled', 'deny'])
    expect(fork.notices).toEqual([])
    expect(fork.calls).toHaveLength(1)
    expect(fork.calls[0]?.overrides?.abortController?.signal.aborted).toBe(true)
    expect(fork.context.toolUseContext.abortController.signal.aborted).toBe(false)

    fork.context.messages.push(createUserMessage({ content: 'New authorized turn' }))
    fork.output = [writeRequest('new', topic), receipt('new')]
    await executeExtractMemories(fork.context, fork.append)
    expect(fork.calls).toHaveLength(2)
    expect(fork.prompt).toContain('~2 messages')
    expect(fork.notices).toMatchObject([{ writtenPaths: [topic] }])
    toggle(false)
    expect(fork.calls[1]?.overrides?.abortController?.signal.aborted).toBe(false)
  } finally {
    setFlagSettingsInline(previous)
    settingsChangeDetector.notifyChange('flagSettings')
  }
}))

test('a silent disable observed by tool admission retires the extraction through re-enable', () => withMemoryFork(async fork => {
  const previous = getFlagSettingsInline()
  delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY
  const topic = join(getAutoMemPath(), 'topic.md')
  const decisions: string[] = []
  try {
    fork.beforeReply = async () => {
      for (const enabled of [true, false, true]) {
        setFlagSettingsInline({ ...previous, autoMemoryEnabled: enabled })
        resetSettingsCache()
        decisions.push(await fork.read(topic))
      }
    }
    await executeExtractMemories(fork.context, fork.append)
    expect(decisions).toEqual(['allow', 'deny', 'deny'])
    expect(fork.context.toolUseContext.abortController.signal.aborted).toBe(false)
  } finally {
    setFlagSettingsInline(previous)
    resetSettingsCache()
  }
}))

test('only a confirmed main-thread memory write suppresses extraction', () => withMemoryFork(async fork => {
  const { context, calls } = fork
  const topic = join(getAutoMemPath(), 'topic.md')
  context.messages.push(writeRequest('failed', topic), receipt('other'), receipt('failed', true))
  await executeExtractMemories(context)
  expect(calls).toHaveLength(1)
  context.messages.push(writeRequest('pending', topic))
  await executeExtractMemories(context)
  expect(calls).toHaveLength(2)
  context.messages.push(writeRequest('changed', topic), receipt('changed', false, join(fork.cwd, 'notes.md')))
  await executeExtractMemories(context)
  expect(calls).toHaveLength(3)
  context.messages.push(writeRequest('saved', topic), receipt('saved', false, topic))
  await executeExtractMemories(context)
  expect(calls).toHaveLength(3)
  context.messages.push(createUserMessage({ content: 'Next turn' }))
  await executeExtractMemories(context)
  expect(fork.prompt).toContain('~1 messages')
}))

test('a trailing turn keeps both sides of a partially rejected main write', () => withMemoryFork(async fork => {
  const { context } = fork
  fork.beforeReply = async () => {
    fork.beforeReply = undefined
    context.messages.push(
      writeRequest('ok', join(getAutoMemPath(), 'topic.md')), receipt('ok'),
      writeRequest('failed', join(getAutoMemPath(), 'second.md')), receipt('failed', true),
    )
    await executeExtractMemories(context)
  }
  await executeExtractMemories(context)
  expect(fork.calls).toHaveLength(2)
  expect(fork.calls[0]!.cacheSafeParams.forkContextMessages).toHaveLength(1)
  expect(fork.prompt).toContain('~4 messages')
}))

test('a retained write after compaction cannot acknowledge a new turn', () => withMemoryFork(async fork => {
  const old = [writeRequest('saved', join(getAutoMemPath(), 'old.md')), receipt('saved')]
  fork.context.messages.push(...old, createUserMessage({ content: 'Old cursor' }))
  await executeExtractMemories(fork.context)
  expect(fork.calls).toHaveLength(0)
  fork.context.messages = [
    createUserMessage({ content: 'Summary', isCompactSummary: true }),
    ...old,
    createUserMessage({ content: 'New preference' }),
  ]
  await executeExtractMemories(fork.context)
  expect(fork.calls).toHaveLength(1)
  expect(fork.prompt).toContain('~4 messages')
}))

test('a hook-rewritten write and its direct retry use the final target without replaying extraction', () => withMemoryFork(async fork => {
  const request = { file_path: join(getAutoMemPath(), 'requested.md'), content: 'notes' }
  const actual = { ...request, file_path: join(getAutoMemPath(), 'actual.md') }
  const second = { ...request, file_path: join(getAutoMemPath(), 'second.md') }
  const decisions: string[] = []
  fork.beforeReply = async () => {
    decisions.push(await forkTool(fork, 'initial', 'Write', request, {
      updatedInput: actual, error: FILE_UNEXPECTEDLY_MODIFIED_ERROR,
    }))
    decisions.push(await forkTool(fork, 'read', 'Read', { file_path: actual.file_path }))
    decisions.push(await forkTool(fork, 'retry', 'Write', actual))
    decisions.push(await forkTool(fork, 'another', 'Write', request, { updatedInput: second }))
  }
  await executeExtractMemories(fork.context, fork.append)
  expect(decisions).toEqual(['allow', 'allow', 'allow', 'allow'])
  expect(fork.notices).toMatchObject([{ writtenPaths: [actual.file_path, second.file_path] }])
  await executeExtractMemories(fork.context, fork.append)
  expect(fork.calls).toHaveLength(1)
}))

test('replayed parent edits do not keep a successful extraction pending', () => withMemoryFork(async fork => {
  const edit = writeRequest('project', join(fork.cwd, 'index.ts'), 'Edit')
  const result = receipt('project')
  fork.context.messages.push(edit, result)
  const path = join(getAutoMemPath(), 'topic.md')
  fork.output = [{ ...edit }, { ...result }, writeRequest('save', path), receipt('save')]
  await executeExtractMemories(fork.context, fork.append)
  await executeExtractMemories(fork.context, fork.append)
  expect(fork.calls).toHaveLength(1)
  expect(fork.notices).toMatchObject([{ writtenPaths: [path] }])
}))

test('partial extraction reports confirmed topics once and retries the unacknowledged range', () => withMemoryFork(async fork => {
  const first = join(getAutoMemPath(), 'one.md')
  const second = join(getAutoMemPath(), 'two.md')
  fork.output = [
    writeRequest('a', first), writeRequest('b', second),
    receipt('b', true), receipt('a'), receipt('a'),
    writeRequest('index', join(getAutoMemPath(), 'MEMORY.md')), receipt('index'),
  ]
  await executeExtractMemories(fork.context, fork.append)
  expect(fork.notices).toHaveLength(1)
  expect(fork.notices).toMatchObject([{ subtype: 'memory_saved', writtenPaths: [first] }])
  fork.context.messages.push(createUserMessage({ content: 'More context' }))
  fork.output = [
    writeRequest('fail', second), receipt('fail', true),
    writeRequest('retry', second, 'Edit'), receipt('retry'),
  ]
  await executeExtractMemories(fork.context, fork.append)
  expect(fork.prompt).toContain('~2 messages')
  expect(fork.notices).toMatchObject([{ writtenPaths: [first] }, { writtenPaths: [second] }])
  fork.context.messages.push(createUserMessage({ content: 'Next turn' }))
  fork.output = []
  await executeExtractMemories(fork.context, fork.append)
  expect(fork.prompt).toContain('~1 messages')
}))

test.each(['cancelled', 'api-error', 'unmatched'] as const)(
  'extractor keeps its cursor and emits no success when %s',
  reason => withMemoryFork(async fork => {
    const { context } = fork
    const request = writeRequest('late', join(getAutoMemPath(), 'late.md'))
    if (reason === 'cancelled') {
      fork.beforeReply = async () => { context.toolUseContext.abortController.abort() }
      fork.output = [request, receipt('late')]
    } else if (reason === 'api-error') {
      fork.output = [createAssistantAPIErrorMessage({ content: 'Offline' })]
    } else {
      fork.output = [request, receipt('unrelated')]
    }
    await executeExtractMemories(context, fork.append)
    expect(fork.notices).toEqual([])
    fork.beforeReply = undefined
    fork.output = []
    context.toolUseContext.abortController = new AbortController()
    context.messages.push(createUserMessage({ content: 'Next turn' }))
    await executeExtractMemories(context, fork.append)
    expect(fork.prompt).toContain('~2 messages')
  }),
)

test('missing results, rejected tools and API failures preserve the cursor under turn throttling', () => withMemoryFork(async fork => {
  const topic = join(getAutoMemPath(), 'topic.md')
  let turns = 2
  using gates = spyOn(growthbook, 'getFeatureValue_CACHED_MAY_BE_STALE')
    .mockImplementation(<T>(key: string, fallback: T): T => {
      if (key === 'tengu_bramble_lintel') return turns as T
      if (key === 'tengu_passport_quail') return true as T
      return fallback
    })
  const run = () => executeExtractMemories(fork.context, fork.append)
  fork.output = [writeRequest('missing', topic), receipt('wrong')]
  await run()
  expect(fork.calls).toHaveLength(0)
  await run()
  expect(fork.calls).toHaveLength(1)
  fork.context.messages.push(createUserMessage({ content: 'Second' }))
  fork.output = [writeRequest('denied', topic), receipt('denied', true)]
  await run()
  expect(fork.calls).toHaveLength(1)
  await run()
  expect(fork.prompt).toContain('~2 messages')
  turns = 1
  fork.output = [createAssistantAPIErrorMessage({ content: 'Offline' })]
  await run()
  fork.context.messages.push(createUserMessage({ content: 'Third' }))
  fork.output = [createAssistantMessage({ content: 'Nothing to save' })]
  await run()
  expect(fork.prompt).toContain('~3 messages')
  expect(fork.notices).toEqual([])
  fork.context.messages.push(createUserMessage({ content: 'Fourth' }))
  await run()
  expect(fork.prompt).toContain('~1 messages')
}))

test('the extraction fork only reads the selected memory, even with a shared transcript slug', () => withMemoryFork(async fork => {
  const decisions: string[] = []
  fork.beforeReply = async () => {
    decisions.push(await fork.read(join(getAutoMemPath(), 'topic.md')))
    decisions.push(await fork.read(join(fork.other, 'notes.md')))
  }
  await executeExtractMemories(fork.context)
  expect(fork.calls).toHaveLength(1)
  expect(decisions).toEqual(['allow', 'deny'])
  expect(fork.calls[0]?.overrides?.requireCanUseTool).toBe(true)
}))

test('the fork checks scope before edit validation and honors explicit read rules', () => withMemoryFork(async fork => {
  const { toolUseContext } = fork.context
  const path = join(getAutoMemPath(), 'topic.md')
  toolUseContext.setAppState(state => ({
    ...state,
    toolPermissionContext: {
      ...state.toolPermissionContext,
      alwaysDenyRules: { policySettings: ['Read'] },
      alwaysAskRules: { policySettings: ['Write'] },
    },
  }))
  await executeExtractMemories(fork.context)
  expect(await fork.read(path)).toBe('deny')
  expect(await forkTool(fork, 'ask', 'Write', { file_path: path, content: 'notes' })).toBe('deny')
  const edit = fork.calls[0]!.overrides!.options!.tools.find(tool => tool.name === 'Edit')!
  const result = await edit.validateInput!(
    { file_path: join(fork.other, 'notes.md'), old_string: 'a', new_string: 'b' },
    toolUseContext,
  )
  expect(result).toMatchObject({ result: false, message: 'Outside background memory scope' })
}))

test('a stream failure after a confirmed edit reports the topic but keeps the range retryable', () => withMemoryFork(async fork => {
  const topic = join(getAutoMemPath(), 'partial.md')
  fork.output = [writeRequest('saved', topic, 'Edit'), receipt('saved')]
  fork.streamError = new Error('Stream interrupted')
  await executeExtractMemories(fork.context, fork.append)
  expect(fork.notices).toMatchObject([{ writtenPaths: [topic] }])
  fork.context.messages.push(createUserMessage({ content: 'Next turn' }))
  fork.streamError = undefined
  fork.output = []
  await executeExtractMemories(fork.context, fork.append)
  expect(fork.prompt).toContain('~2 messages')
  expect(fork.notices).toHaveLength(1)
}))
