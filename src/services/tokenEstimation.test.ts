import Anthropic from '@anthropic-ai/sdk'
import type { BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime'
import { describe, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { getModelStrings, resetModelStringsForTestingOnly, setModelStrings } from '../bootstrap/state.js'
import { createAttachmentMessage } from '../utils/attachments.js'
import { clearBetasCaches } from '../utils/betas.js'
import * as log from '../utils/log.js'
import { createUserMessage, normalizeMessagesForAPI } from '../utils/messages.js'
import * as bedrock from '../utils/model/bedrock.js'
import { CLAUDE_SONNET_4_5_CONFIG } from '../utils/model/configs.js'
import * as api from './api/claude.js'
import * as clients from './api/client.js'
import {
  countTokensViaHaikuFallback,
  countTokensWithAPI,
  roughTokenCountEstimation,
  roughTokenCountEstimationForContent,
  roughTokenCountEstimationForMessages,
} from './tokenEstimation.js'
import * as vcr from './vcr.js'
import { OPENAI_REASONING_ENVELOPE_PREFIX } from '../utils/openAIReasoningEnvelope.js'

test('a client without countTokens returns unknown without reporting an SDK failure', async () => {
  const client = new Anthropic({
    apiKey: 'fixture-only',
    fetch: async () => Response.json({ input_tokens: 13 }),
  })
  using replay = spyOn(vcr, 'withTokenCountVCR').mockImplementation((_, _tools, count) => count())
  using makeClient = spyOn(clients, 'getAnthropicClient').mockResolvedValue(client)
  using errors = spyOn(log, 'logError').mockImplementation(() => {})

  expect(await countTokensWithAPI('supported')).toBe(13)
  Object.defineProperty(client.beta.messages, 'countTokens', { value: undefined })
  expect(await countTokensWithAPI('unsupported')).toBeNull()
  expect(makeClient).toHaveBeenCalledTimes(2)
  expect(errors).not.toHaveBeenCalled()
})

test('token fallback strips search fields and keeps paired toolset and cache metadata', async () => {
  const requests: BetaMessageParam[][] = []
  const client = new Anthropic({
    apiKey: 'fixture-only',
    fetch: async (_, init) => {
      requests.push(JSON.parse(String(init?.body)).messages)
      return Response.json({
        usage: { input_tokens: 4, cache_creation_input_tokens: 2, cache_read_input_tokens: 1 },
      })
    },
  })
  using makeClient = spyOn(clients, 'getAnthropicClient').mockResolvedValue(client)
  using metadata = spyOn(api, 'getAPIMetadata').mockReturnValue({ user_id: 'fixture-only', session_id: 'fixture' })
  const call = {
    type: 'tool_use', id: 'call', name: 'Read', input: {}, toolset_name: 'files',
    cache_control: { type: 'ephemeral', ttl: '1h' },
  } as const
  const text = { type: 'text', text: 'ok' } as const
  const result = {
    type: 'tool_result', tool_use_id: call.id, toolset_name: call.toolset_name,
    cache_control: { type: 'ephemeral' },
  } as const
  const search = { type: 'tool_use', id: 'legacy', name: 'ToolSearch', input: {} } as const
  const reference = { type: 'tool_reference', tool_name: 'Read' } as const
  const history: BetaMessageParam[] = [
    { role: 'assistant', content: [{ ...call, caller: { type: 'direct' } }, search] },
    { role: 'user', content: [
      { ...result, content: [reference, text] },
      { type: 'tool_result', tool_use_id: search.id, content: [reference] },
    ] },
  ]
  const before = structuredClone(history)
  expect(await countTokensViaHaikuFallback(history, [])).toBe(7)
  expect(requests).toEqual([[
    { role: 'assistant', content: [call, search] },
    { role: 'user', content: [
      { ...result, content: [text] },
      { type: 'tool_result', tool_use_id: search.id, content: [{ type: 'text', text: '[tool references]' }] },
    ] },
  ]])
  expect(history).toEqual(before)
})

describe('Bedrock CountTokens', () => {
  const id = 'anthropic.claude-sonnet-4-5-20250929-v1:0'
  const arn = `arn:aws:bedrock:us-west-2::foundation-model/${id}`
  const profile = `arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.${id}`
  const application = 'arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/abc123456789'

  for (const { name, model, lookup, expectedId, status } of [
    { name: 'foundation ARN', model: `${arn}[1m]`, lookup: null, expectedId: arn },
    { name: 'foundation ID', model: id, lookup: null, expectedId: id },
    { name: 'profile ARN', model: profile, lookup: profile, expectedId: id },
    { name: 'default profile', model: undefined, lookup: CLAUDE_SONNET_4_5_CONFIG.bedrock, expectedId: id },
    { name: 'unresolved profile', model: application, lookup: application, expectedId: null },
    { name: 'runtime rejection', model: arn, lookup: null, expectedId: arn, status: 400 },
  ]) {
    test(name, async () => {
      const previous = { ...process.env }
      const models = getModelStrings()
      const requests: string[] = []
      using server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request) {
          requests.push(`${request.method} ${new URL(request.url).pathname}`)
          return status === 400
            ? Response.json({ message: 'invalid input' }, { status })
            : Response.json({ inputTokens: 37 })
        },
      })
      using profiles = spyOn(bedrock, 'getBedrockInferenceProfiles').mockResolvedValue([])
      using backing = spyOn(bedrock, 'getInferenceProfileBackingModel').mockResolvedValue(lookup ? expectedId : null)
      using create = spyOn(bedrock, 'createBedrockRuntimeClient')
      using destroy = spyOn(BedrockRuntimeClient.prototype, 'destroy')
      const dir = await mkdtemp(join(tmpdir(), 'bedrock-count-'))
      try {
        const env = createSandboxedTestEnvironment(dir, {
          NODE_ENV: 'production', // Exercise the SDK instead of a token-count VCR fixture.
          CLAUDE_CODE_SIMPLE: '1',
          CLAUDE_CODE_USE_BEDROCK: '1',
          CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1',
          AWS_EC2_METADATA_DISABLED: 'true',
          AWS_REGION: 'us-west-2',
          ANTHROPIC_BEDROCK_BASE_URL: server.url.origin,
          ...(model && { ANTHROPIC_MODEL: model }),
        })
        for (const key of Object.keys(process.env)) delete process.env[key]
        Object.assign(process.env, env)
        resetModelStringsForTestingOnly()
        clearBetasCaches()

        const count = await countTokensWithAPI('count this message')
        expect(backing.mock.calls).toEqual(lookup ? [[lookup]] : [])
        expect(requests).toEqual(expectedId ? [`POST /model/${encodeURIComponent(expectedId)}/count-tokens`] : [])
        expect(count).toBe(expectedId && !status ? 37 : null)
        expect(create).toHaveBeenCalledTimes(expectedId ? 1 : 0)
        expect(destroy).toHaveBeenCalledTimes(expectedId ? 1 : 0)
      } finally {
        clearBetasCaches()
        if (models) setModelStrings(models)
        else resetModelStringsForTestingOnly()
        for (const key of Object.keys(process.env)) delete process.env[key]
        Object.assign(process.env, previous)
        await rm(dir, { recursive: true, force: true })
      }
    })
  }
})

