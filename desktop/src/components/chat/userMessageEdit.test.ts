import { describe, expect, it } from 'vitest'
import type { UIAttachment, UIMessage } from '../../types/chat'
import { withAgentTeamRequest } from '../../lib/agentTeamRequest'
import { useCapabilityCatalogStore } from '../../stores/capabilityCatalogStore'
import { mapHistoryMessagesToUiMessages } from '../../stores/chatStore'
import { formatWorkspaceReferencePrompt, type WorkspaceChatReference } from '../../stores/workspaceChatContextStore'
import {
  buildUserMessageResendPayload,
  countLaterUserTurns,
  createUserMessageEditDraft,
  userMessageComposerPrefill,
  withSessionMentions,
  type UserMessageEditDraft,
} from './userMessageEdit'

const labels = { contextReferencesOnly: (count: number) => `Added ${count} references` }

const WORKSPACE_PROMPT = [
  'Referenced workspace context:',
  '@"src/app.ts:L3-L5":',
  'Comment: why does this loop',
  '```typescript',
  'for (;;) {}',
  '```',
].join('\n')

describe('createUserMessageEditDraft', () => {
  it('rebuilds a picked command from the remaining references without moving quotes into its arguments', () => {
    const commandInput = '/agent debugger 对比 @source'
    const selectedCommand = { kind: 'agent', name: 'debugger' } as const
    const quote = '  const value = 1\n    return value  '
    const chat = '  引用 🐳 @source\n\n/agent debugger quoted\n```  '
    const workspace = [
      'Referenced workspace context:', '@"src/app.ts:old:L3-L4":', 'Comment: 检查缩进',
      '```typescript', quote, '```',
    ].join('\n')
    const conversation = ['Referenced chat context:', 'Assistant message:', '````', chat, '````'].join('\n')
    const prefix = workspace + '\n' + conversation + '\n\n'
    const sessionReferences = [{ sessionId: 'source' }]
    const draft = withSessionMentions(createUserMessageEditDraft({
      content: commandInput, commandInput, sessionReferences,
      modelContent: '<command-name>/agent</command-name><command-args>debugger 对比 @source</command-args>',
      selectedCommand: { ...selectedCommand, contextLength: prefix.length },
      attachments: [
        { type: 'file', name: 'app.ts', path: 'src/app.ts', diffSide: 'old', lineStart: 3, lineEnd: 4, note: '检查缩进', quote },
        { type: 'file', name: '引用', referenceKind: 'chat-selection', sourceRole: 'assistant', quote: chat },
      ],
    }))
    expect(draft.text).toBe(commandInput)
    expect(draft.selectedCommand).toEqual(selectedCommand)
    expect(draft.mentions).toMatchObject([{ kind: 'session', id: 'source', tokenOrdinal: 0 }])
    const edited = { ...draft, text: commandInput + ' 再查' }
    const payload = buildUserMessageResendPayload(edited, labels)!
    expect(payload.content).toBe(prefix + edited.text)
    expect(payload.options.selectedCommand).toEqual({ ...selectedCommand, contextLength: prefix.length })
    expect(payload.options.sessionReferences).toEqual(sessionReferences)
    expect(payload.attachments).toMatchObject([{ path: 'src/app.ts', quote }])
    expect(payload.options.displayAttachments).toMatchObject([
      { diffSide: 'old' }, { referenceKind: 'chat-selection', sourceRole: 'assistant', quote: chat },
    ])
    expect(payload.droppedAttachmentCount).toBe(0)
    const chatOnly = { ...edited, attachments: edited.attachments.slice(1) }
    const retry = buildUserMessageResendPayload(chatOnly, labels)!
    expect(retry.content).toBe(conversation + '\n\n' + edited.text)
    expect(retry.attachments).toEqual([])
    expect(retry.options.selectedCommand).toEqual({ ...selectedCommand, contextLength: conversation.length + 2 })
    expect(buildUserMessageResendPayload({ ...edited, attachments: [] }, labels)!.options.selectedCommand).toEqual(selectedCommand)
    expect(userMessageComposerPrefill(edited)).toMatchObject({ text: edited.text, selectedCommand, attachments: edited.attachments })
  })

  it('uses the recorded role before legacy chat labels and preserves selected code verbatim', () => {
    const commandInput = '/audit 检查'
    const selectedCommand = { kind: 'workflow', name: 'audit' } as const
    const draft = createUserMessageEditDraft({
      content: commandInput, commandInput, selectedCommand,
      attachments: [
        { type: 'file', name: 'Assistant message', referenceKind: 'chat-selection', sourceRole: 'user', quote: 'first' },
        { type: 'file', name: 'x.py', path: 'x.py', lineStart: 4, quote: '    pass  ' },
        { type: 'file', name: 'Assistant message', referenceKind: 'chat-selection', quote: 'second' },
      ],
    })
    const prefix = [
      'Referenced workspace context:', '@"x.py:L4":', '```python', '    pass  ', '```',
      'Referenced chat context:', 'User message:', '```', 'first', '```', 'Assistant message:', '```', 'second', '```', '', '',
    ].join('\n')
    const payload = buildUserMessageResendPayload(draft, labels)!
    expect(payload.content).toBe(prefix + commandInput)
    expect(payload.options.selectedCommand).toEqual({ ...selectedCommand, contextLength: prefix.length })
    expect(payload.attachments).toMatchObject([{ path: 'x.py', quote: '    pass  ' }])
  })

  it('requires an explicit matching selection at the start of the editable command', () => {
    const content = '/audit 检查'
    const xml = '<command-name>/audit</command-name><command-args>检查</command-args>'
    const selectedCommand = { kind: 'workflow', name: 'audit' } as const
    for (const message of [
      { content },
      { content, commandInput: content, modelContent: xml },
      { content, commandInput: '/audit2 检查', modelContent: xml, selectedCommand },
    ]) {
      const draft = createUserMessageEditDraft(message)
      expect(draft.selectedCommand).toBeUndefined()
      expect(buildUserMessageResendPayload(draft, labels)!.options.selectedCommand).toBeUndefined()
    }
    const draft = createUserMessageEditDraft({ content, commandInput: content, modelContent: xml, selectedCommand })
    expect(buildUserMessageResendPayload(draft, labels)!.options.selectedCommand).toEqual(selectedCommand)
    for (const text of [' /audit 检查', '/audit2 检查', '/other 检查', '/audit\n检查']) {
      const changed = { ...draft, text }
      expect(buildUserMessageResendPayload(changed, labels)!.options.selectedCommand).toBeUndefined()
      expect(userMessageComposerPrefill(changed).selectedCommand).toBeUndefined()
    }
  })

  it('reopens a live command before XML replay using the recorded boundary and chips', () => {
    const content = '/audit 检查'
    const quote = '  🐳\n\n/audit quoted  '
    const prefix = ['Referenced chat context:', 'Assistant message:', '```', quote, '```', '', ''].join('\n')
    const selectedCommand = { kind: 'workflow', name: 'audit', contextLength: prefix.length } as const
    const attachments: UIAttachment[] = [
      { type: 'file', name: 'notes.md', path: '/repo/notes.md' },
      { type: 'file', name: '引用', referenceKind: 'chat-selection', sourceRole: 'assistant', quote },
    ]
    const draft = createUserMessageEditDraft({
      content, modelContent: '@"/repo/notes.md" ' + prefix + content, selectedCommand, attachments,
    })
    expect(draft.text).toBe(content)
    expect(draft.attachments).toMatchObject(attachments)
    const payload = buildUserMessageResendPayload(draft, labels)!
    expect(payload.content).toBe(prefix + content)
    expect(payload.options.selectedCommand).toEqual(selectedCommand)
    expect(payload.attachments).toMatchObject([{ path: '/repo/notes.md' }])

    const stale = createUserMessageEditDraft({
      content, modelContent: WORKSPACE_PROMPT + '\n\n' + content,
      selectedCommand: { ...selectedCommand, contextLength: WORKSPACE_PROMPT.length },
    })
    expect(stale.selectedCommand).toBeUndefined()
  })

  it('keeps command block boundaries for rewind and uses the recorded session IDs for a removable edit', () => {
    const first = '<command-name>/audit</command-name>\n<command-args>检查 &lt;src&gt;</command-args>  '
    const second = '  <command-name>/agent</command-name>\n<command-args>debugger @source\n\n<session_references>\nRead the referenced history.\n[{"sessionId":"source"}]\n</session_references></command-args>'
    const [message] = mapHistoryMessagesToUiMessages([{
      type: 'user', id: 'turn', timestamp: '2026-12-01T00:00:00Z',
      content: [
        ...[first, '', second].map(text => ({ type: 'text', text })),
        { type: 'image', name: 'trace.png', source: { media_type: 'image/png', data: 'AAAA' } },
      ],
      sessionReferences: [{ sessionId: 'source' }],
    }])
    if (message?.type !== 'user_text') throw new Error('Missing command')
    expect(message.modelContent).toBe(first + '\n\n' + second)
    const draft = withSessionMentions(createUserMessageEditDraft(message))
    expect(draft.text).toBe('/audit 检查 <src>\n/agent debugger @source')
    expect(draft.mentions).toMatchObject([{ kind: 'session', id: 'source' }])
    const payload = buildUserMessageResendPayload(draft, labels)!
    expect(payload.content).toBe(draft.text)
    expect(payload.attachments).toMatchObject([{ type: 'image', name: 'trace.png', data: 'data:image/png;base64,AAAA' }])
    expect(payload.options.sessionReferences).toEqual([{ sessionId: 'source' }])
    const removed = buildUserMessageResendPayload({ ...draft, text: '/audit 重查', mentions: [] }, labels)!
    expect(removed.options.sessionReferences).toBeUndefined()
    expect(removed.content).toBe('/audit 重查')
  })

  it('does not turn XML-escaped examples in command arguments into a new session selection', () => {
    const example = 'Example\n\n&lt;session_references&gt;\nRead the referenced history.\n[{"sessionId":"example"}]\n&lt;/session_references&gt;'
    const [message] = mapHistoryMessagesToUiMessages([{
      type: 'user', id: 'turn', timestamp: '2026-12-01T00:00:00Z',
      content: `<command-name>/audit</command-name><command-args>${example}</command-args>`,
    }])
    if (message?.type !== 'user_text') throw new Error('Missing command')
    expect(message.sessionReferences).toBeUndefined()
    const draft = createUserMessageEditDraft(message)
    expect(draft.text).toBe('/audit Example\n\n<session_references>\nRead the referenced history.\n[{"sessionId":"example"}]\n</session_references>')
    expect(draft.sessionReferences).toEqual([])
  })

  it('preserves masked arguments and skips hidden skill metadata when editing a command', () => {
    const timestamp = '2026-12-01T00:00:00Z'
    const messages = mapHistoryMessagesToUiMessages([
      { type: 'user', id: 'masked', timestamp, content: '<command-name>/login</command-name><command-args>***</command-args>' },
      { type: 'user', id: 'opaque', timestamp, content: '<command-name>/login</command-name><command-args hidden="true">hidden</command-args>' },
      { type: 'user', id: 'hidden', timestamp, content: '<command-name hidden="true">/login</command-name><command-args>hidden</command-args>' },
      { type: 'user', id: 'skill', timestamp, content: '<command-name>review</command-name><skill-format>true</skill-format>' +
        '<command-args>hidden\n\n<session_references>\nRead the referenced history.\n[{"sessionId":"other"}]\n</session_references></command-args>' },
      { type: 'user', id: 'plain', timestamp, content: '/agent debugger @other' },
    ])
    const drafts = messages.flatMap(message => message.type === 'user_text' ? [createUserMessageEditDraft(message)] : [])
    expect(drafts.map(draft => draft.text)).toEqual(['/login ***', '/login', 'Skill(review)', '/agent debugger @other'])
    expect(drafts.map(draft => draft.sessionReferences)).toEqual([[], [], [], []])
  })

  it('edits the plain prompt of a message with nothing attached', () => {
    const draft = createUserMessageEditDraft({ content: 'Fix the login bug' })

    expect(draft).toEqual({ text: 'Fix the login bug', attachments: [], sessionReferences: [] })
  })

  it('turns the workspace reference prompt into a chip and keeps only the typed text', () => {
    // What the composer sends for a code selection: the server prefixes the
    // absolute path, then the reference block, then what the user typed.
    const draft = createUserMessageEditDraft({
      content: 'Please refactor',
      modelContent: `@"/repo/src/app.ts" ${WORKSPACE_PROMPT}\n\nPlease refactor`,
    })

    expect(draft.text).toBe('Please refactor')
    expect(draft.attachments).toEqual([
      expect.objectContaining({
        type: 'file',
        path: '/repo/src/app.ts',
        lineStart: 3,
        lineEnd: 5,
        note: 'why does this loop',
        quote: 'for (;;) {}',
        sendable: true,
      }),
    ])
  })

  it('keeps inline image data from the message and drops the generated image metadata line', () => {
    const draft = createUserMessageEditDraft({
      content: 'What is wrong here?',
      modelContent: 'What is wrong here?\n[Image source: /tmp/uploads/shot.png]',
      attachments: [{ type: 'image', name: 'shot.png', data: 'data:image/png;base64,AAAA', path: '/tmp/uploads/shot.png' }],
    })

    expect(draft.text).toBe('What is wrong here?')
    expect(draft.attachments).toEqual([
      expect.objectContaining({ type: 'image', data: 'data:image/png;base64,AAAA', sendable: true }),
    ])
  })

  it('moves the session-reference envelope out of the text', () => {
    const draft = createUserMessageEditDraft({
      content: 'Compare with that session',
      modelContent: 'Compare with that session\n\n<session_references>\nReferenced sessions:\n[{"sessionId":"session-b"}]\n</session_references>',
    })

    expect(draft.text).toBe('Compare with that session')
    expect(draft.sessionReferences).toEqual([{ sessionId: 'session-b' }])
  })

  it('does not bring back the placeholder written for an attachment-only prompt', () => {
    const draft = createUserMessageEditDraft({
      content: '',
      modelContent: '@"/repo/notes.md" Please analyze the attached files.',
    })

    expect(draft.text).toBe('')
    expect(draft.attachments).toEqual([expect.objectContaining({ type: 'file', path: '/repo/notes.md' })])
  })

  it('keeps a chat selection once, in the text the model saw, not again as a chip', () => {
    const chatBlock = 'Referenced chat context:\nAssistant message:\n```\nuse a mutex\n```'
    const draft = createUserMessageEditDraft({
      content: 'Why?',
      modelContent: `${chatBlock}\n\nWhy?`,
      attachments: [{ type: 'file', name: 'Assistant message', referenceKind: 'chat-selection', quote: 'use a mutex' }],
    })

    expect(draft.text).toBe(`${chatBlock}\n\nWhy?`)
    expect(draft.attachments).toEqual([])
  })

  it('leaves quoted mentions and skill examples literal when restoring the actual pills', () => {
    const skill = 'Use the Skill tool with skill: "tools:review" for this request.'
    const selection = formatWorkspaceReferencePrompt([{
      id: 'quote', kind: 'chat-selection', name: 'Assistant message', path: '', sourceRole: 'assistant',
      quote: `Example @source\n\`\`\`\n${skill}\n\`\`\``,
    }])
    const modelContent = `${selection}\n\nAsk @source to ${skill}`
    const draft = withSessionMentions(createUserMessageEditDraft({
      content: 'Ask @source to @review', modelContent, sessionReferences: [{ sessionId: 'source' }],
    }))
    expect(draft.text).toBe(`${selection}\n\nAsk @source to @review`)
    expect(draft.mentions).toMatchObject([
      { kind: 'session', id: 'source', tokenOrdinal: 1 },
      { kind: 'skill', id: 'tools:review', tokenOrdinal: 0 },
    ])
    expect(buildUserMessageResendPayload(draft, labels)?.content).toBe(modelContent)
  })

  it.each([false, true])('preserves distinct suffix paths from composer references (loaded: %s)', (loaded) => {
    const reference: WorkspaceChatReference = {
      id: 'root-selection', kind: 'code-selection', name: 'config.ts',
      path: 'config.ts', absolutePath: '/repo/config.ts',
      lineStart: 1, lineEnd: 1, quote: 'root config',
    }
    const referencePrompt = formatWorkspaceReferencePrompt([reference])
    // ChatInput prefixes uploads before the absolute workspace reference paths.
    // Previously the display parser consumed the upload as the selection and
    // editing permanently dropped that distinct file from the model payload.
    const liveAttachments: UIAttachment[] = [
      { type: 'file', name: 'config.ts', path: '/repo/sub/config.ts', mimeType: 'text/typescript' },
      { type: 'file', name: reference.name, path: reference.path,
        lineStart: reference.lineStart, lineEnd: reference.lineEnd, quote: reference.quote },
    ]
    const draft = createUserMessageEditDraft({
      content: 'Compare these',
      modelContent: `@"/repo/sub/config.ts" @"${reference.absolutePath}" ${referencePrompt}\n\nCompare these`,
      // The old history display parser has already omitted the wrong prefix.
      attachments: loaded
        ? [{ type: 'file', name: 'config.ts', path: '/repo/config.ts' }, liveAttachments[1]!]
        : liveAttachments,
    })
    const payload = buildUserMessageResendPayload(draft, labels)!
    expect(payload.attachments.map(attachment => attachment.path))
      .toEqual(['/repo/sub/config.ts', '/repo/config.ts'])
    expect(payload.attachments[1]).toMatchObject({ lineStart: 1, quote: 'root config' })
    if (!loaded) expect(payload.attachments[0]?.mimeType).toBe('text/typescript')
  })

  it('keeps separate selections and their original diff metadata on one file', () => {
    const references: WorkspaceChatReference[] = [
      { id: 'first', kind: 'code-comment', path: 'src/config.ts', absolutePath: '/repo/src/config.ts',
        name: 'config.ts', lineStart: 2, diffSide: 'old', hunkId: 'hunk-first', note: ' first ', quote: ' first quote ' },
      { id: 'second', kind: 'code-comment', path: 'src/config.ts', absolutePath: '/repo/src/config.ts',
        name: 'config.ts', lineStart: 8, diffSide: 'new', hunkId: 'hunk-second', quote: 'second quote' },
    ]
    const draft = createUserMessageEditDraft({
      content: 'Review',
      modelContent: `@"/repo/other/src/config.ts" @"/repo/src/config.ts" @"/repo/src/config.ts" ${formatWorkspaceReferencePrompt(references)}\n\nReview`,
      attachments: [
        { type: 'file', name: 'config.ts', path: '/repo/other/src/config.ts' },
        ...references.map((reference): UIAttachment => ({
          type: 'file', name: reference.name, path: reference.path, lineStart: reference.lineStart,
          diffSide: reference.diffSide, hunkId: reference.hunkId, note: reference.note, quote: reference.quote,
        })),
      ],
    })
    expect(draft.attachments.map(attachment => attachment.path))
      .toEqual(['/repo/other/src/config.ts', '/repo/src/config.ts', '/repo/src/config.ts'])
    expect(draft.attachments[1]).toMatchObject({ hunkId: 'hunk-first', lineStart: 2, diffSide: 'old' })
    expect(draft.attachments[2]).toMatchObject({ hunkId: 'hunk-second', lineStart: 8, diffSide: 'new' })
  })

  it('merges exact original attachment metadata instead of losing image data and directory identity', () => {
    const draft = createUserMessageEditDraft({
      content: 'Look',
      modelContent: '@"/repo/shot.png" @"/repo/assets" Look',
      attachments: [
        { type: 'image', name: 'Original screenshot', path: '/repo/shot.png', data: 'data:image/png;base64,AAAA', mimeType: 'image/png' },
        { type: 'file', name: 'assets', path: '/repo/assets', isDirectory: true },
      ],
    })
    expect(draft.attachments).toHaveLength(2)
    expect(draft.attachments[0]).toMatchObject({ name: 'Original screenshot', data: 'data:image/png;base64,AAAA', mimeType: 'image/png' })
    expect(draft.attachments[1]).toMatchObject({ isDirectory: true })
    expect(buildUserMessageResendPayload(draft, labels)?.attachments[0])
      .toEqual({ type: 'image', name: 'Original screenshot', mimeType: 'image/png', data: 'data:image/png;base64,AAAA' })
  })

  it('marks an attachment with neither data nor a path as not sendable', () => {
    const draft = createUserMessageEditDraft({
      content: 'Summarize',
      attachments: [{ type: 'file', name: 'report.pdf' }],
    })

    expect(draft.attachments).toEqual([expect.objectContaining({ name: 'report.pdf', sendable: false })])
  })
})

