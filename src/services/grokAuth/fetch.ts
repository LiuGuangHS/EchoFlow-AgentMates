import { resolvePromptCacheKey } from '../../server/proxy/promptCacheKey.js'
import { anthropicToOpenaiResponses } from '../../server/proxy/transform/anthropicToOpenaiResponses.js'
import { openaiResponsesStreamToAnthropic } from '../../server/proxy/streaming/openaiResponsesStreamToAnthropic.js'
import { openaiResponsesStreamToAnthropicResponse } from '../../server/proxy/streaming/openaiResponsesStreamToAnthropicResponse.js'
import type { AnthropicRequest } from '../../server/proxy/transform/types.js'
import { getFreshGrokGrant } from './refresh.js'
import type { GrokFetch } from './types.js'
import {
  getGrokRuntimeModelCatalog,
  resolveGrokModel,
  resolveGrokReasoningEffort,
} from './models.js'
import { getGrokOAuthGrant, getGrokOAuthTokens, type GrokOAuthGrant } from './storage.js'
import { assertDirectTransportAllowed } from '../localRedactionGuard.js'
import { waitForGrant, type RequestAuthorization } from '../api/requestAuthorization.js'
import { providerErrorHeaders } from '../api/errorUtils.js'

export const GROK_CLI_BASE_URL = 'https://cli-chat-proxy.grok.com/v1'
export const GROK_CLI_API_ENDPOINT = `${GROK_CLI_BASE_URL}/responses`
// The gateway answers HTTP 426 below its minimum (currently 1.0.13). Keep this
// pinned to an official stable release; https://x.ai/cli/stable is the source.
export const GROK_CLI_VERSION = '1.0.46'
export const GROK_CLI_MIN_VERSION = '1.0.13'
export const GROK_OAUTH_DUMMY_KEY = 'grok-oauth-dummy-key'

export function shouldUseGrokAuth(): boolean {
  return !!getGrokOAuthTokens()?.refreshToken
}

// Official interactive UA: `grok-pager/<v> grok-shell/<v> (<os>; <arch>)`, with
// os/arch named the way the Rust client reports them.
export function buildGrokUserAgent(
  version = GROK_CLI_VERSION,
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  const os = platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : platform
  const cpu = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : arch === 'ia32' ? 'x86' : arch
  return `grok-pager/${version} grok-shell/${version} (${os}; ${cpu})`
}

export function buildGrokIdentityHeaders(accessToken: string): Headers {
  return new Headers({
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'X-XAI-Token-Auth': 'xai-grok-cli',
    'x-grok-client-version': GROK_CLI_VERSION,
    // The CLI gateway distinguishes interactive sessions from batch traffic;
    // the official client always declares one.
    'x-grok-client-mode': 'interactive',
    'x-grok-client-identifier': 'grok-pager',
    'x-authenticateresponse': 'authenticate-response',
    'User-Agent': buildGrokUserAgent(),
  })
}