describe('roughTokenCountEstimationForContent', () => {
  test('counts the surviving text beside a damaged tool result entry', () => {
    const restored = JSON.parse(`[{
      "type":"tool_result", "tool_use_id":"search",
      "content":[null, {"type":"text","text":"查找工具"}]
    }]`)
    expect(roughTokenCountEstimationForContent(restored)).toBe(4)
  })

  test('does not treat OpenAI encrypted reasoning bytes as plaintext tokens', () => {
    const data = `${OPENAI_REASONING_ENVELOPE_PREFIX}${JSON.stringify({
      id: 'rs_test',
      summary: [{ type: 'summary_text', text: 'visible summary' }],
      encrypted_content: 'x'.repeat(400_000),
    })}`

    expect(
      roughTokenCountEstimationForContent([
        { type: 'redacted_thinking', data },
      ]),
    ).toBe(4)
  })

  test('keeps estimating non-OpenAI redacted thinking payloads', () => {
    expect(
      roughTokenCountEstimationForContent([
        { type: 'redacted_thinking', data: 'x'.repeat(400) },
      ]),
    ).toBe(100)
  })

  test('counts CJK text at about one token per character instead of chars/4', () => {
    // 1,000 Han characters. Real tokenizers charge ~0.6-1.2 tokens each; the
    // chars/4 rule said 250, which kept relays without usage from ever
    // reaching the auto-compact threshold.
    const chinese = '上下文压缩估算'.repeat(100) + '中文'.repeat(150)
    expect(chinese.length).toBe(1_000)

    expect(roughTokenCountEstimationForContent(chinese)).toBe(1_000)
    expect(
      roughTokenCountEstimationForContent([{ type: 'text', text: chinese }]),
    ).toBe(1_000)
  })

  test('covers kana, hangul, extension A, compatibility ideographs and full-width punctuation', () => {
    const samples = [
      'ひらがな', // hiragana
      'カタカナ', // katakana
      '한국어문장', // hangul syllables
      '㐀䶵', // CJK extension A
      '豈﨎', // CJK compatibility ideographs
      '，。！？「」、（）', // full-width / CJK punctuation
    ]
    for (const sample of samples) {
      expect(roughTokenCountEstimationForContent(sample)).toBe(sample.length)
    }
  })

  test('keeps chars/4 for non-CJK text and splits mixed text by script', () => {
    expect(roughTokenCountEstimationForContent('x'.repeat(400))).toBe(100)
    // 400 ASCII chars -> 100 tokens, plus 200 Han characters -> 200 tokens.
    const mixed = 'abcd'.repeat(100) + '中文'.repeat(100)
    expect(roughTokenCountEstimationForContent(mixed)).toBe(300)
  })

  test('counts CJK inside tool input, tool results and thinking', () => {
    const chinese = '读取文件'.repeat(50) // 200 Han characters
    expect(
      roughTokenCountEstimationForContent([
        { type: 'tool_result', tool_use_id: 't1', content: chinese },
      ]),
    ).toBe(200)
    expect(
      roughTokenCountEstimationForContent([
        { type: 'thinking', thinking: chinese, signature: '' },
      ]),
    ).toBe(200)
    // name + JSON input: 'Bash' + '{"command":"' + 200 Han + '"}'
    // -> (4 + 12 + 2) ASCII chars / 4 rounds to 5, plus 200.
    expect(
      roughTokenCountEstimationForContent([
        { type: 'tool_use', id: 't1', name: 'Bash', input: { command: chinese } },
      ]),
    ).toBe(205)
  })

  test('leaves the image and document estimate unchanged', () => {
    expect(
      roughTokenCountEstimationForContent([
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: '图'.repeat(10_000) },
        },
      ]),
    ).toBe(2_000)
  })
})

