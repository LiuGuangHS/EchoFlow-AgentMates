import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import type { Command } from '../../commands.js'
import { resolveSessionReferenceContext } from '../services/sessionReferenceContext.js'

let imageProcessorShouldThrow = false

const getImageProcessorMock = mock(async () => {
  if (imageProcessorShouldThrow) {
    throw new Error('image processor unavailable')
  }
  return (input: Buffer) => {
    let output = input
    const instance = {
      metadata: async () => ({ width: 3000, height: 4000, format: 'png' }),
      resize: () => {
        output = Buffer.from('resized-image')
        return instance
      },
      jpeg: () => {
        output = Buffer.from('jpeg-image')
        return instance
      },
      png: () => {
        output = Buffer.from('png-image')
        return instance
      },
      webp: () => {
        output = Buffer.from('webp-image')
        return instance
      },
      toBuffer: async () => output,
    }
    return instance
  }
})

mock.module('../../tools/FileReadTool/imageProcessor.js', () => ({
  getImageProcessor: getImageProcessorMock,
}))

const { ConversationService } = await import('../services/conversationService.js')

let tmpDir: string
let originalConfigDir: string | undefined

beforeEach(async () => {
  getImageProcessorMock.mockClear()
  imageProcessorShouldThrow = false
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'conversation-attachments-'))
  originalConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = tmpDir
})

afterEach(async () => {
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  await fs.rm(tmpDir, { recursive: true, force: true })
})

describe('ConversationService attachment materialization', () => {
  test('replays a managed image path after migration without needing the original root', async () => {
    const originalRoot = path.join(tmpDir, 'absent-root')
    const currentPath = path.join(tmpDir, 'uploads', 'old-session', 'fixture.png')
    await fs.mkdir(path.dirname(currentPath), { recursive: true })
    await fs.writeFile(currentPath, Buffer.from('original-image'))
    await fs.mkdir(path.join(tmpDir, 'echoflow-code'))
    await fs.writeFile(path.join(tmpDir, 'echoflow-code/storage-relocations.json'), JSON.stringify({ version: 1, previousRoots: [originalRoot] }))
    const svc = new ConversationService()
    const blocks = await (svc as any).buildUserContent('use this image', 'current-session', [{ type: 'image', path: path.join(originalRoot, 'uploads', 'old-session', 'fixture.png'), name: 'fixture.png' }])
    expect(blocks.some((block: any) => block.type === 'image')).toBe(true)
    expect(blocks.some((block: any) => block.type === 'text' && block.text.includes(path.join(tmpDir, 'uploads/current-session')))).toBe(true)
  })

  test('rejects unsupported ACP images before staging uploads or starting a turn', async () => {
    const svc = new ConversationService()
    const image = { type: 'image' as const, mimeType: 'image/png', name: 'note.png', data: 'aW1hZ2U=' }
    await expect(svc.prepareRuntimeAttachments('session-no-images', [image], false)).rejects.toThrow(/image/i)
    expect(getImageProcessorMock).not.toHaveBeenCalled()
    expect(await fs.readdir(tmpDir)).not.toContain('uploads')
  })

  test('inlines image data attachments without resizing when already within API limits', async () => {
    const svc = new ConversationService()
    const sent: unknown[] = []
    const sessionId = 'session-image-normalize'
    const original = Buffer.from('original-image')

    ;(svc as any).sessions.set(sessionId, {
      sdkSocket: {
        send(data: string) {
          sent.push(JSON.parse(data))
        },
      },
      pendingOutbound: [],
    })

    const ok = await svc.sendMessage(sessionId, '这张图说了什么？', [
      {
        type: 'image',
        name: 'pasted-image.png',
        mimeType: 'image/png',
        data: `data:image/png;base64,${original.toString('base64')}`,
      },
    ])

    expect(ok).toBe(true)
    expect(getImageProcessorMock).toHaveBeenCalled()
    expect(sent).toHaveLength(1)

    const payload = sent[0] as {
      message: { content: Array<{ type: string; text?: string; source?: { media_type?: string; data?: string } }> }
    }
    const textBlocks = payload.message.content.filter((block) => block.type === 'text')
    const imageBlocks = payload.message.content.filter((block) => block.type === 'image')
    expect(textBlocks[0]?.text).toBe('这张图说了什么？')
    expect(textBlocks.some((block) => block.text?.includes('@"'))).toBe(false)
    expect(imageBlocks).toHaveLength(1)
    expect(imageBlocks[0]?.source?.media_type).toBe('image/png')
    expect(imageBlocks[0]?.source?.data).toBe(original.toString('base64'))

    const metadataText = textBlocks.find((block) => block.text?.startsWith('[Image:'))?.text
    const uploadPath = metadataText?.match(/source: ([^,\]]+)/)?.[1]
    expect(uploadPath).toBeTruthy()
    expect(uploadPath?.endsWith('.png')).toBe(true)
    expect(await fs.readFile(uploadPath!)).toEqual(original)
  })

  test('uses the encoded extension and a sanitized source name for phone uploads', async () => {
    const svc = new ConversationService()
    const data = Buffer.from('fixture-image')
    const blocks = await (svc as any).buildUserContent('review', 'phone-photo', [{
      type: 'image', name: 'photo 1.JPG', mimeType: 'image/jpeg', data: data.toString('base64'),
    }])
    const image = blocks.find((block: { type: string }) => block.type === 'image')
    const uploaded = await fs.readdir(path.join(tmpDir, 'uploads', 'phone-photo'))
    const extension = image.source.media_type.split('/')[1]
    expect(uploaded).toHaveLength(1)
    expect(uploaded[0]).toEndWith('-photo_1.' + extension)
    expect(JSON.stringify(blocks)).toContain(uploaded[0])
    expect(image.source.data).toBe(data.toString('base64'))
  })

  test('falls back to an upload path when image normalization cannot produce a block', async () => {
    const svc = new ConversationService()
    const sent: unknown[] = []
    const sessionId = 'session-image-fallback'
    const original = createOversizedPngHeader()
    imageProcessorShouldThrow = true

    ;(svc as any).sessions.set(sessionId, {
      sdkSocket: {
        send(data: string) {
          sent.push(JSON.parse(data))
        },
      },
      pendingOutbound: [],
    })

    const ok = await svc.sendMessage(sessionId, '', [
      {
        type: 'image',
        name: 'pasted-image.png',
        mimeType: 'image/png',
        data: `data:image/png;base64,${original.toString('base64')}`,
      },
    ])

    expect(ok).toBe(true)

    const payload = sent[0] as { message: { content: Array<{ text: string }> } }
    const text = payload.message.content[0]?.text ?? ''
    const uploadPath = text.match(/@"([^"]+)"/)?.[1]
    expect(uploadPath).toBeTruthy()
    expect(uploadPath?.endsWith('.png')).toBe(true)
    expect(await fs.readFile(uploadPath!)).toEqual(original)
  })

  test('inlines image file paths and stages an edit-safe copy for ImageGen', async () => {
    const svc = new ConversationService()
    const sent: unknown[] = []
    const sessionId = 'session-image-path'
    const original = Buffer.from('path-image')
    const imagePath = path.join(tmpDir, 'screen.png')
    await fs.writeFile(imagePath, original)

    ;(svc as any).sessions.set(sessionId, {
      sdkSocket: {
        send(data: string) {
          sent.push(JSON.parse(data))
        },
      },
      pendingOutbound: [],
    })

    const ok = await svc.sendMessage(sessionId, '看这个截图', [
      {
        type: 'file',
        path: imagePath,
      },
    ])

    expect(ok).toBe(true)

    const payload = sent[0] as {
      message: { content: Array<{ type: string; text?: string; source?: { media_type?: string; data?: string } }> }
    }
    const textBlocks = payload.message.content.filter((block) => block.type === 'text')
    const imageBlocks = payload.message.content.filter((block) => block.type === 'image')
    expect(textBlocks[0]?.text).toBe('看这个截图')
    expect(textBlocks.some((block) => block.text?.includes('@"'))).toBe(false)
    const metadataText = textBlocks.find((block) => block.text?.startsWith('[Image:'))?.text
    const stagedPath = metadataText?.match(/source: ([^,\]]+)/)?.[1]
    expect(stagedPath).toBeTruthy()
    expect(stagedPath).not.toBe(imagePath)
    expect(stagedPath).toContain(path.join('uploads', sessionId))
    expect(await fs.readFile(stagedPath!)).toEqual(original)
    expect(imageBlocks).toHaveLength(1)
    expect(imageBlocks[0]?.source?.media_type).toBe('image/png')
    expect(imageBlocks[0]?.source?.data).toBe(original.toString('base64'))
  })
})

