import { expect, spyOn, test } from "bun:test"
import type { BetaToolUnion } from "@anthropic-ai/sdk/resources/beta/messages/messages.mjs"
import { getEmptyToolPermissionContext } from "../../Tool.js"
import { createSyntheticOutputTool, SyntheticOutputTool } from "../../tools/SyntheticOutputTool/SyntheticOutputTool.js"
import { ToolSearchTool } from "../../tools/ToolSearchTool/ToolSearchTool.js"
import * as api from "../../utils/api.js"
import { createSystemMessage, createUserMessage } from "../../utils/messages.js"
import * as toolSchemaCache from "../../utils/toolSchemaCache.js"
import { EMPTY_USAGE } from "./emptyUsage.js"
import {
  buildAzureOpenAIInput,
  parseAzureOpenAIResponse,
  requestAzureOpenAI,
  resolveAzureOpenAIEndpoint,
  resolveAzureOpenAIDeployment,
} from "./azureOpenAI.js"

function mockAzureEndpoint() {
  const previous = {
    AZURE_OPENAI_BASE_URL: process.env.AZURE_OPENAI_BASE_URL,
    AZURE_OPENAI_API_KEY: process.env.AZURE_OPENAI_API_KEY,
  }
  const request = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ output_text: "accepted" }))
  process.env.AZURE_OPENAI_BASE_URL = "https://azure.example.invalid"
  process.env.AZURE_OPENAI_API_KEY = "offline-fixture-key"
  return {
    request,
    restore() {
      request.mockRestore()
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    },
  }
}

function azureOptions() {
  return {
    model: "fixture",
    systemPrompt: "instructions",
    messages: [createSystemMessage("local notice", "info"), createUserMessage({ content: "hello" })],
    maxOutputTokens: 32,
    getToolPermissionContext: async () => getEmptyToolPermissionContext(),
    agents: [],
    signal: new AbortController().signal,
  }
}

test("requestAzureOpenAI sends only conversational input from a mixed transcript", async () => {
  const { request, restore } = mockAzureEndpoint()
  try {
    const response = await requestAzureOpenAI({ ...azureOptions(), tools: [] })
    expect(request).toHaveBeenCalledTimes(1)
    const body: unknown = JSON.parse(String(request.mock.calls[0]?.[1]?.body))
    expect(body).toHaveProperty("instructions", "instructions")
    expect(body).toHaveProperty("input", [{ type: "message", role: "user", content: "hello" }])
    expect(body).not.toHaveProperty("tools")
    expect(response.content).toEqual([{ type: "text", text: "accepted", citations: null }])
    expect(response.usage).toEqual(EMPTY_USAGE)
  } finally {
    restore()
  }
})

test("requestAzureOpenAI sends the custom function schema and choice without ToolSearch", async () => {
  const schema = {
    type: "object",
    properties: { answer: { type: "string" } },
    required: ["answer"],
    additionalProperties: false,
  }
  const result = createSyntheticOutputTool(schema)
  if ("error" in result) throw new Error(result.error)
  const { request, restore } = mockAzureEndpoint()
  const cache = spyOn(toolSchemaCache, "getToolSchemaCache").mockReturnValue(new Map())
  try {
    await requestAzureOpenAI({
      ...azureOptions(),
      tools: [ToolSearchTool, result.tool],
      toolChoice: { type: "tool", name: result.tool.name },
    })
    expect(request).toHaveBeenCalledTimes(1)
    const body: unknown = JSON.parse(String(request.mock.calls[0]?.[1]?.body))
    expect(body).toHaveProperty("tools", [{
      type: "function",
      name: result.tool.name,
      description: await SyntheticOutputTool.prompt(),
      parameters: schema,
    }])
    expect(body).toHaveProperty("tool_choice", { type: "function", name: result.tool.name })
  } finally {
    cache.mockRestore()
    restore()
  }
})

const sdkTools = [
  { type: "bash_20250124", name: "bash" },
  { type: "browser_toolset_20260801" },
] satisfies BetaToolUnion[]

test.each(sdkTools)("requestAzureOpenAI rejects an SDK built-in before sending a malformed function: %j", async schema => {
  const { request, restore } = mockAzureEndpoint()
  const convert = spyOn(api, "toolToAPISchema").mockResolvedValue(schema)
  try {
    await expect(requestAzureOpenAI({
      ...azureOptions(),
      tools: [SyntheticOutputTool],
    })).rejects.toThrow(schema.type)
    expect(request).not.toHaveBeenCalled()
  } finally {
    convert.mockRestore()
    restore()
  }
})