export function buildGrokFetch(
  fetchOverride: GrokFetch | undefined,
  source: string | undefined,
  authorization?: RequestAuthorization,
): GrokFetch {
  const inner = fetchOverride ?? globalThis.fetch
  if (authorization && authorization.generation === undefined) {
    authorization.generation = getGrokOAuthGrant()?.generation ?? null
  }

  return async (input, init) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(String(input))
    const isMessages = url.pathname.endsWith('/v1/messages')
    // Capture the login before the first await, including the redaction check.
    let expectedGeneration = authorization?.generation
    if (isMessages && expectedGeneration === undefined) expectedGeneration = getGrokOAuthGrant()?.generation
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    // Fail closed before ANY passthrough to `inner`. The old placement was
    // after the non-messages early return, which left that path unguarded.
    await assertDirectTransportAllowed()
    if (!isMessages) return inner(input, init)

    const originalBody = await readAnthropicBody(input, init)
    const requestedModel = resolveGrokModel(originalBody.model)
    // One conversation must route to one cache entry, or every turn re-bills
    // the whole prefix. xAI reads it from the body; the CLI proxy also keys its
    // conversation state off a header, so both carry the same identity.
    const cacheKey = resolvePromptCacheKey(originalBody, readSessionId(input, init))
    const { reasoning, ...transformed } = anthropicToOpenaiResponses(
      { ...originalBody, model: requestedModel },
      cacheKey ? { cacheKey } : {},
    )
    const reasoningEffort = resolveGrokReasoningEffort(
      requestedModel,
      reasoning?.effort,
      getGrokRuntimeModelCatalog(),
    )
    // The live Grok catalog can advertise efforts outside the OpenAI enum.
    const transformedBody = {
      ...transformed,
      model: requestedModel,
      stream: true,
      reasoning: reasoningEffort ? { ...reasoning, effort: reasoningEffort } : undefined,
    }

    if (!expectedGeneration) {
      throw new Error(
        'Grok OAuth token is missing or expired. Authorize Grok again in the desktop app.',
      )
    }
    const readGrant = (generation: string, force = false) => waitForGrant(
      () => getFreshGrokGrant({ fetchOverride: inner, expectedGeneration: generation, force }),
      signal,
    )
    let grant = await readGrant(expectedGeneration)
    if (!grant || getGrokOAuthGrant()?.generation !== grant.generation) {
      return Response.json(
        { type: 'error', error: { type: 'api_error', message: 'Grok authorization changed before sending' } },
        { status: 401, headers: { 'x-should-retry': 'false' } },
      )
    }

    void source
    const requestUpstream = async (current: GrokOAuthGrant) => {
      signal?.throwIfAborted()
      if (authorization) authorization.generation = current.generation
      const headers = buildGrokIdentityHeaders(current.tokens.accessToken)
      headers.set('x-grok-model-override', requestedModel)
      if (cacheKey) headers.set('x-grok-conv-id', cacheKey)
      try {
        return await inner(GROK_CLI_API_ENDPOINT, {
          ...init,
          method: 'POST',
          headers,
          body: JSON.stringify(transformedBody),
          signal,
        })
      } catch (error) {
        // The SDK retries thrown transport errors, including ambiguous writes.
        if (signal?.aborted || getGrokOAuthGrant()?.generation === current.generation) throw error
        return new Response('Grok authorization changed during transport. Delivery is unknown.', {
          status: 502, headers: { 'x-should-retry': 'false' },
        })
      }
    }
    let upstream = await requestUpstream(grant)
    if (upstream.status === 401 && upstream.headers.get('x-should-retry') !== 'false') {
      let refreshed: GrokOAuthGrant | null
      try {
        refreshed = await readGrant(grant.generation, true)
      } catch (error) {
        void upstream.body?.cancel().catch(() => {})
        throw error
      }
      if (refreshed && getGrokOAuthGrant()?.generation === refreshed.generation) {
        void upstream.body?.cancel().catch(() => {})
        grant = refreshed
        upstream = await requestUpstream(grant)
      }
    }

    if (!upstream.ok) {
      const errorText = await upstream.text().catch(() => '')
      const stopRetry = upstream.status === 401 || getGrokOAuthGrant()?.generation !== grant.generation
      return Response.json(
        {
          type: 'error',
          error: {
            type: 'api_error',
            message: `Grok upstream returned HTTP ${upstream.status}: ${errorText.slice(0, 500)}`,
          },
        },
        { status: upstream.status, headers: providerErrorHeaders(upstream.headers, stopRetry) },
      )
    }
    if (!upstream.body) {
      return Response.json(
        { type: 'error', error: { type: 'api_error', message: 'Grok upstream returned no stream body' } },
        { status: 502 },
      )
    }

    if (originalBody.stream) {
      return new Response(
        openaiResponsesStreamToAnthropic(upstream.body, requestedModel),
        {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          },
        },
      )
    }

    return Response.json(
      await openaiResponsesStreamToAnthropicResponse(
        upstream.body,
        requestedModel,
      ),
    )
  }
}

/**
 * The CLI stamps its session id on every request as a default header, which is
 * the last-resort cache identity when the body carries no session metadata.
 */
function readSessionId(
  input: RequestInfo | URL,
  init?: RequestInit,
): string | null {
  const header = 'x-claude-code-session-id'
  if (init?.headers) {
    const fromInit = new Headers(init.headers).get(header)
    if (fromInit) return fromInit
  }
  return input instanceof Request ? input.headers.get(header) : null
}

async function readAnthropicBody(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<AnthropicRequest> {
  if (typeof init?.body === 'string') {
    return JSON.parse(init.body) as AnthropicRequest
  }
  if (init?.body instanceof Uint8Array || init?.body instanceof ArrayBuffer) {
    return JSON.parse(new TextDecoder().decode(init.body))
  }
  if (input instanceof Request) {
    return (await input.clone().json()) as AnthropicRequest
  }
  throw new Error('Unable to read Anthropic request body for Grok transformation')
}
