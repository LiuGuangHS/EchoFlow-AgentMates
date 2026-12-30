import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  approvalConnectionReady,
  getPendingPermission,
  getRuntimeApproval,
  listPendingPermissions,
  permissionChoices,
  permissionSource,
  useChatStore,
  type AskUserQuestionDraft,
  type PendingPermission,
} from '../../stores/chatStore'
import { useTabStore } from '../../stores/tabStore'
import { memberQuestionForTab, useTeamStore } from '../../stores/teamStore'
import { useTeamPlanStore } from '../../stores/teamPlanStore'
import { useTranslation } from '../../i18n'
import { ArrowRight, Check, CircleCheck, Info, MessageCircleQuestion, MessagesSquare, Send } from 'lucide-react'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { checkUserMessageBudget, userMessageFrame } from '@/lib/userMessageBudget'
import { isTouchH5Document } from '@/lib/touchH5'
import { connectionSignal } from '@/api/connectionLifetime'
import { QuestionAnswerInput } from './QuestionAnswerInput'
import { buildQuestionAnswers, displayAnswer, savedQuestionImages, type QuestionImages } from './questionAnswers'
import { AttachmentGallery } from './AttachmentGallery'
import { PendingDecisionMarker } from './PendingDecisionMarker'
import {
  ASK_USER_QUESTION_CLARIFY_WITH_QUESTIONS_PREFIX,
  ASK_USER_QUESTION_EXPIRED_ANSWER_PREFIX,
} from '../../../../src/constants/messages'

type QuestionOption = {
  label: string
  description?: string
}

type Question = {
  question: string
  header?: string
  options?: QuestionOption[]
  multiSelect?: boolean
}