describe('roughTokenCountEstimationForMessages', () => {
  test.each(['null', '[null]'])(
    'skips the same broken todo reminder as API normalization on resume (content=%s)',
    content => {
      const broken = createAttachmentMessage({
        type: 'todo_reminder', content: JSON.parse(content), itemCount: 0,
      })
      const prompt = createUserMessage({ content: 'continue from the valid part' })
      const history = [broken, prompt]
      const normalized = normalizeMessagesForAPI(history)
      expect(normalized).toEqual([prompt])
      expect(roughTokenCountEstimationForMessages(history)).toBe(
        roughTokenCountEstimationForMessages(normalized),
      )
    },
  )

  test('does not underestimate a Chinese conversation', () => {
    const question = '请帮我分析这个项目的上下文压缩为什么没有触发'.repeat(20)
    const answer = '自动压缩依赖用量统计，中转站没有返回用量时只能靠本地估算。'.repeat(20)
    const messages = [
      { type: 'user', message: { content: question } },
      { type: 'assistant', message: { content: [{ type: 'text', text: answer }] } },
    ]

    expect(roughTokenCountEstimationForMessages(messages)).toBe(
      question.length + answer.length,
    )
  })
})

describe('roughTokenCountEstimation', () => {
  test('keeps its chars/bytesPerToken semantics for file size limits', () => {
    // File-read limits depend on this exact ratio; only the conversation
    // estimate is CJK-aware.
    expect(roughTokenCountEstimation('中文'.repeat(100))).toBe(50)
    expect(roughTokenCountEstimation('中文'.repeat(100), 2)).toBe(100)
  })
})