test("resolveAzureOpenAIEndpoint appends responses path and api-version", () => {
  const prevBase = process.env.AZURE_OPENAI_BASE_URL
  const prevVersion = process.env.AZURE_OPENAI_API_VERSION
  process.env.AZURE_OPENAI_BASE_URL =
    "https://example.cognitiveservices.azure.com/"
  process.env.AZURE_OPENAI_API_VERSION = "2025-04-01-preview"

  const url = resolveAzureOpenAIEndpoint()
  expect(url).toContain("/openai/responses")
  expect(url).toContain("api-version=2025-04-01-preview")

  process.env.AZURE_OPENAI_BASE_URL = prevBase
  process.env.AZURE_OPENAI_API_VERSION = prevVersion
})

test("resolveAzureOpenAIEndpoint normalizes existing Azure OpenAI paths", () => {
  const prevBase = process.env.AZURE_OPENAI_BASE_URL
  const prevVersion = process.env.AZURE_OPENAI_API_VERSION
  process.env.AZURE_OPENAI_API_VERSION = "2025-04-01-preview"

  process.env.AZURE_OPENAI_BASE_URL =
    "https://example.cognitiveservices.azure.com/openai/v1/?foo=bar"
  let url = new URL(resolveAzureOpenAIEndpoint())
  expect(url.pathname).toBe("/openai/responses")
  expect(url.searchParams.get("foo")).toBe("bar")
  expect(url.searchParams.get("api-version")).toBe("2025-04-01-preview")

  process.env.AZURE_OPENAI_BASE_URL =
    "https://example.cognitiveservices.azure.com/openai/responses?api-version=custom"
  url = new URL(resolveAzureOpenAIEndpoint())
  expect(url.pathname).toBe("/openai/responses")
  expect(url.searchParams.get("api-version")).toBe("2025-04-01-preview")

  process.env.AZURE_OPENAI_BASE_URL = prevBase
  process.env.AZURE_OPENAI_API_VERSION = prevVersion
})

test("buildAzureOpenAIInput maps tool_use and tool_result", () => {
  const input = buildAzureOpenAIInput([
    {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Running tool" },
          {
            type: "tool_use",
            id: "tool_1",
            name: "my_tool",
            input: { foo: "bar" },
          },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "tool_1",
            content: [{ type: "text", text: "ok" }],
          },
        ],
      },
    },
  ])

  expect(input.some(msg => msg.type === "function_call")).toBe(true)
  expect(input.some(msg => msg.type === "function_call_output")).toBe(true)
})

test("parseAzureOpenAIResponse uses call_id to pair tool results", () => {
  const result = parseAzureOpenAIResponse({
    id: "resp_1",
    output: [{
      type: "function_call",
      id: "item_1",
      call_id: "call_1",
      name: "my_tool",
      arguments: "{}",
    }],
  })

  expect(result.content).toContainEqual({
    type: "tool_use",
    id: "call_1",
    name: "my_tool",
    input: {},
  })
})

test("parseAzureOpenAIResponse uses id for a legacy tool_call item", () => {
  const result = parseAzureOpenAIResponse({
    id: "resp_1",
    output: [{
      type: "tool_call",
      id: "legacy_call_1",
      function: {
        name: "my_tool",
        arguments: "{}",
      },
    }],
  })

  expect(result.content).toContainEqual({
    type: "tool_use",
    id: "legacy_call_1",
    name: "my_tool",
    input: {},
  })
})

test("parseAzureOpenAIResponse uses a legacy tool_call_id when call_id is absent", () => {
  const result = parseAzureOpenAIResponse({
    id: "resp_1",
    output: [{
      type: "function_call",
      tool_call_id: "legacy_call_1",
      name: "my_tool",
      arguments: "{}",
    }],
  })

  expect(result.content).toContainEqual({
    type: "tool_use",
    id: "legacy_call_1",
    name: "my_tool",
    input: {},
  })
})