describe('buildUserMessageResendPayload', () => {
  it('formats both recorded selections but only uploads the explicitly bound file', () => {
    const commandInput = '/audit 检查'
    const selectedCommand = { kind: 'workflow', name: 'audit' } as const
    const bound = {
      type: 'file', name: 'app.ts', path: '/repo/src/app.ts', referencePath: 'src/app.ts', lineStart: 3, quote: '  bound()',
    } as const
    const unbound = {
      type: 'file', name: 'app.ts', referencePath: 'app.ts', lineStart: 8, quote: '  quoted()\r\n    next()  ',
    } as const
    const draft = createUserMessageEditDraft({
      content: commandInput, commandInput, selectedCommand, attachments: [bound, unbound],
    })
    const header = 'Referenced workspace context:\n'
    const first = '@"src/app.ts:L3":\n```typescript\n  bound()\n```'
    const second = '@"app.ts:L8":\n```typescript\n  quoted()\r\n    next()  \n```'
    const prefix = header + first + '\n' + second + '\n\n'
    const payload = buildUserMessageResendPayload(draft, labels)!
    expect(payload.content).toBe(prefix + commandInput)
    expect(payload.options.selectedCommand).toEqual({ ...selectedCommand, contextLength: prefix.length })
    expect(payload.attachments).toMatchObject([{ path: bound.path, quote: bound.quote }])
    expect(payload.options.displayAttachments).toEqual([bound, unbound])
    expect(payload.droppedAttachmentCount).toBe(0)
    const quoteOnly = buildUserMessageResendPayload({ ...draft, attachments: draft.attachments.slice(1) }, labels)!
    expect(quoteOnly.content).toBe(header + second + '\n\n' + commandInput)
    expect(quoteOnly.attachments).toEqual([])

    // After removing the slash head, the next live bubble has the ordinary
    // model-facing prefix. Its shorter location must not claim the bound upload.
    const edited = buildUserMessageResendPayload({ ...draft, text: 'plain follow-up' }, labels)!
    const reopened = createUserMessageEditDraft({
      content: edited.options.displayContent,
      modelContent: `@"${bound.path}" ${edited.content}`,
      attachments: [bound, unbound],
    })
    const retried = buildUserMessageResendPayload(reopened, labels)!
    expect(retried.attachments).toEqual(edited.attachments)
    expect(retried.content).toBe(edited.content)
    expect(retried.options.selectedCommand).toBeUndefined()
  })

  it('sends the edited text alone when nothing is attached', () => {
    const payload = buildUserMessageResendPayload(
      { text: '  Fix the signup bug  ', attachments: [], sessionReferences: [] },
      labels,
    )

    expect(payload).toEqual({
      content: 'Fix the signup bug',
      attachments: [],
      options: { displayContent: 'Fix the signup bug', displayAttachments: [] },
      droppedAttachmentCount: 0,
    })
  })

  it('rebuilds the reference prompt in front of the edited text and keeps the file attached', () => {
    const draft = createUserMessageEditDraft({
      content: 'Please refactor',
      modelContent: `@"/repo/src/app.ts" ${WORKSPACE_PROMPT}\n\nPlease refactor`,
    })
    const payload = buildUserMessageResendPayload({ ...draft, text: 'Please delete it instead' }, labels)!

    expect(payload.content).toBe(`${WORKSPACE_PROMPT.replace('src/app.ts', '/repo/src/app.ts')}\n\nPlease delete it instead`)
    expect(payload.attachments).toEqual([
      expect.objectContaining({ type: 'file', path: '/repo/src/app.ts', lineStart: 3, lineEnd: 5 }),
    ])
    expect(payload.options.displayContent).toBe('Please delete it instead')

    // The resent prompt must read back as the same draft, or a second edit of
    // the replacement would drift.
    const reread = createUserMessageEditDraft({
      content: 'Please delete it instead',
      modelContent: `@"/repo/src/app.ts" ${payload.content}`,
    })
    expect(reread.text).toBe('Please delete it instead')
    expect(reread.attachments.map(({ id: _id, ...rest }) => rest))
      .toEqual(draft.attachments.map(({ id: _id, ...rest }) => rest))
  })

  it('drops the reference prompt with its chip when the user removes it', () => {
    const draft = createUserMessageEditDraft({
      content: 'Please refactor',
      modelContent: `@"/repo/src/app.ts" ${WORKSPACE_PROMPT}\n\nPlease refactor`,
    })
    const payload = buildUserMessageResendPayload({ ...draft, attachments: [] }, labels)!

    expect(payload.content).toBe('Please refactor')
    expect(payload.attachments).toEqual([])
  })

  it('sends an image by its data and not by its upload path', () => {
    const payload = buildUserMessageResendPayload({
      text: 'Now?',
      attachments: [{ id: 'a', type: 'image', name: 'shot.png', data: 'data:image/png;base64,AAAA', path: '/tmp/shot.png', mimeType: 'image/png', sendable: true }],
      sessionReferences: [],
    }, labels)!

    expect(payload.attachments).toEqual([
      { type: 'image', name: 'shot.png', mimeType: 'image/png', data: 'data:image/png;base64,AAAA' },
    ])
  })

  it('carries session references as an option, not inside the text', () => {
    const payload = buildUserMessageResendPayload(
      { text: 'Compare', attachments: [], sessionReferences: [{ sessionId: 'session-b' }] },
      labels,
    )!

    expect(payload.content).toBe('Compare')
    expect(payload.options.sessionReferences).toEqual([{ sessionId: 'session-b' }])
  })

  it('leaves unreadable attachments out and reports how many', () => {
    const draft: UserMessageEditDraft = {
      text: '',
      attachments: [
        { id: 'a', type: 'file', name: 'gone.pdf', sendable: false },
        { id: 'b', type: 'file', name: 'notes.md', path: '/repo/notes.md', sendable: true },
      ],
      sessionReferences: [],
    }
    const payload = buildUserMessageResendPayload(draft, labels)!

    expect(payload.attachments).toEqual([expect.objectContaining({ path: '/repo/notes.md' })])
    expect(payload.options.displayContent).toBe('Added 1 references')
    expect(payload.droppedAttachmentCount).toBe(1)
  })

  it('returns nothing to send for an empty draft', () => {
    expect(buildUserMessageResendPayload({ text: '   ', attachments: [], sessionReferences: [] }, labels)).toBeNull()
    expect(buildUserMessageResendPayload({
      text: '',
      attachments: [{ id: 'a', type: 'file', name: 'gone.pdf', sendable: false }],
      sessionReferences: [],
    }, labels)).toBeNull()
  })
})