type Props = {
  sessionId?: string | null
  requestId?: string
  requestInstanceId?: string
  agentId?: string
  displayName?: string
  toolUseId: string
  input: unknown
  result?: unknown
  /**
   * A user message exists after this question in the transcript — the user has
   * already moved past it, so no live permission request can still be on its way.
   * Computed by buildRenderModel, the only place that sees the whole list.
   */
  supersededByUserMessage?: boolean
  /**
   * While the question waits on a live request, draw one marker line instead
   * of the card: the phone answers it from the approval bar, and two live
   * copies of the card would each hold half an answer.
   */
  markerWhenPending?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// The input is whatever the model emitted, and the transcript keeps it even when the
// server rejected the call as invalid — so a card is rebuilt from it on every replay
// (issue #1400: an option description that came back as an object threw React #31 and
// took the whole app down, again on every launch). Only string fields are trusted,
// because a non-string child throws while rendering; anything else is left out rather
// than shown. That cleanup is display-only: the answer still travels with the
// original input (see handleSubmit).

function toOption(value: unknown): QuestionOption | null {
  if (!isRecord(value) || typeof value.label !== 'string') return null
  return typeof value.description === 'string'
    ? { label: value.label, description: value.description }
    : { label: value.label }
}

function toQuestion(value: unknown): Question | null {
  if (!isRecord(value) || typeof value.question !== 'string') return null
  return {
    question: value.question,
    header: typeof value.header === 'string' ? value.header : undefined,
    options: Array.isArray(value.options)
      ? value.options.flatMap((option) => toOption(option) ?? [])
      : undefined,
    multiSelect: value.multiSelect === true,
  }
}

/**
 * Parse the AskUserQuestion input which may come in different shapes.
 */
function parseInput(input: unknown): Question[] {
  if (!isRecord(input)) return []

  // Shape 1: { questions: [...] }
  if (Array.isArray(input.questions)) {
    return input.questions.flatMap((question) => toQuestion(question) ?? [])
  }

  // Shape 2: { question: "...", options: [...] }
  const single = toQuestion(input)
  return single ? [single] : []
}

type QuestionSelections = Record<number, string[]>
type QuestionFreeTexts = Record<number, string>

type CardDraft = AskUserQuestionDraft & {
  images?: QuestionImages
  questions?: string
  requestId?: string
  requestInstanceId?: string
}

export function AskUserQuestion(props: Props) {
  const t = useTranslation()
  const active = useTabStore(state => state.activeTabId)
  const target = props.sessionId ?? active
  const tab = useTabStore(state => state.tabs.find(item => item.sessionId === target))
  const member = tab?.type === 'team-member' ? tab : undefined
  const lead = member?.teamLeadSessionId
  const owner = member ? lead : target
  const entry = useTeamPlanStore(state => lead ? state.bySession[lead] : undefined)
  const permissions = useChatStore(state => owner ? state.sessions[owner]?.pendingPermissions : undefined)
  const latest = useChatStore(state => owner ? state.sessions[owner]?.pendingPermission : null)
  const requests = useMemo(() => listPendingPermissions({
    pendingPermissions: permissions, pendingPermission: latest ?? null,
  }), [permissions, latest])
  const pending = useTeamStore(state => {
    if (props.result != null) return null
    const matchesRequest = (request: PendingPermission) =>
      (!props.requestId || request.requestId === props.requestId) &&
      (!props.requestInstanceId || request.requestInstanceId === props.requestInstanceId)
    if (member) {
      const request = memberQuestionForTab(state, member, props.toolUseId, requests, entry)
      return request && matchesRequest(request) ? request : null
    }
    const matches = requests.filter(request => request.toolName === 'AskUserQuestion' &&
      (request.toolUseId ?? request.requestId) === props.toolUseId &&
      matchesRequest(request) &&
      (!props.agentId || request.agentId === props.agentId))
    return matches.length === 1 ? matches[0]! : null
  })
  const offer = useChatStore(state => owner && pending ? getRuntimeApproval(state.sessions[owner], pending.requestId) : undefined)
  const choices = pending && permissionChoices(pending, offer)
  const runtimeForm = choices?.runtime || pending?.requestId.startsWith('runtime:')
    ? isRecord(pending?.input) && pending.input.questionImages === true ? 'images' : 'text'
    : undefined
  const runtimeKey = runtimeForm && choices?.question ? JSON.stringify([offer?.runId, offer?.seq, runtimeForm]) : undefined
  // Older agent and runtime frames can lack an instance id. They still own
  // their drafts separately from the local question awaiting its request.
  const scoped = pending && (member || pending.requestInstanceId || pending.agentId || runtimeKey || pending.sourceConflict)
    ? pending : undefined
  // A transcript may omit the wire ids. Keep the same card through resolution
  // so its receipt survives, but never reuse that binding on a different tab.
  const scope = JSON.stringify([target, owner, props.toolUseId, props.requestId, props.agentId])
  const [lastRequest, setLastRequest] = useState<{
    scope: string
    requestId: string
    requestInstanceId?: string
    runtimeKey?: string
  }>()
  const previous = lastRequest?.scope === scope ? lastRequest : undefined
  if (scoped &&
    (previous?.requestId !== scoped.requestId || previous.requestInstanceId !== scoped.requestInstanceId ||
      previous.runtimeKey !== runtimeKey)) {
    setLastRequest({ scope, requestId: scoped.requestId, requestInstanceId: scoped.requestInstanceId, runtimeKey })
  }
  const bound = pending ? scoped : previous
  const boundRuntime = pending ? runtimeKey : previous?.runtimeKey
  const requestId = props.requestId ?? bound?.requestId
  const requestInstanceId = props.requestInstanceId ?? bound?.requestInstanceId
  const input = pending && requestId ? pending.input : props.input
  const shape = JSON.stringify(parseInput(input))
  const draftKey = requestId || requestInstanceId
    ? JSON.stringify([props.toolUseId, requestId, requestInstanceId, shape, ...(boundRuntime ? [boundRuntime] : [])])
    : props.toolUseId
  // A paste can start before the first SDK request. Keep its reader mounted
  // for that one transition while persisting under the exact instance key.
  const cardId = JSON.stringify([target, owner, props.toolUseId, shape, props.agentId])
  const unbound = !pending && !member && !props.agentId && !requestId && !requestInstanceId && props.result == null
  const [editor, setEditor] = useState({ cardId, draftKey, unbound, revision: 0 })
  if (editor.cardId !== cardId || editor.draftKey !== draftKey || editor.unbound !== unbound) {
    const adopt = editor.unbound && pending?.requestInstanceId && !member && !pending.agentId &&
      !pending.submitting && !pending.sourceConflict && !runtimeForm && choices?.question &&
      target && !useChatStore.getState().askUserQuestionDrafts[target]?.[draftKey]
    const reset = editor.cardId !== cardId || (editor.draftKey !== draftKey && !adopt)
    setEditor({ cardId, draftKey, unbound, revision: reset ? editor.revision + 1 : editor.revision })
  }
  // A previous editor may already be unmounted (virtualized or in a closed
  // sheet). Release its text and attachments when the owner replaces it.
  useEffect(() => {
    if (!target || !owner || !pending || (!pending.requestInstanceId && !runtimeKey)) return
    const store = useChatStore.getState()
    if (getPendingPermission(store.sessions[owner], pending.requestId) !== pending) return
    if (runtimeKey && getRuntimeApproval(store.sessions[owner], pending.requestId) !== offer) return
    const drafts: Record<string, CardDraft> = store.askUserQuestionDrafts[target] ?? {}
    for (const [key, draft] of Object.entries(drafts)) {
      if (draft.requestId !== pending.requestId || key === draftKey) continue
      if (runtimeKey || (draft.requestInstanceId && draft.requestInstanceId !== pending.requestInstanceId)) {
        store.clearAskUserQuestionDraft(target, key)
      }
    }
  }, [owner, target, pending, runtimeKey, offer, draftKey])
  const current = useCallback(() => {
    if (!owner || !pending || pending.submitting) return false
    const session = useChatStore.getState().sessions[owner]
    if (getPendingPermission(session, pending.requestId) !== pending) return false
    if (!permissionChoices(pending, getRuntimeApproval(session, pending.requestId)).question) return false
    if (!member) return true
    const selected = useTabStore.getState().tabs.find(item => item.sessionId === target)
    return selected?.teamLeadSessionId === owner && memberQuestionForTab(useTeamStore.getState(), selected,
      props.toolUseId, listPendingPermissions(session), useTeamPlanStore.getState().bySession[owner]) === pending
  }, [member, owner, pending, props.toolUseId, target])
  const actor = pending ? permissionSource(pending) : props.requestId ? permissionSource({
    requestId: props.requestId, displayName: props.displayName, agentId: props.agentId,
  }) : undefined
  // A transcript marker must not write a second draft or send activity
  // when the actual editor lives in the approval sheet.
  if (pending && (props.markerWhenPending || !choices?.question)) {
    return <PendingDecisionMarker title={[actor, t('mobile.approval.questionTitle')].filter(Boolean).join(' · ')} />
  }
  return <QuestionCard
    key={editor.revision}
    {...props} requestId={requestId} requestInstanceId={requestInstanceId}
    input={input} draftKey={draftKey} shape={shape} pendingRequest={pending} runtimeForm={runtimeForm}
    memberLeadSessionId={lead} current={current} actor={actor} canExpire={!member && !requestId && !requestInstanceId}
  />
}

function QuestionCard({
  sessionId,
  requestId,
  requestInstanceId,
  toolUseId,
  input,
  draftKey,
  shape,
  pendingRequest,
  runtimeForm,
  memberLeadSessionId,
  current,
  actor,
  canExpire,
  result,
  supersededByUserMessage,
}: Props & {
  draftKey: string
  shape: string
  pendingRequest: PendingPermission | null
  runtimeForm?: 'images' | 'text'
  memberLeadSessionId?: string
  current: () => boolean
  actor?: string
  canExpire: boolean
}) {
  const respondToPermission = useChatStore((s) => s.respondToPermission)
  const activeTabId = useTabStore((s) => s.activeTabId)
  const targetSessionId = sessionId ?? activeTabId
  const requestSessionId = memberLeadSessionId ?? targetSessionId
  // The card is rendered from the transcript, but answering it needs the live
  // permission request. Both facts below come from the session, never from the
  // transcript, and they are what tells a live question from an expired one.
  const sessionChatState = useChatStore((s) =>
    targetSessionId ? s.sessions[targetSessionId]?.chatState : undefined)
  const canSendAsMessage = useChatStore((s) => Boolean(targetSessionId && requestSessionId &&
    approvalConnectionReady(s.sessions[targetSessionId]) && approvalConnectionReady(s.sessions[requestSessionId])))
  const t = useTranslation()
  const questions = useMemo(() => parseInput(input), [input])
  const inputObject = (input && typeof input === 'object') ? input as Record<string, unknown> : {}
  // Read once instead of subscribing: this card writes the draft on every
  // change, and a subscription would feed its own writes back as re-renders.
  const drafts = targetSessionId ? useChatStore.getState().askUserQuestionDrafts[targetSessionId] : undefined
  // Only the first matching local request can claim a pre-prompt draft.
  // A different question consumes that opportunity even if a later one repeats it.
  const early: CardDraft | undefined = pendingRequest && !pendingRequest.agentId && !memberLeadSessionId
    ? drafts?.[toolUseId]
    : undefined
  const storedDraft: CardDraft | undefined = drafts?.[draftKey] ?? (
    !runtimeForm && !pendingRequest?.submitting && !pendingRequest?.sourceConflict && early?.questions === shape ? early : undefined
  )
  const [activeTab, setActiveTab] = useState(storedDraft?.activeTab ?? 0)
  const [selections, setSelections] = useState<QuestionSelections>(storedDraft?.selections ?? {})
  const [freeTexts, setFreeTexts] = useState<QuestionFreeTexts>(storedDraft?.freeTexts ?? {})
  const [images, setImages] = useState<QuestionImages>(storedDraft?.images ?? {})
  const [reading, setReading] = useState(0)
  const [hasSubmitted, setHasSubmitted] = useState(storedDraft?.pendingAction === 'answer')
  const [hasRequestedChat, setHasRequestedChat] = useState(storedDraft?.handedOff === true || storedDraft?.pendingAction === 'handoff')
  const card = useRef<HTMLDivElement>(null)
  const focusAfterStep = useRef<'field' | 'option' | null>(null)
  const lifetime = connectionSignal()
  const rows = useMemo(() => buildQuestionAnswers(questions, selections, freeTexts, images), [questions, selections, freeTexts, images])
  const attachments = rows.flatMap(row => row.attachments)
  const upload = attachments.length ? { attachments } : {}
  const imageLabel = t('question.imageAttached')
  const safeActiveTab = Math.min(activeTab, questions.length - 1)
  useLayoutEffect(() => {
    composingRef.current = false
    if (!focusAfterStep.current) return
    const target = focusAfterStep.current === 'field' ? null : card.current?.querySelector<HTMLButtonElement>('button[aria-pressed]')
    const next = target ?? card.current?.querySelector('textarea')
    next?.focus()
    focusAfterStep.current = null
  }, [safeActiveTab])
  // The question had no live request left, so the answers went out as a message.
  const [hasSentAsMessage, setHasSentAsMessage] = useState(storedDraft?.sentAsMessage === true)
  const composingRef = useRef(false)
  const activitySentForRequest = useRef<string | null>(null)

  useEffect(() => {
    if (pendingRequest && !pendingRequest.submitting) {
      setHasSubmitted(false)
      setHasRequestedChat(false)
    }
  }, [pendingRequest])

  const markUserActivity = useCallback(() => {
    if (!requestSessionId || !pendingRequest || pendingRequest.autoAnswerDeadline === null || !current() || hasSubmitted || hasSentAsMessage ||
      activitySentForRequest.current === pendingRequest.requestId) return
    if (useChatStore.getState().recordAskUserQuestionActivity(requestSessionId, pendingRequest.requestId)) {
      activitySentForRequest.current = pendingRequest.requestId
    }
  }, [current, hasSentAsMessage, hasSubmitted, pendingRequest, requestSessionId])

  // A choice can be made before the SDK permission request reaches the UI.
  // Protect that draft as soon as the matching request arrives.
  useEffect(() => {
    if (reading > 0 || attachments.length || Object.values(selections).some(labels => labels.length > 0) ||
      Object.values(freeTexts).some(value => value.trim())) markUserActivity()
  }, [attachments.length, freeTexts, markUserActivity, reading, selections])

  const resultAnswers = useMemo(() => {
    if (!result || typeof result !== 'object') return {}
    const answers = (result as { answers?: unknown }).answers
    return answers && typeof answers === 'object'
      ? answers as Record<string, string>
      : {}
  }, [result])
  const resultText = typeof result === 'string' && result.trim().length > 0 ? result.trim() : ''
  const automaticallyAnswered = Boolean(result && typeof result === 'object' &&
    (result as { selectionSource?: unknown }).selectionSource === 'automatic')
  const hasStructuredAnswers = Object.keys(resultAnswers).length > 0
  const handedOff = hasRequestedChat || (isRecord(result) && result.handedOff === true)
  const hasTerminalResult = hasStructuredAnswers || resultText.length > 0 || (isRecord(result) && result.handedOff === true)
  const savedImages = isRecord(result) ? savedQuestionImages(result.attachments) : []
  const displayedImages = savedImages.length ? savedImages : rows.flatMap((_, index) => images[index] ?? [])
  const recordedNotes = isRecord(result) && isRecord(result.annotations) ? result.annotations : {}
  const answeredText = hasStructuredAnswers
    ? rows.map(({ question }) => {
      const annotation = recordedNotes[question]
      return displayAnswer(resultAnswers[question], isRecord(annotation) ? annotation.notes : undefined, imageLabel)
    }).filter(Boolean).join(', ')
    : resultText || rows.map(row => displayAnswer(row.answer, row.notes, imageLabel)).filter(Boolean).join('; ')

  // Hand the card's state to the store so it survives the unmounts that tab
  // switches and the virtualized window cause — the answers are the user's work.
  // Terminal states it can prove locally win over the ones the server records:
  // `sentAsMessage` and the handoff leave no trace on the server, and dropping
  // them would resurrect an answerable form that could deliver twice.
  useEffect(() => {
    if (!targetSessionId) return
    const store = useChatStore.getState()
    if (draftKey !== toolUseId && early) store.clearAskUserQuestionDraft(targetSessionId, toolUseId)
    const draft: CardDraft = { activeTab, selections, freeTexts, questions: shape, requestId, requestInstanceId }
    if (Object.keys(images).length) draft.images = images
    if (pendingRequest?.submitting && (hasSubmitted || hasRequestedChat)) {
      draft.pendingAction = hasRequestedChat ? 'handoff' : 'answer'
    }
    if (hasSentAsMessage) {
      store.setAskUserQuestionDraft(targetSessionId, draftKey, { ...draft, sentAsMessage: true })
      return
    }
    if (hasRequestedChat && !pendingRequest) {
      store.setAskUserQuestionDraft(targetSessionId, draftKey, { ...draft, handedOff: true })
      return
    }
    if ((hasSubmitted && !pendingRequest) || hasTerminalResult) {
      store.clearAskUserQuestionDraft(targetSessionId, draftKey)
      return
    }
    store.setAskUserQuestionDraft(targetSessionId, draftKey, draft)
  }, [
    activeTab,
    images,
    freeTexts,
    hasRequestedChat,
    hasSentAsMessage,
    hasSubmitted,
    hasTerminalResult,
    pendingRequest,
    selections,
    targetSessionId,
    requestId,
    requestInstanceId,
    draftKey,
    shape,
    toolUseId,
  ])

  // Every hook above this line runs unconditionally, and it has to stay that way.
  // `input` is not fixed for the lifetime of the instance: chatStore rebuilds tool_use
  // messages from the transcript under a stable id (`${messageId}-block-${index}`), so
  // the same mounted component can see its question count cross zero in either
  // direction. With the early return above the useMemo calls, that transition threw
  // "Rendered fewer/more hooks than expected" and took the whole message list down.
  if (questions.length === 0) return null
  const activeQuestion = questions[safeActiveTab]

  const submitting = pendingRequest?.submitting === true
  const supportsImages = runtimeForm !== 'text'
  const busy = submitting || reading > 0
  const submitted = hasTerminalResult || (!pendingRequest && (hasSubmitted || hasRequestedChat)) || hasSentAsMessage
  const terminalWithoutAnswers = submitted && !hasStructuredAnswers && resultText.length > 0

  // Mid-turn states. Here "no request yet" means "not yet", not "never": the card
  // renders as soon as the tool_use block is complete (`tool_use_complete` clears
  // isPending), while the can_use_tool request only lands afterwards. Judging that
  // window as expired would flash a bogus notice on every live question.
  const sessionBusy =
    sessionChatState === 'thinking' ||
    sessionChatState === 'streaming' ||
    sessionChatState === 'tool_executing' ||
    sessionChatState === 'compacting' ||
    sessionChatState === 'permission_pending'
  /**
   * The question outlived its live permission request: whoever was waiting for it
   * is gone (renderer was away, CLI reclaimed, turn interrupted) or the user has
   * already replied in the composer. `respondToPermission` has nothing left to
   * answer, so the card must say so instead of pretending to be a live prompt.
   *
   * `!pendingRequest` comes first and is absolute: while a request exists the
   * answer MUST travel as a permission response — routing it to a message would
   * drop the real prompt and can cancel the turn waiting on it.
   */
  const expired = !submitted && !pendingRequest && canExpire && canSendAsMessage &&
    (supersededByUserMessage === true || !sessionBusy)

  const describeAnswers = () => rows.map(row => row.description).join('\n')
  const sendAsMessage = (content: string, displayContent: string) => {
    if (!targetSessionId || lifetime.aborted) return false
    const store = useChatStore.getState()
    const session = store.sessions[targetSessionId]
    const owner = store.sessions[requestSessionId ?? targetSessionId]
    if (!session || !approvalConnectionReady(session) || !approvalConnectionReady(owner) ||
      listPendingPermissions(owner).some(item => item.toolUseId === toolUseId)) return false
    if (!checkUserMessageBudget(userMessageFrame(content, upload.attachments))) return false
    if (session.chatState !== 'idle') {
      store.queueUserMessage(targetSessionId, { content, displayContent, ...upload })
    } else {
      return store.sendMessage(targetSessionId, content, upload.attachments, { displayContent }) !== false
    }
    return true
  }

  function step(index: number, field = false) {
    focusAfterStep.current = field ? 'field' : 'option'
    setActiveTab(index)
  }

  const handleSelect = (qIndex: number, label: string) => {
    if (submitted || submitting) return
    markUserActivity()
    // Computed from the render snapshot rather than inside the updater: React
    // may run a state updater twice, and advancing the tab is a side effect.
    // Clicking an already-selected option deselects it — that is not a step
    // forward. Multi-select keeps the user on the question until they say so.
    const shouldAdvance =
      questions[qIndex]?.multiSelect !== true &&
      !(selections[qIndex]?.includes(label) ?? false) &&
      !freeTexts[qIndex]?.trim() && !images[qIndex]?.length &&
      qIndex === safeActiveTab &&
      qIndex < questions.length - 1
    setSelections((prev) => {
      const question = questions[qIndex]
      const selected = prev[qIndex] ?? []
      if (question?.multiSelect) {
        const nextSelected = selected.includes(label)
          ? selected.filter((value) => value !== label)
          : [...selected, label]
        const next = { ...prev }
        if (nextSelected.length > 0) {
          next[qIndex] = nextSelected
        } else {
          delete next[qIndex]
        }
        return next
      }
      if (selected[0] === label) {
        const next = { ...prev }
        delete next[qIndex]
        return next
      }
      return { ...prev, [qIndex]: [label] }
    })
    if (shouldAdvance) step(qIndex + 1)
  }

  const handleFreeTextChange = (qIndex: number, value: string) => {
    if (submitted || submitting) return
    markUserActivity()
    setFreeTexts((prev) => {
      const next = { ...prev }
      if (value) {
        next[qIndex] = value
      } else {
        delete next[qIndex]
      }
      return next
    })
  }

  const allAnswered = rows.every(row => !!row.answer)
  const activeAnswered = !!rows[safeActiveTab]?.answer
  if (!activeQuestion) return null

  // The sheet can switch to the next member in the same render as a send.
  // Save the action before unmount, so the transcript can show its receipt.
  const rememberSubmission = (action: 'answer' | 'handoff') => {
    if (targetSessionId) {
      const draft: CardDraft = { activeTab, selections, freeTexts, images, pendingAction: action, requestId, requestInstanceId }
      useChatStore.getState().setAskUserQuestionDraft(targetSessionId, draftKey, draft)
    }
    setHasRequestedChat(action === 'handoff')
    setHasSubmitted(action === 'answer')
  }

  const handleSubmit = () => {
    if (submitted || busy || !allAnswered || lifetime.aborted) return
    if (expired) {
      if (sendAsMessage(ASK_USER_QUESTION_EXPIRED_ANSWER_PREFIX + '\n\n' + describeAnswers(), answeredText)) {
        setHasSentAsMessage(true)
      }
      return
    }
    if (!requestSessionId || !pendingRequest || !current()) return
    const answers = Object.fromEntries(rows.map(({ question, answer }) => [question, answer]))
    const annotations = Object.fromEntries(rows.filter(row => row.notes).map(({ question, notes }) => [question, { notes }]))
    const updatedInput = { ...inputObject, answers } as Record<string, unknown>
    if (runtimeForm && attachments.length) {
      if (!supportsImages || !checkUserMessageBudget(userMessageFrame(JSON.stringify(answers), attachments))) return
      updatedInput.questionImageIndices = rows.flatMap((row, index) => row.attachments.map(() => index))
    }
    delete updatedInput.annotations
    if (Object.keys(annotations).length) updatedInput.annotations = annotations
    if (isRecord(inputObject.metadata)) {
      updatedInput.metadata = Object.fromEntries(Object.entries(inputObject.metadata).filter(([key]) => key !== 'autoAnswered'))
    }
    if (!respondToPermission(requestSessionId, pendingRequest.requestId, true, { updatedInput, ...upload })) return
    rememberSubmission('answer')
  }

  /**
   * Hands the questions back to the model as a conversation instead of an
   * answer — the user doesn't think any option fits and wants to talk first.
   *
   * Travels as a denial because that's the only channel that carries free text
   * back to the model, but the server rewrites it (buildDenyMessage) into
   * "ask them what they'd like to clarify" rather than the usual "STOP and
   * wait". Deliberately not gated on `allAnswered`: not recognising your own
   * question in any of the options is exactly when nothing is filled in.
   *
   * With no request left to deny (see `expired`), the same wording is sent as
   * an ordinary message instead — the model still gets asked to follow up.
   */
  const handleChatAboutThis = () => {
    if (submitted || busy || lifetime.aborted) return
    const text = describeAnswers()
    if (expired) {
      if (sendAsMessage(ASK_USER_QUESTION_CLARIFY_WITH_QUESTIONS_PREFIX + text, text)) setHasRequestedChat(true)
      return
    }
    if (!requestSessionId || !pendingRequest || !current()) return
    if (runtimeForm) {
      if (respondToPermission(requestSessionId, pendingRequest.requestId, false)) rememberSubmission('handoff')
      return
    }
    if (!respondToPermission(requestSessionId, pendingRequest.requestId, false, { denyMessage: text, ...upload })) return
    rememberSubmission('handoff')
  }

  const mac = /Mac|iPhone|iPad/.test(navigator.platform)
  const touch = isTouchH5Document()
  const shortcut = mac ? '⌘' : 'Ctrl+'
  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    if (submitted || submitting || event.repeat || event.defaultPrevented || event.shiftKey || event.altKey ||
      composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      handleSubmit()
      return
    }
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    const forward = event.key === 'ArrowRight'
    if (forward ? !activeAnswered || safeActiveTab === rows.length - 1 : !safeActiveTab) return
    const field = event.target instanceof HTMLTextAreaElement ? event.target : null
    if (field) {
      const { selectionStart: start, selectionEnd: end, value } = field
      if (start !== end) return
      const adjacent = forward ? value[end] : value[start - 1]
      if (adjacent && adjacent !== '\n') return
    }
    event.preventDefault()
    event.stopPropagation()
    step(safeActiveTab + (forward ? 1 : -1), !!field)
  }

  const statusBadgeKey = automaticallyAnswered
    ? 'question.autoAnswered'
    : hasSentAsMessage || expired
      ? 'question.expiredBadge'
      : handedOff
        ? 'question.chatBadge'
        : terminalWithoutAnswers ? 'question.completed' : 'question.answered'

  return (
    <div ref={card} onKeyDown={handleKey} className={`overflow-hidden rounded-[var(--radius-lg)] border bg-[var(--color-surface-container-lowest)] ${
      submitted ? 'border-[var(--color-border)]' : 'border-[var(--color-outline)]'
    }`}>
      <div className={`flex min-h-[42px] items-center gap-2 px-3.5 py-1 ${submitted ? '' : 'border-b border-[var(--color-border)]'}`}>
        <MessageCircleQuestion aria-hidden="true" size={15} strokeWidth={1.75} className="shrink-0 text-[var(--color-text-tertiary)]" />
        <span className="min-w-0 break-words text-[13px] font-semibold text-[var(--color-text-primary)]">
          {t('question.needsInput')}
          {actor && <span className="break-words font-normal"> · {actor}</span>}
        </span>
        {(submitted || expired) && (
          // handing the question back is not an answer — saying "answered"
          // there misreports what the user did; and an expired question was
          // never answered at all, whatever happened to the answers
          <Badge className="shrink-0">{t(statusBadgeKey)}</Badge>
        )}
        {!submitted && questions.length > 1 && (
          <span className="ml-auto shrink-0 font-mono text-xs tabular-nums text-[var(--color-text-tertiary)]">
            <span className="font-medium text-[var(--color-text-primary)]">{safeActiveTab + 1}</span> / {questions.length}
          </span>
        )}
      </div>

      {/* Question tabs (only when there are several questions) */}
      {!submitted && questions.length > 1 && (
        <div className="flex gap-0.5 overflow-x-auto px-2.5 pt-2">
          {questions.map((q, i) => {
            const isActive = safeActiveTab === i
            const isAnswered = !!rows[i]?.answer
            const tabLabel = q.header || `Q${i + 1}`
            return (
              <button
                key={i}
                type="button"
                onClick={() => setActiveTab(i)}
                aria-current={isActive || undefined}
                className={`flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[var(--radius-sm)] px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] ${
                  isActive
                    ? 'bg-[var(--color-surface-container)] font-medium text-[var(--color-text-primary)]'
                    : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)]'
                }`}
              >
                {isAnswered && (
                  <CircleCheck aria-hidden="true" size={12} strokeWidth={2} className="text-[var(--color-success)]" />
                )}
                {tabLabel}
              </button>
            )
          })}
        </div>
      )}

      {/* Active question content */}
      {!submitted && (
        <div className="px-2.5 pt-3">
          {/* Nothing is waiting on this question any more. The form below stays
              usable on purpose — the answers are still worth sending — but which
              channel they take changes, and that has to be visible. */}
          {expired && (
            <div
              role="status"
              aria-live="polite"
              className="mx-1 mb-3 flex items-start gap-2 rounded-[var(--radius-md)] bg-[var(--color-surface-container)] px-3 py-2 text-xs text-[var(--color-text-secondary)]"
            >
              <Info aria-hidden="true" size={14} strokeWidth={1.75} className="mt-px shrink-0 text-[var(--color-text-tertiary)]" />
              <span>{t('question.expiredNotice')}</span>
            </div>
          )}
          <p className="mb-2 px-1 text-sm font-medium text-[var(--color-text-primary)]">
            {activeQuestion.question}
          </p>

          {/* Option cards: hairline at rest, a 1.5px terracotta edge on the
              faint brand wash when picked. */}
          {activeQuestion.options && activeQuestion.options.length > 0 && (
            <div className="grid gap-1.5">
              {activeQuestion.options.map((opt, optIndex) => {
                const isSelected = selections[safeActiveTab]?.includes(opt.label) ?? false
                const isMultiSelect = activeQuestion.multiSelect === true
                return (
                  <button
                    key={optIndex}
                    type="button"
                    onClick={() => handleSelect(safeActiveTab, opt.label)}
                    disabled={submitting}
                    aria-pressed={isSelected}
                    className={`flex w-full cursor-pointer items-start gap-2.5 rounded-[var(--radius-md)] px-3 py-2.5 text-left transition-[background-color,box-shadow] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] ${
                      isSelected
                        ? 'bg-[var(--color-brand-soft)] shadow-[inset_0_0_0_1.5px_var(--color-brand)]'
                        : 'shadow-[inset_0_0_0_1px_var(--color-border)] hover:shadow-[inset_0_0_0_1px_var(--color-outline)]'
                    }`}
                  >
                    {/* Selection indicator: a ring that fills in for single
                        choice, a checkbox for multi-select. */}
                    <span
                      aria-hidden="true"
                      className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center transition-[background-color,box-shadow] ${
                        isMultiSelect ? 'rounded-[var(--radius-xs)]' : 'rounded-full'
                      } ${
                        isSelected
                          ? isMultiSelect
                            ? 'bg-[var(--color-brand)] text-[var(--color-on-primary)]'
                            : 'shadow-[inset_0_0_0_5px_var(--color-brand)]'
                          : 'shadow-[inset_0_0_0_1.5px_var(--color-border-strong)]'
                      }`}
                    >
                      {isSelected && isMultiSelect ? <Check size={12} strokeWidth={2.5} /> : null}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[13px] font-medium text-[var(--color-text-primary)]">
                        {opt.label}
                      </span>
                      {opt.description && (
                        <span className="mt-0.5 block text-xs text-[var(--color-text-tertiary)]">
                          {opt.description}
                        </span>
                      )}
                    </span>
                  </button>
                )
              })}
            </div>
          )}

          {!supportsImages && <p role="status" className="mt-2 text-xs text-[var(--color-text-secondary)]">
            {t('chat.antigravity.questionImagesUnavailable')}
          </p>}
          <QuestionAnswerInput
            contextKey={JSON.stringify([targetSessionId, draftKey, safeActiveTab, pendingRequest?.requestId, activeQuestion])}
            active={activeTabId === targetSessionId && (!!pendingRequest || expired)}
            text={freeTexts[safeActiveTab] ?? ''}
            selected={!!selections[safeActiveTab]?.length}
            images={images[safeActiveTab] ?? []}
            composing={composingRef}
            disabled={submitting}
            allowImages={supportsImages && (!memberLeadSessionId || !expired)}
            inlineImages={!!runtimeForm}
            onChange={value => handleFreeTextChange(safeActiveTab, value)}
            onActivity={markUserActivity}
            onSubmit={handleSubmit}
            onReading={change => setReading(count => count + change)}
            onAppend={items => {
              if (lifetime.aborted) return
              markUserActivity()
              setImages(current => ({ ...current, [safeActiveTab]: [...(current[safeActiveTab] ?? []), ...items] }))
            }}
            onRemove={id => setImages(current => {
              const next = { ...current }
              const rest = next[safeActiveTab]?.filter(item => item.id !== id) ?? []
              if (rest.length) next[safeActiveTab] = rest
              else delete next[safeActiveTab]
              return next
            })}
          />
        </div>
      )}

      {/* Submitted answer display — the chat handoff wins over any terminal
          result, whose text is the deny payload and not worth showing. */}
      {submitted && (
        <div className="border-t border-[var(--color-border)] px-3.5 py-2.5">
          <p className="mb-1 truncate text-xs text-[var(--color-text-tertiary)]">{activeQuestion.question}</p>
          {hasSentAsMessage ? (
            <div className="flex items-center gap-2 text-[13px] text-[var(--color-text-secondary)]">
              <Send aria-hidden="true" size={14} strokeWidth={1.75} className="shrink-0 text-[var(--color-text-tertiary)]" />
              <span>
                {t('question.sentAsMessagePrefix')}<strong className="font-medium text-[var(--color-text-primary)]">{answeredText}</strong>
              </span>
            </div>
          ) : handedOff ? (
            <div className="flex items-center gap-2 text-[13px] text-[var(--color-text-secondary)]">
              <MessagesSquare aria-hidden="true" size={14} strokeWidth={1.75} className="shrink-0 text-[var(--color-text-tertiary)]" />
              <span>{t('question.chatRequested')}</span>
              {hasRequestedChat && !hasTerminalResult && answeredText && <span>{answeredText}</span>}
            </div>
          ) : (
            <div className="flex items-center gap-2 text-[13px] text-[var(--color-text-secondary)]">
              <CircleCheck aria-hidden="true" size={14} strokeWidth={1.75} className="shrink-0 text-[var(--color-success)]" />
              <span>
                {t(terminalWithoutAnswers ? 'question.resultPrefix' : 'question.answeredPrefix')}<strong className="font-medium text-[var(--color-text-primary)]">{answeredText}</strong>
              </span>
            </div>
          )}
          {displayedImages.length > 0 && <AttachmentGallery attachments={displayedImages} />}
        </div>
      )}

      {!submitted && pendingRequest?.approvalError && (
        <p role="alert" className="px-3.5 pt-2 text-sm text-[var(--color-error)]">{t(pendingRequest.approvalError)}</p>
      )}
      {/* Action bar. Wraps rather than overflows: the buttons plus a translated
          label (kr/jp run long) can outgrow a narrow side-by-side pane. Next is
          pushed to the end of the row and wraps alone onto a second line when
          it runs out of room. */}
      {!submitted && (
        <div className="flex flex-wrap items-center gap-2 px-3.5 pb-3.5 pt-3">
          <Button
            variant="primary"
            size="base"
            // `expired` is the one state where a button may work without a live
            // request: it sends the answers as a message instead of answering.
            disabled={busy || !allAnswered || (!expired && !pendingRequest) || (!supportsImages && attachments.length > 0)}
            onClick={handleSubmit}
          >
            {t(expired ? 'question.sendAsMessage' : 'question.submit')}
            {!touch && <kbd aria-hidden="true" className="ml-1 text-xs opacity-80">{shortcut}Enter</kbd>}
          </Button>
          <Button
            variant="ghost"
            size="base"
            disabled={busy || (!expired && !pendingRequest)}
            onClick={handleChatAboutThis}
            title={t(runtimeForm ? 'common.cancel' : 'question.chatAboutThisHint')}
            icon={<MessagesSquare aria-hidden="true" size={14} strokeWidth={1.75} />}
          >
            {t(runtimeForm ? 'common.cancel' : 'question.chatAboutThis')}
          </Button>
          {/* Only on multi-question input, and never on the last one. Pushed to
              the end of the row so it stays out of the way of Submit, which is
              the action that actually ends the exchange. */}
          {questions.length > 1 && safeActiveTab < questions.length - 1 && (
            <Button
              variant="secondary"
              size="base"
              className="ml-auto"
              disabled={!activeAnswered}
              onClick={() => step(safeActiveTab + 1)}
              icon={touch ? <ArrowRight aria-hidden="true" size={14} strokeWidth={1.75} /> : undefined}
              iconPosition="end"
            >
              {t('question.next')}
              {!touch && <kbd aria-hidden="true" className="ml-1 text-xs">{shortcut}→</kbd>}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