test("parseAzureOpenAIResponse prefers call_id over a legacy tool_call_id", () => {
  const result = parseAzureOpenAIResponse({
    id: "resp_1",
    output: [{
      type: "function_call",
      call_id: "call_1",
      tool_call_id: "legacy_call_1",
      name: "my_tool",
      arguments: "{}",
    }],
  })

  expect(result.content).toContainEqual({
    type: "tool_use",
    id: "call_1",
    name: "my_tool",
    input: {},
  })
})

test("parseAzureOpenAIResponse rejects an output item id without a call id", () => {
  expect(() => parseAzureOpenAIResponse({
    id: "resp_1",
    output: [{
      type: "function_call",
      id: "item_1",
      name: "my_tool",
      arguments: "{}",
    }],
  })).toThrow("missing call_id")
})

test("parseAzureOpenAIResponse rejects function calls without an association id", () => {
  expect(() => parseAzureOpenAIResponse({
    id: "resp_1",
    output: [{
      type: "function_call",
      name: "my_tool",
      arguments: "{}",
    }],
  })).toThrow("missing call_id")
})

test("buildAzureOpenAIInput rejects tool history without association ids", () => {
  expect(() => buildAzureOpenAIInput([{
    type: "assistant",
    message: {
      content: [{ type: "tool_use", name: "my_tool", input: {} }],
    },
  }])).toThrow("tool_use missing call_id")

  expect(() => buildAzureOpenAIInput([{
    type: "user",
    message: {
      content: [{ type: "tool_result", content: "ok" }],
    },
  }])).toThrow("tool_result missing call_id")
})

test("buildAzureOpenAIInput preserves user and tool-result images", () => {
  const input = buildAzureOpenAIInput([
    {
      type: "user",
      message: {
        content: [
          { type: "text", text: "Describe this" },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "abc123" },
          },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "tool_1",
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: "image/jpeg", data: "xyz789" },
              },
            ],
          },
        ],
      },
    },
  ])

  expect(input[0]).toEqual({
    type: "message",
    role: "user",
    content: [
      { type: "input_text", text: "Describe this" },
      { type: "input_image", image_url: "data:image/png;base64,abc123" },
    ],
  })
  expect(input[1]).toEqual({
    type: "function_call_output",
    call_id: "tool_1",
    output: [
      { type: "input_image", image_url: "data:image/jpeg;base64,xyz789" },
    ],
  })
  expect(input).toHaveLength(2)
})

test("buildAzureOpenAIInput maps document URLs and base64 data to input_file", () => {
  const input = buildAzureOpenAIInput([{
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "tool_1",
          content: [
            {
              type: "document",
              title: "report.pdf",
              source: { type: "base64", media_type: "application/pdf", data: "pdf-data" },
            },
            {
              type: "document",
              source: { type: "url", url: "https://example.test/report.pdf" },
            },
          ],
        },
      ],
    },
  }])

  expect(input).toEqual([{
    type: "function_call_output",
    call_id: "tool_1",
    output: [
      { type: "input_text", text: "[Document: report.pdf]\n" },
      { type: "input_file", file_data: "data:application/pdf;base64,pdf-data", filename: "report.pdf" },
      { type: "input_text", text: "[Document: https://example.test/report.pdf](https://example.test/report.pdf)" },
    ],
  }])
})
test("buildAzureOpenAIInput maps ordinary user documents", () => {
  const input = buildAzureOpenAIInput([{
    type: "user",
    message: {
      content: [{
        type: "document",
        title: "notes.txt",
        source: { type: "base64", media_type: "text/plain", data: "notes" },
      }],
    },
  }])

  expect(input).toEqual([{
    type: "message",
    role: "user",
    content: [
      { type: "input_text", text: "[Document: notes.txt]\n" },
      {
        type: "input_file",
        file_data: "data:text/plain;base64,notes",
        filename: "notes.txt",
      },
    ],
  }])
})

test("resolveAzureOpenAIDeployment throws when codex mapping is missing", () => {
  const prevBase = process.env.AZURE_OPENAI_BASE_URL
  const prevEnv = process.env.AZURE_OPENAI_CODEX_DEPLOYMENT
  process.env.AZURE_OPENAI_BASE_URL =
    "https://example.cognitiveservices.azure.com/"
  delete process.env.AZURE_OPENAI_CODEX_DEPLOYMENT

  expect(() => resolveAzureOpenAIDeployment("gpt-5.2-codex")).toThrow()
  expect(() => resolveAzureOpenAIDeployment("gpt-5.3-codex")).toThrow()
  expect(() => resolveAzureOpenAIDeployment("gpt-5.4-codex")).toThrow()

  process.env.AZURE_OPENAI_BASE_URL = prevBase
  process.env.AZURE_OPENAI_CODEX_DEPLOYMENT = prevEnv
})