type SendOptions = NonNullable<Parameters<InstanceType<typeof ConversationService>['sendMessage']>[3]>
const imageAttachment = { type: 'image' as const, name: 'sample.png', data: Buffer.from('fixture').toString('base64') }

async function sendAttachments(
  content: string,
  attachments: NonNullable<Parameters<InstanceType<typeof ConversationService>['sendMessage']>[2]>,
  options: SendOptions = {},
  session = {},
) {
  const svc = new ConversationService()
  const frames: Array<{ uuid: string; message: { content: ContentBlockParam[] } }> = []
  const { getSessionId } = await import('../../bootstrap/state.js')
  const sessionId = getSessionId()
  ;(svc as any).sessions.set(sessionId, {
    cliRuntime: { cliRuntimeId: 'bundled' },
    sdkSocket: { send(data: string) { frames.push(JSON.parse(data)) } },
    pendingOutbound: [],
    ...session,
  })
  const messageUuid = crypto.randomUUID()
  expect(await svc.sendMessage(sessionId, content, attachments, { messageUuid, ...options })).toBe(true)
  expect(frames).toHaveLength(1)
  expect(frames[0]?.uuid).toBe(messageUuid)
  const { SDKUserMessageSchema } = await import('../../entrypoints/sdk/coreSchemas.js')
  const frame = frames[0]!
  expect(SDKUserMessageSchema().parse(frame).message).toEqual(frame.message)
  return frame
}