describe('countLaterUserTurns', () => {
  const user = (id: string, extra: Partial<Extract<UIMessage, { type: 'user_text' }>> = {}): UIMessage => ({
    id, type: 'user_text', content: id, timestamp: 0, ...extra,
  })
  const reply = (id: string): UIMessage => ({ id, type: 'assistant_text', content: id, timestamp: 0 })

  it('counts only the real user turns after the target', () => {
    const messages = [
      user('u1'), reply('a1'),
      user('u2'), reply('a2'),
      user('teammate', { teammateFrom: 'reviewer' }),
      user('u3'), reply('a3'),
      user('queued', { optimisticQueued: true }),
      user('pending', { pending: true }),
    ]

    expect(countLaterUserTurns(messages, 'u1')).toBe(2)
    expect(countLaterUserTurns(messages, 'u3')).toBe(0)
    expect(countLaterUserTurns(messages, 'missing')).toBe(0)
  })
})

describe('capability pills in edit and resend', () => {
  const SKILL = 'Use the Skill tool with skill: "frontend-design" for this request.'

  it('restores the team switch and the skill pill, and sends both again', () => {
    const modelContent = withAgentTeamRequest(`${SKILL} 做个落地页`)
    const draft = createUserMessageEditDraft({ content: '@Frontend Design 做个落地页', modelContent })

    expect(draft).toEqual({
      text: '@frontend-design 做个落地页',
      attachments: [],
      sessionReferences: [],
      agentTeam: true,
      mentions: [{
        kind: 'skill', id: 'frontend-design', label: 'frontend-design', modelText: SKILL,
        path: '', isDirectory: false, tokenOrdinal: 0,
      }],
    })

    const payload = buildUserMessageResendPayload({ ...draft, text: '@frontend-design 做个官网' }, labels)
    expect(payload?.content).toBe(withAgentTeamRequest(`${SKILL} 做个官网`))
    expect(payload?.options.displayContent).toBe('@frontend-design 做个官网')
  })

  it('sends neither the team block nor the skill once the user removes them', () => {
    const draft = createUserMessageEditDraft({ content: `${SKILL} 做个落地页`, modelContent: withAgentTeamRequest(`${SKILL} 做个落地页`) })
    const payload = buildUserMessageResendPayload({ ...draft, text: '做个落地页', agentTeam: false }, labels)
    expect(payload?.content).toBe('做个落地页')
  })

  it('edits a pill under the name the composer showed and still sends its identity', () => {
    useCapabilityCatalogStore.getState().remember([
      { kind: 'skill', id: 'frontend-design', name: 'frontend-design', displayName: 'Frontend Design', description: '', source: 'skills', modelText: SKILL },
    ])
    try {
      const draft = createUserMessageEditDraft({ content: `${SKILL} 做个落地页` })
      expect(draft.text).toBe('@Frontend Design 做个落地页')
      expect(buildUserMessageResendPayload(draft, labels)?.content).toBe(`${SKILL} 做个落地页`)
    } finally {
      useCapabilityCatalogStore.setState({ entries: {} })
    }
  })

  it('keeps a reloaded skill message editable without the English instruction', () => {
    const draft = createUserMessageEditDraft({ content: `${SKILL} 做个落地页` })
    expect(draft.text).toBe('@frontend-design 做个落地页')
    expect(draft.agentTeam).toBeUndefined()
    expect(buildUserMessageResendPayload(draft, labels)?.content).toBe(`${SKILL} 做个落地页`)
  })

  it('tells a pill from literal text that spells the same token, in both directions', () => {
    // The user typed "@frontend-design" by hand, then picked the real pill.
    const draft = createUserMessageEditDraft({ content: `写 @frontend-design 文档，然后 ${SKILL} 做页面` })
    expect(draft.text).toBe('写 @frontend-design 文档，然后 @frontend-design 做页面')
    expect(draft.mentions).toEqual([expect.objectContaining({ id: 'frontend-design', tokenOrdinal: 1 })])
    expect(buildUserMessageResendPayload(draft, labels)?.content)
      .toBe(`写 @frontend-design 文档，然后 ${SKILL} 做页面`)
  })

  it('sends the model text of the pill the editor kept, wherever the user moved it', () => {
    const draft = createUserMessageEditDraft({ content: `${SKILL} 做个落地页` })
    const moved = { ...draft, text: '做个落地页 @frontend-design', mentions: [{ ...draft.mentions![0]!, tokenOrdinal: 0 }] }
    expect(buildUserMessageResendPayload(moved, labels)?.content).toBe(`做个落地页 ${SKILL}`)
  })
})