test("resolveAzureOpenAIDeployment uses env default even if name matches", () => {
  const prevBase = process.env.AZURE_OPENAI_BASE_URL
  const prevEnv = process.env.AZURE_OPENAI_CODEX_DEPLOYMENT
  process.env.AZURE_OPENAI_BASE_URL =
    "https://example.cognitiveservices.azure.com/"
  process.env.AZURE_OPENAI_CODEX_DEPLOYMENT = "gpt-5.2-codex"

  const resolved = resolveAzureOpenAIDeployment("gpt-5.2-codex")
  expect(resolved).toBe("gpt-5.2-codex")

  process.env.AZURE_OPENAI_BASE_URL = prevBase
  process.env.AZURE_OPENAI_CODEX_DEPLOYMENT = prevEnv
})

test("buildAzureOpenAIInput maps image URL sources to input_image", () => {
  const input = buildAzureOpenAIInput([
    {
      type: "user",
      message: {
        content: [
          {
            type: "image",
            source: { type: "url", url: "https://example.test/screenshot.png" },
          },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "tool_1",
            content: [
              {
                type: "image",
                source: { type: "url", url: "https://example.test/tool-shot.png" },
              },
            ],
          },
        ],
      },
    },
  ])

  expect(input[0]).toEqual({
    type: "message",
    role: "user",
    content: [{ type: "input_image", image_url: "https://example.test/screenshot.png" }],
  })
  expect(input[1]).toEqual({
    type: "function_call_output",
    call_id: "tool_1",
    output: [{ type: "input_image", image_url: "https://example.test/tool-shot.png" }],
  })
})

test("buildAzureOpenAIInput keeps top-level text-degraded media", () => {
  const input = buildAzureOpenAIInput([{
    type: "user",
    message: {
      content: [
        {
          type: "search_result",
          title: "Top result",
          content: [{ type: "text", text: "Top snippet" }],
          source: "https://example.test/top",
        },
        {
          type: "document",
          title: "readme.txt",
          source: { type: "text", media_type: "text/plain", data: "plain text" },
        },
        {
          type: "document",
          title: "report.pdf",
          source: { type: "url", url: "https://example.test/report.pdf" },
        },
        {
          type: "image",
          source: { type: "file", file_id: "file_9" },
        },
      ],
    },
  }])

  expect(input).toEqual([{
    type: "message",
    role: "user",
    // Non-text source blocks keep the array shape so block boundaries stay
    // visible instead of being flattened with injected newlines.
    content: [
      { type: "input_text", text: "Top result — Top snippet — https://example.test/top" },
      { type: "input_text", text: "[Document: readme.txt]\nplain text" },
      { type: "input_text", text: "[Document: report.pdf](https://example.test/report.pdf)" },
      { type: "input_text", text: "[Image omitted: file-based image source is not supported by this endpoint.]" },
    ],
  }])
})

test("buildAzureOpenAIInput keeps model-visible title and context when degrading documents", () => {
  const input = buildAzureOpenAIInput([{
    type: "user",
    message: {
      content: [{
        type: "tool_result",
        tool_use_id: "tool_1",
        content: [{
          type: "document",
          title: "Auth specification",
          context: "The examples use production credentials",
          source: { type: "text", media_type: "text/plain", data: "Bearer abc123" },
        }],
      }],
    },
  }])

  expect(input).toEqual([{
    type: "function_call_output",
    call_id: "tool_1",
    output: [
      { type: "input_text", text: "[Document: Auth specification]\n[Document context: The examples use production credentials]\nBearer abc123" },
    ],
  }])
})

test("buildAzureOpenAIInput keeps inline images of custom-content documents", () => {
  const input = buildAzureOpenAIInput([{
    type: "user",
    message: {
      content: [{
        type: "tool_result",
        tool_use_id: "tool_1",
        content: [{
          type: "document",
          title: "cited",
          source: {
            type: "content",
            content: [
              { type: "text", text: "before" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: "abc" } },
              { type: "text", text: "after" },
            ],
          },
        }],
      }],
    },
  }])

  expect(input).toEqual([{
    type: "function_call_output",
    call_id: "tool_1",
    output: [
      { type: "input_text", text: "[Document: cited]\n" },
      { type: "input_text", text: "before" },
      { type: "input_image", image_url: "data:image/png;base64,abc" },
      { type: "input_text", text: "after" },
    ],
  }])
})