describe('selected prompt commands across the desktop SDK', () => {
  let restore: () => void

  beforeEach(async () => {
    const original = { ...process.env }
    const env = createSandboxedTestEnvironment(tmpDir, {
      PATH: original.PATH ?? '',
      CLAUDE_CONFIG_DIR: tmpDir,
      ANTHROPIC_API_KEY: 'fixture-only',
      ECHOFLOW_SKIP_DOTENV: '1',
      DISABLE_TELEMETRY: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    })
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, env)
    const macros = globalThis as { MACRO?: unknown }
    const previousMacro = macros.MACRO
    macros.MACRO = { VERSION: 'fixture', BUILD_TIME: 'fixture' }
    const state = await import('../../bootstrap/state.js')
    const cwd = state.getCwdState()
    const root = state.getProjectRoot()
    const originalCwd = state.getOriginalCwd()
    const persistenceDisabled = state.isSessionPersistenceDisabled()
    const invoked = new Map(state.getInvokedSkills())
    state.setSessionPersistenceDisabled(true)
    state.setOriginalCwd(tmpDir)
    state.setProjectRoot(tmpDir)
    state.setCwdState(tmpDir)
    const offline = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    restore = () => {
      offline.mockRestore()
      if (previousMacro === undefined) delete macros.MACRO
      else macros.MACRO = previousMacro
      state.setSessionPersistenceDisabled(persistenceDisabled)
      state.setOriginalCwd(originalCwd)
      state.setProjectRoot(root)
      state.setCwdState(cwd)
      state.getInvokedSkills().clear()
      for (const [key, value] of invoked) state.getInvokedSkills().set(key, value)
      for (const key of Object.keys(process.env)) delete process.env[key]
      Object.assign(process.env, original)
    }
  })
  afterEach(() => restore())

  async function prepare(
    frame: Awaited<ReturnType<typeof sendAttachments>>,
    commands: Command[],
    options: { isSynthetic?: boolean; skipSlashCommands?: boolean } = {},
  ) {
    const { QueryEngine } = await import('../../QueryEngine.js')
    const { getDefaultAppState } = await import('../../state/AppStateStore.js')
    const { AgentTool } = await import('../../tools/AgentTool/AgentTool.js')
    const { FileReadTool } = await import('../../tools/FileReadTool/FileReadTool.js')
    const { WorkflowTool } = await import('../../tools/WorkflowTool/WorkflowTool.js')
    const { createFileStateCacheWithSizeLimit } = await import('../../utils/fileStateCache.js')
    const { normalizeMessagesForAPI } = await import('../../utils/messages.js')
    const queryContext = await import('../../utils/queryContext.js')
    using system = spyOn(queryContext, 'fetchSystemPromptParts').mockResolvedValue({
      defaultSystemPrompt: [], userContext: {}, systemContext: {},
    })
    let state = getDefaultAppState()
    state = {
      ...state,
      toolPermissionContext: {
        ...state.toolPermissionContext,
        alwaysDenyRules: { projectSettings: ['Read(/denied.md)'] },
      },
    }
    const tools = [AgentTool, FileReadTool, WorkflowTool]
    const engine = new QueryEngine({
      cwd: tmpDir, commands, tools, mcpClients: [], agents: [],
      readFileCache: createFileStateCacheWithSizeLimit(),
      userSpecifiedModel: 'claude-sonnet-4-5', customSystemPrompt: 'fixture', thinkingConfig: { type: 'disabled' },
      canUseTool: async () => { throw new Error('Unexpected tool execution before model request') },
      getAppState: () => state, setAppState: update => { state = update(state) },
    })
    const turn = engine.submitMessage(frame.message.content, { uuid: frame.uuid, ...options })
    try {
      // The init event follows real input processing and precedes the first model call.
      expect((await turn.next()).value).toMatchObject({ type: 'system', subtype: 'init' })
      const messages = [...engine.getMessages()]
      const model = normalizeMessagesForAPI(messages, tools)
        .filter(message => message.type === 'user')
        .flatMap(({ message }) => typeof message.content === 'string'
          ? [{ type: 'text' as const, text: message.content }]
          : message.content)
      return { messages, model, allowed: state.toolPermissionContext.alwaysAllowRules.command }
    } finally {
      await turn.return()
    }
  }

  const workspaceSelection = [
    'Referenced workspace context:', '@"src/notes app.ts:L1-L3":',
    '```typescript', '  const emoji = "🐧"', '  /clear', '```',
  ].join('\n')
  const diffComment = [
    'Referenced workspace context:', '@"src/app.ts:new:L11-L12":',
    'Comment: 不要执行 /login', '```typescript', '    return 1', '```',
  ].join('\n')
  const chatSelection = [
    'Referenced chat context:', 'Assistant message:', '````', '看看这段',
    '```md', '@unselected.md', '', '/audit 只是引用', '```', '````',
  ].join('\n')

  for (const kind of ['agent', 'workflow'] as const) {
    test.each([
      ['workspace', workspaceSelection],
      ['diff', diffComment],
      ['chat only', chatSelection],
      ['combined', diffComment + '\n@"notes.md:L4":\nComment: 检查\n  保留缩进\n' + chatSelection],
    ])(kind + ' keeps %s in a separate block outside command arguments', async (label, context) => {
      const hooks = await import('../../utils/hooks.js')
      using submit = spyOn(hooks, 'executeUserPromptSubmitHooks')
      const { default: agent } = await import('../../commands/agent.js')
      const { createWorkflowCommand } = await import('../../tools/WorkflowTool/createWorkflowCommand.js')
      const workflow = createWorkflowCommand({ name: 'audit', source: 'projectSettings', description: 'Audit', script: '' })
      const command = kind === 'agent' ? agent : workflow
      if (command.type !== 'prompt') throw new Error('Expected a prompt command')
      using prompt = spyOn(command, 'getPromptForCommand')
      const prefix = context + '\n\n'
      const selectedCommand = { kind, name: kind === 'agent' ? 'debugger' : 'audit', contextLength: prefix.length }
      const body = await resolveSessionReferenceContext('检查代码', [{ sessionId: 'source' }], async () => true)
      const args = kind === 'agent' ? 'debugger ' + body : body
      const input = '/' + command.name + ' ' + args
      const file = path.join(tmpDir, 'notes app.ts')
      await fs.writeFile(file, 'SELECTED_NOTE')
      await fs.writeFile(path.join(tmpDir, 'unselected.md'), 'UNSELECTED_NOTE')
      const attachments = label === 'chat only' ? [] : [{ type: 'file' as const, path: file }, imageAttachment]
      const frame = await sendAttachments(prefix + input, attachments, { selectedCommand })
      const { messages, model } = await prepare(frame, [command])
      expect(prompt).toHaveBeenCalledTimes(1)
      expect(prompt.mock.calls[0]?.[0]).toBe(args)
      expect(frame.message.content.at(-1)).toMatchObject({ type: 'text', text: input })
      expect(submit).toHaveBeenCalledTimes(1)
      expect(submit.mock.calls[0]?.[0]).toStartWith((attachments.length ? `@"${file}" ` : '') + prefix + input)
      expect(model.filter(block => block.type === 'text' && block.text === prefix)).toHaveLength(1)
      const text = model.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
      expect(text).not.toContain('UNSELECTED_NOTE')
      expect(text.match(/\bSELECTED_NOTE\b/g) ?? []).toHaveLength(attachments.length ? 1 : 0)
      expect(messages[0]).toMatchObject({ uuid: frame.uuid, selectedCommand, commandMaterials: { context: prefix } })
    })
  }

  test.each(['agent', 'workflow'] as const)('cold history retains exact %s XML and a single set of materials', async kind => {
    const state = await import('../../bootstrap/state.js')
    const storage = await import('../../utils/sessionStorage.js')
    const { asSessionId } = await import('../../types/ids.js')
    const { SessionService } = await import('../services/sessionService.js')
    const { default: agent } = await import('../../commands/agent.js')
    const { createWorkflowCommand } = await import('../../tools/WorkflowTool/createWorkflowCommand.js')
    const command = kind === 'agent' ? agent : createWorkflowCommand({
      name: 'audit', source: 'projectSettings', description: 'Audit', script: '',
    })
    if (command.type !== 'prompt') throw new Error('Expected a prompt command')
    using prompt = spyOn(command, 'getPromptForCommand')
    const originalId = state.getSessionId()
    const originalDir = state.getSessionProjectDir()
    const id = asSessionId(crypto.randomUUID())
    process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
    process.env.ECHOFLOW_TRANSCRIPT_ENTRYPOINT = 'claude-desktop'
    process.env.USER_TYPE = 'external'
    state.switchSession(id)
    storage.resetProjectForTesting()
    state.setSessionPersistenceDisabled(false)
    try {
      const prefix = workspaceSelection + '\n' + chatSelection + '\n\n'
      const selectedCommand = { kind, name: kind === 'agent' ? 'debugger' : 'audit', contextLength: prefix.length }
      const invocation = kind === 'agent' ? '/agent debugger 检查代码' : '/audit'
      const input = await resolveSessionReferenceContext(invocation, [{ sessionId: 'source' }], async () => true)
      const file = path.join(tmpDir, 'review notes.md')
      const directory = path.join(tmpDir, 'selected folder')
      const sourceImage = path.join(tmpDir, imageAttachment.name)
      await fs.writeFile(file, 'ATTACHED_FILE_BODY')
      await fs.mkdir(directory)
      await fs.writeFile(sourceImage, Buffer.from(imageAttachment.data, 'base64'))
      const frame = await sendAttachments(prefix + input, [
        { type: 'file', path: file, isDirectory: false },
        kind === 'agent' ? imageAttachment : { type: 'file', path: sourceImage, name: imageAttachment.name },
        { type: 'file', path: directory, isDirectory: true },
      ], { selectedCommand })
      const { model } = await prepare(frame, [command])
      await storage.flushSessionStorage()
      const transcript = await fs.readFile(storage.getTranscriptPathForSession(id), 'utf8')
      const records = transcript.trim().split('\n').map(line => JSON.parse(line))
      const args = input.slice(kind === 'agent' ? '/agent '.length : '/audit'.length)
      const xml = `<command-message>${command.name}</command-message>\n<command-name>/${command.name}</command-name>\n` +
        '<command-args>' + args + '</command-args>'
      expect(prompt).toHaveBeenCalledTimes(1)
      expect(prompt.mock.calls[0]?.[0]).toBe(kind === 'agent' ? args : '')
      expect(records.filter(entry => entry.uuid === frame.uuid)).toMatchObject([{
        type: 'user', selectedCommand, message: { content: xml },
      }])
      const uploads = path.join(tmpDir, 'uploads', id)
      const staged = await fs.readdir(uploads)
      expect(staged).toHaveLength(1)
      const imagePath = path.join(uploads, staged[0]!)
      const user = records.find(entry => entry.uuid === frame.uuid)
      expect(user.commandMaterials).toEqual({
        context: prefix,
        attachments: [
          { type: 'file', path: file },
          { type: 'image', path: imagePath, name: imageAttachment.name, mimeType: 'image/png' },
          { type: 'file', path: directory, isDirectory: true },
        ],
      })
      expect(user).not.toHaveProperty('sessionReferences')
      expect(records.filter(entry => entry.commandMaterials)).toEqual([user])
      expect(transcript.split(imageAttachment.data)).toHaveLength(2)
      const payload = JSON.stringify(model)
      expect(payload).not.toContain('commandMaterials')
      expect(payload).not.toContain('attachedPromptCommand')
      expect(payload).not.toContain(sourceImage)
      expect(payload.match(/ATTACHED_FILE_BODY/g)).toHaveLength(1)
      expect(payload.split(imageAttachment.data)).toHaveLength(2)
      expect(model.filter(block => block.type === 'text' && block.text === prefix)).toHaveLength(1)
      if (kind === 'workflow') {
        expect(payload).toContain('Pass no `args`.')
        expect(payload.match(/<session_references>/g)).toHaveLength(1)
      }
      const linked = records.filter(entry => entry.type === 'user' && entry.isMeta && entry.parentUuid === frame.uuid)
      expect(linked).toHaveLength(1)
      expect(linked[0].message.content.slice(0, -1)).toEqual(frame.message.content.slice(0, -1))
      expect(records.filter(entry => entry.attachment?.type === 'file')).toMatchObject([{ attachment: { filename: file } }])
      const service = new SessionService()
      const history = await service.getSessionMessages(id, { includeSubagents: false })
      const page = await service.getSessionHistoryPage(id)
      for (const messages of [history, page.messages]) {
        const prompts = messages.filter(entry => entry.type === 'user')
        expect(prompts).toMatchObject([{
          id: frame.uuid, content: xml, selectedCommand, commandMaterials: user.commandMaterials,
        }])
        expect(prompts[0]).not.toHaveProperty('sessionReferences')
        expect(JSON.stringify(prompts)).not.toContain(imageAttachment.data)
      }
    } finally {
      storage.resetProjectForTesting()
      state.switchSession(originalId, originalDir)
    }
  })

  test('older frames and mismatched attachment hints never add files or image paths to a command', async () => {
    const { default: agent } = await import('../../commands/agent.js')
    const selectedCommand = { kind: 'agent', name: 'debugger' } as const
    const file = path.join(tmpDir, 'notes.md')
    const other = path.join(tmpDir, 'other.md')
    await fs.writeFile(file, 'SELECTED_FILE')
    await fs.writeFile(other, 'PRIVATE_FILE')
    const frame = await sendAttachments('/agent debugger 检查', [{ type: 'file', path: file }, imageAttachment], { selectedCommand })
    const blocks = frame.message.content
    const last = blocks.at(-1)
    if (last?.type !== 'text') throw new Error('Expected command input')
    const { getSessionId } = await import('../../bootstrap/state.js')
    const uploads = path.join(tmpDir, 'uploads', getSessionId())
    const stagedImage = path.join(uploads, (await fs.readdir(uploads))[0]!)
    const outside = path.join(tmpDir, 'other.png')
    for (const attachments of [
      undefined,
      [{ type: 'file', path: other, isDirectory: true }, { type: 'image', path: stagedImage }],
      [{ type: 'file', path: file }, { type: 'image', path: outside }],
    ]) {
      const attachedPromptCommand = {
        selection: selectedCommand, precedingBlockCount: blocks.length - 1,
        ...(attachments && { attachments }),
      }
      Object.assign(last, { attachedPromptCommand })
      const { messages, model } = await prepare(frame, [agent])
      expect(messages[0]).toMatchObject({ uuid: frame.uuid, selectedCommand })
      expect(messages[0]).not.toHaveProperty('commandMaterials')
      const payload = JSON.stringify(model)
      expect(payload).not.toContain('PRIVATE_FILE')
      expect(payload).not.toContain(outside)
      expect(payload.match(/SELECTED_FILE/g)).toHaveLength(1)
      expect(model.filter(block => block.type === 'image')).toHaveLength(1)
    }
  })

  test('the CLI rejects a replaced context block even if the UTF-16 length still matches', async () => {
    const { default: agent } = await import('../../commands/agent.js')
    using prompt = spyOn(agent, 'getPromptForCommand')
    const prefix = chatSelection + '\n\n'
    const frame = await sendAttachments(prefix + '/agent debugger 检查', [], {
      selectedCommand: { kind: 'agent', name: 'debugger', contextLength: prefix.length },
    })
    frame.message.content[0] = { type: 'text', text: prefix.replace('chat', 'fake') }
    const { messages } = await prepare(frame, [agent])
    expect(prompt).not.toHaveBeenCalled()
    expect(messages[0]).not.toHaveProperty('selectedCommand')
    expect(messages[0]).not.toHaveProperty('commandMaterials')
  })

  test('invalid boundaries and a slash inside a quote cannot become an active command', async () => {
    const quoted = chatSelection + '\n\n'
    const input = quoted + '/audit 检查'
    for (const contextLength of [0, -1, 2.5, quoted.length - 1, quoted.length + 1,
      quoted.indexOf('/audit'), input.length + 1]) {
      const frame = await sendAttachments(input, [], { selectedCommand: { kind: 'workflow', name: 'audit', contextLength } })
      expect(frame.message.content).toEqual([{ type: 'text', text: input }])
    }
    for (const prefix of [
      'ordinary body\n\n',
      'Referenced workspace context:\nplain\n\n',
      'Referenced workspace context:\n@"src/app.ts:L1":\nComment: line\n\nordinary body\n\n',
      'Referenced chat context:\nUser message:\n```\nquote\n\n',
      'Referenced chat context:\nUser message:\n```\n  \n```\n\n',
      'Referenced chat context:\nUser message:\n```\n```md\ninner quote\n```\n\n',
    ]) {
      const frame = await sendAttachments(prefix + '/audit 检查', [], {
        selectedCommand: { kind: 'workflow', name: 'audit', contextLength: prefix.length },
      })
      expect(frame.message.content).toEqual([{ type: 'text', text: prefix + '/audit 检查' }])
    }
  })

  test('a stale workflow keeps ordinary context, text, files and image without invoking the replacement skill', async () => {
    const { default: agent } = await import('../../commands/agent.js')
    const prompt = mock(agent.getPromptForCommand)
    const prefix = diffComment + '\n\n'
    const input = prefix + '/audit 检查'
    const file = path.join(tmpDir, 'notes app.ts')
    const frame = await sendAttachments(input, [{ type: 'file', path: file }, imageAttachment], {
      selectedCommand: { kind: 'workflow', name: 'audit', contextLength: prefix.length },
    })
    const { messages } = await prepare(frame, [{ ...agent, name: 'audit', source: 'plugin', getPromptForCommand: prompt }])
    expect(prompt).not.toHaveBeenCalled()
    expect(messages[0]).toMatchObject({
      uuid: frame.uuid, type: 'user', message: { content: [
        { type: 'text', text: `@"${file}" ${input}` }, { type: 'image' },
        { type: 'text', text: expect.stringContaining('source: ') },
      ] },
    })
    expect(messages[0]).not.toHaveProperty('selectedCommand')
    expect(messages[0]).not.toHaveProperty('commandMaterials')
    const textOnly = await sendAttachments(input, [], {
      selectedCommand: { kind: 'workflow', name: 'audit', contextLength: prefix.length },
    })
    const stale = await prepare(textOnly, [{ ...agent, name: 'audit', source: 'plugin', getPromptForCommand: prompt }])
    expect(stale.messages[0]).toMatchObject({ message: { content: [{ type: 'text', text: input }] } })
    expect(prompt).not.toHaveBeenCalled()
  })

  for (const kind of ['agent', 'workflow'] as const) {
    test.each(['file', 'image', 'both'])(kind + ' runs once with %s and keeps exact context, references and file denials', async mode => {
      const { default: agent } = await import('../../commands/agent.js')
      const { FileReadTool } = await import('../../tools/FileReadTool/FileReadTool.js')
      const { createWorkflowCommand } = await import('../../tools/WorkflowTool/createWorkflowCommand.js')
      const command = kind === 'agent' ? agent : createWorkflowCommand({
        name: 'audit', source: 'projectSettings', description: 'Audit', script: 'throw new Error("never run")',
      })
      if (command.type !== 'prompt') throw new Error('Expected a prompt command')
      using prompt = spyOn(command, 'getPromptForCommand')
      using read = spyOn(FileReadTool, 'call')
      const body = await resolveSessionReferenceContext(
        '检查代码\n\n  > /clear\n  > /login\n    保留缩进', [{ sessionId: 'source' }], async () => true,
      )
      const args = kind === 'agent' ? 'debugger ' + body : body
      const input = '/' + command.name + ' ' + args
      const file = path.join(tmpDir, 'review notes.md')
      const denied = path.join(tmpDir, 'denied.md')
      await fs.writeFile(file, 'ATTACHED_FILE_BODY')
      await fs.writeFile(denied, 'DENIED_FILE_BODY')
      const files = mode === 'image' ? [] : [file, denied].map(path => ({ type: 'file' as const, path }))
      const images = mode === 'file' ? [] : [imageAttachment]
      const frame = await sendAttachments(input, [...files, ...images], {
        selectedCommand: { kind, name: kind === 'agent' ? 'debugger' : 'audit' },
      })
      const { messages, model, allowed } = await prepare(frame, [command])
      expect(prompt).toHaveBeenCalledTimes(1)
      expect(prompt.mock.calls[0]?.[0]).toBe(args)
      expect(frame.message.content.at(-1)).toMatchObject({ type: 'text', text: input })
      expect(messages.filter(message => message.uuid === frame.uuid)).toMatchObject([{
        type: 'user', message: { content: [
          '<command-message>' + command.name + '</command-message>',
          '<command-name>/' + command.name + '</command-name>',
          '<command-args>' + args + '</command-args>',
        ].join('\n') },
      }])
      expect(allowed).toEqual(kind === 'agent' ? ['Agent'] : [])
      if (mode === 'file') expect(messages[0]).toMatchObject({ commandMaterials: { attachments: files } })
      expect(read.mock.calls.map(([input]) => input.file_path)).toEqual(files.length ? [file] : [])
      const extracted = messages.flatMap(message =>
        message.type === 'attachment' && message.attachment.type === 'file' ? [message.attachment.filename] : [])
      expect(extracted).toEqual(files.length ? [file] : [])
      const payload = JSON.stringify(model)
      expect(payload).not.toContain('attachedPromptCommand')
      expect(payload.match(/ATTACHED_FILE_BODY/g) ?? []).toHaveLength(files.length ? 1 : 0)
      expect(payload).not.toContain('DENIED_FILE_BODY')
      expect(model.filter(block => block.type === 'image').map(block => block.source)).toEqual(
        images.map(image => ({ type: 'base64', media_type: 'image/png', data: image.data })),
      )
      expect(payload.match(/\[Image(?: source|: source): /g) ?? []).toHaveLength(images.length)
      expect(payload.match(kind === 'agent' ? /Pass this exact prompt/g : /Run the saved workflow/g)).toHaveLength(1)
    })
  }

  test('a newly saved workflow and an already registered plugin workflow use the same guarded path', async () => {
    const { default: agent } = await import('../../commands/agent.js')
    const { createWorkflowCommand } = await import('../../tools/WorkflowTool/createWorkflowCommand.js')
    const { saveWorkflowScript } = await import('../../utils/workflows/save.js')
    const script = "export const meta = { name: 'fresh-audit', description: 'Audit' }\nthrow new Error('script body')"
    expect(await saveWorkflowScript({ scope: 'user', script })).toMatchObject({ name: 'fresh-audit' })
    const plugin = createWorkflowCommand({ name: 'checks:audit', source: 'plugin', description: 'Audit', script })
    for (const name of ['fresh-audit', plugin.name]) {
      const frame = await sendAttachments('/' + name + ' 检查', [imageAttachment], {
        selectedCommand: { kind: 'workflow', name },
      })
      const { model } = await prepare(frame, [agent, plugin])
      const payload = JSON.stringify(model)
      expect(payload.match(/Run the saved workflow/g) ?? [], name).toHaveLength(1)
      expect(payload).not.toContain('script body')
    }
  })

  test('ordinary input, quoted commands, stale picks and reserved names keep the original attachment layout', async () => {
    const file = { type: 'file' as const, path: path.join(tmpDir, 'audit', 'agent review.md') }
    const selectedCommand = { kind: 'workflow' as const, name: 'audit' }
    const examples: Array<[string, SendOptions?, object?]> = [
      ['普通消息 /audit 检查', { selectedCommand }],
      ['> /audit 检查', { selectedCommand }],
      ['选区\n/agent debugger 检查', { selectedCommand: { kind: 'agent', name: 'debugger' } }],
      ['/audit 检查'],
      ['/audit 检查', { selectedCommand: { kind: 'workflow', name: 'other' } }],
      ['/audit (MCP) 检查', { selectedCommand }],
      ['/agent debugger 检查', { selectedCommand: { kind: 'agent', name: 'other' } }],
      ['/agent debugger', { selectedCommand: { kind: 'agent', name: 'debugger' } }],
      [await resolveSessionReferenceContext('/agent debugger', [{ sessionId: 'source' }], async () => true),
        { selectedCommand: { kind: 'agent', name: 'debugger' } }],
      ['/audit 检查', { selectedCommand, synthetic: true }],
      ['/audit 检查', { selectedCommand }, { lean: true }],
      ['/audit 检查', { selectedCommand }, { teamWorker: {} }],
      ['/audit 检查', { selectedCommand }, { cliRuntime: { cliRuntimeId: 'installed' } }],
    ]
    for (const name of ['clear', 'login', 'logout', 'branch', 'fork', 'settings', 'compact', 'agent']) {
      examples.push(['/' + name + ' 检查', { selectedCommand: { kind: 'workflow', name } }])
    }
    for (const [input, options, session] of examples) {
      const frame = await sendAttachments(input, [file, imageAttachment], options, session)
      expect(frame.message.content, input).toMatchObject([
        { type: 'text', text: `@"${file.path}" ${input}` },
        { type: 'image' },
        { type: 'text', text: expect.stringContaining('source: ') },
      ])
    }
    const runtime = await new ConversationService().prepareRuntimeAttachments('bound', [file], false)
    expect(runtime.history('/audit 检查')).toEqual([{ type: 'text', text: `@"${file.path}" /audit 检查` }])
  })

  test('a file name containing another mention cannot introduce an extra read on a mixed turn', async () => {
    const { default: agent } = await import('../../commands/agent.js')
    const file = path.join(tmpDir, 'notes @other.md')
    await fs.writeFile(file, 'SELECTED_BODY')
    await fs.writeFile(path.join(tmpDir, 'other.md'), 'UNSELECTED_BODY')
    const frame = await sendAttachments('/agent debugger 检查', [{ type: 'file', path: file }, imageAttachment], {
      selectedCommand: { kind: 'agent', name: 'debugger' },
    })
    const { model } = await prepare(frame, [agent])
    expect(JSON.stringify(model)).not.toContain('UNSELECTED_BODY')
  })

  test.each([false, true])('a selection cannot dispatch a same-name skill, an alias or a disabled workflow (image %s)', async withImage => {
    const { createWorkflowCommand } = await import('../../tools/WorkflowTool/createWorkflowCommand.js')
    const workflow = createWorkflowCommand({ name: 'audit', source: 'userSettings', description: 'Audit', script: '' })
    if (workflow.type !== 'prompt') throw new Error('Expected a workflow')
    const prompt = mock(workflow.getPromptForCommand)
    const frame = await sendAttachments('/audit 检查', withImage ? [imageAttachment] : [], {
      selectedCommand: { kind: 'workflow', name: 'audit' },
    })
    const conflicts: Command[] = [
      { ...workflow, kind: undefined, source: 'plugin', getPromptForCommand: prompt },
      { ...workflow, name: 'other', aliases: ['audit'], getPromptForCommand: prompt },
      { ...workflow, isEnabled: () => false, getPromptForCommand: prompt },
      { ...workflow, isMcp: true, getPromptForCommand: prompt },
      { ...workflow, userInvocable: false, getPromptForCommand: prompt },
      { ...workflow, disableNonInteractive: true, getPromptForCommand: prompt },
    ]
    for (const command of conflicts) {
      const { messages } = await prepare(frame, [command])
      expect(messages.some(message => message.type === 'attachment' && message.attachment.type === 'command_permissions')).toBe(false)
    }
    const { default: agent } = await import('../../commands/agent.js')
    const agentFrame = await sendAttachments('/agent debugger 检查', withImage ? [imageAttachment] : [], {
      selectedCommand: { kind: 'agent', name: 'debugger' },
    })
    await prepare(agentFrame, [{ ...agent, source: 'plugin', getPromptForCommand: prompt }, agent])
    expect(prompt).not.toHaveBeenCalled()
  })

  test('changing the command in transit cannot redirect a selection to another workflow or agent', async () => {
    const { default: agent } = await import('../../commands/agent.js')
    const { createWorkflowCommand } = await import('../../tools/WorkflowTool/createWorkflowCommand.js')
    const workflow = createWorkflowCommand({ name: 'other', source: 'userSettings', description: 'Other', script: '' })
    if (workflow.type !== 'prompt') throw new Error('Expected a workflow')
    using agentPrompt = spyOn(agent, 'getPromptForCommand')
    using workflowPrompt = spyOn(workflow, 'getPromptForCommand')
    for (const kind of ['agent', 'workflow'] as const) {
      const frame = await sendAttachments(kind === 'agent' ? '/agent debugger 检查' : '/audit 检查', [imageAttachment], {
        selectedCommand: { kind, name: kind === 'agent' ? 'debugger' : 'audit' },
      })
      const last = frame.message.content.at(-1)
      if (last?.type !== 'text') throw new Error('Expected a command block')
      last.text = kind === 'agent' ? '/agent other 检查' : '/other 检查'
      await prepare(frame, [agent, workflow])
    }
    expect(agentPrompt).not.toHaveBeenCalled()
    expect(workflowPrompt).not.toHaveBeenCalled()
  })

  test('skip and synthetic input stay literal even if a selected frame is supplied', async () => {
    const { default: agent } = await import('../../commands/agent.js')
    using prompt = spyOn(agent, 'getPromptForCommand')
    const frame = await sendAttachments('/agent debugger 检查', [imageAttachment], {
      selectedCommand: { kind: 'agent', name: 'debugger' },
    })
    for (const options of [{ isSynthetic: true }, { skipSlashCommands: true }]) {
      const { model } = await prepare(frame, [agent], options)
      expect(JSON.stringify(model)).toContain('/agent debugger 检查')
      expect(JSON.stringify(model)).not.toContain('attachedPromptCommand')
    }
    frame.message.content.unshift({ type: 'text', text: 'unrelated prompt' })
    const mixed = await prepare(frame, [agent])
    expect(JSON.stringify(mixed.model)).toContain('unrelated prompt')
    expect(JSON.stringify(mixed.model)).toContain('/agent debugger 检查')
    expect(prompt).not.toHaveBeenCalled()
  })
})

function createOversizedPngHeader() {
  const buffer = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer)
  buffer.writeUInt32BE(13, 8)
  buffer.write('IHDR', 12, 'ascii')
  buffer.writeUInt32BE(9000, 16)
  buffer.writeUInt32BE(9000, 20)
  return buffer
}