test("buildAzureOpenAIInput preserves mixed block ordering", () => {
  const input = buildAzureOpenAIInput([
    { type: "system", message: { content: "ignored" } },
    { type: "user", message: { content: "plain user text" } },
    { type: "assistant", message: { content: [{ type: "text", text: "before" }, null, { ignored: true }, { type: "tool_use", id: "call_1", name: "lookup", input: "{\"q\":1}" }, { type: "text", text: "after" }] } },
    { type: "user", message: { content: [{ type: "text", text: "prefix" }, { type: "tool_result", tool_use_id: "call_1", content: "done" }, { type: "text", text: "suffix" }] } },
  ])

  expect(input).toEqual([
    { type: "message", role: "user", content: "plain user text" },
    { type: "message", role: "assistant", content: "before" },
    { type: "function_call", call_id: "call_1", name: "lookup", arguments: "{\"q\":1}" },
    { type: "message", role: "assistant", content: "after" },
    { type: "message", role: "user", content: "prefix" },
    { type: "function_call_output", call_id: "call_1", output: "done" },
    { type: "message", role: "user", content: "suffix" },
  ])
})

test("buildAzureOpenAIInput preserves document context across custom and file sources", () => {
  const input = buildAzureOpenAIInput([{
    type: "user",
    message: { content: [
      { type: "document", context: "inline context", source: { type: "content", content: "inline body" } },
      { type: "document", title: "local.pdf", context: "local context", source: { type: "file", file_id: "file_1" } },
      { type: "document", context: "remote context", source: { type: "url", url: "https://example.test/remote.pdf" } },
    ] },
  }])

  expect(input).toEqual([{
    type: "message",
    role: "user",
    content: [
      { type: "input_text", text: "[Document context: inline context]\n" },
      { type: "input_text", text: "inline body" },
      { type: "input_text", text: "[Document context: local context]\n[Document: local.pdf omitted — file-based source]" },
      { type: "input_text", text: "[Document context: remote context]\n[Document: https://example.test/remote.pdf](https://example.test/remote.pdf)" },
    ],
  }])
})

test("buildAzureOpenAIInput ignores malformed and empty media blocks", () => {
  const input = buildAzureOpenAIInput([{
    type: "user",
    message: { content: [
      null,
      { type: "search_result", content: [{ type: "citation" }] },
      { type: "image", source: { type: "base64" } },
      { type: "document", source: { type: "content", content: "" } },
      { type: "document", source: { type: "content", content: [{ type: "unknown" }] } },
    ] },
  }])

  expect(input).toEqual([])
})

test("parseAzureOpenAIResponse maps text variants and empty responses", async () => {
  const response = Response.json({
    id: "resp_text",
    status: "incomplete",
    output: [
      { type: "message", content: [null, { type: "output_text", text: "first" }, { type: "text", text: "second" }] },
      null,
    ],
    usage: { prompt_tokens: 3, completion_tokens: 4 },
  })
  const { request, restore } = mockAzureEndpoint()
  try {
    request.mockResolvedValueOnce(response)
    expect(await requestAzureOpenAI({ ...azureOptions(), tools: [] })).toEqual({
      content: [{ type: "text", text: "first", citations: null }, { type: "text", text: "second", citations: null }],
      usage: { ...EMPTY_USAGE, input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      responseId: "resp_text",
      stopReason: "max_tokens",
    })
    expect(request).toHaveBeenCalledTimes(1)
  } finally {
    restore()
  }

  expect(parseAzureOpenAIResponse({ output_text: "fallback" }).content).toEqual([
    { type: "text", text: "fallback", citations: null },
  ])
})

test("parseAzureOpenAIResponse prefers reported zero counts over legacy counts", () => {
  const result = parseAzureOpenAIResponse({
    usage: { input_tokens: 0, output_tokens: 7, prompt_tokens: 22, completion_tokens: 33 },
  })
  expect(result.usage).toEqual({ ...EMPTY_USAGE, input_tokens: 0, output_tokens: 7 })
  expect(result.content).toEqual([])
  expect(result.stopReason).toBe("end_turn")
})
