import { matchPromptCommand } from '../../../../src/shared/promptCommand'
import { mergeComposerReferences, type ComposerReference } from '../../core/composerReferences'
import type { ComposerAttachment, ComposerCommand } from '../../core/chatComposer'
import type { ApiClient } from '../../core/client'
import type { PairedInputSource } from '../../core/sessionTransport'
import type { ClientMessage } from '../../core/types'
import type { NativeTask } from '../../state/nativeTaskDrafts'
import type { Drafts } from '../../state/storage'

/**
 * 运行中追加的消息。手机端的传输层不在一轮进行中发送 user_message，
 * 所以和桌面端的默认行为一样先在手机上排队，等这一轮结束再发。
 */
export type QueuedMessage = {
  id: string
  target?: string
  pairedProvider?: PairedInputSource
  /** Local ownership only. A later edit of the same session cannot inherit this receipt. */
  firstDraft?: NativeTask
  /** 删除或回退前的输入只能在原连接上手动处理。 */
  pausedFor?: ApiClient
  commandTarget?: ComposerCommand['commandTarget']
  text: string
  attachments: ComposerAttachment[]
  team: boolean
  references?: ComposerReference[]
  message: ClientMessage
}

export type QueueGate = {
  ready: boolean
  turnActive: boolean
  waitingForDecision: boolean
  pendingUser: boolean
  configPending: boolean
  workspaceMissing: boolean
  /** 上一轮以错误结束：排队的追加多半依赖它，先停下让用户决定。 */
  lastTurnFailed: boolean
  /** 上一条消息没确认送达：不能在它前面或后面悄悄接着发。 */
  deliveryUncertain: boolean
}

const settled = (gate: QueueGate) =>
  gate.ready &&
  !gate.turnActive &&
  !gate.waitingForDecision &&
  !gate.pendingUser &&
  !gate.configPending &&
  !gate.workspaceMissing

/** 只有这一轮顺利结束、没有待处理的决定和未确认的发送时才自动发出。 */
export function canFlushQueue(gate: QueueGate, focused = true) {
  return focused && settled(gate) && !gate.lastTurnFailed && !gate.deliveryUncertain
}

/** 这一轮已经停下但不适合自动续发时，给排队区一句原因；能手动发送时才返回。 */
export function queuePauseReason(gate: QueueGate) {
  if (!settled(gate)) return ''
  if (gate.lastTurnFailed) return '上一轮出错了，排队的消息先不发'
  if (gate.deliveryUncertain) return '上一条没确认送达，排队的消息先不发'
  return ''
}

/** 停止任务或离开会话时，排队的文字退回输入框，绝不悄悄发出。 */
export function queueToDraft(draft: string, queued: Pick<QueuedMessage, 'text'>[]) {
  return [...queued.map((item) => item.text), draft]
    .map((text) => text.trim())
    .filter(Boolean)
    .join('\n\n')
}

export function queueAttachments(
  queued: Pick<QueuedMessage, 'attachments'>[],
  current: ComposerAttachment[]
) {
  return [...queued.flatMap((item) => item.attachments), ...current]
}

export type ComposerQueueState = ComposerCommand & {
  queue: QueuedMessage[]
  draft: string
  attachments: ComposerAttachment[]
  team: boolean
  references?: ComposerReference[]
}

/** 停止、撤回或失焦都使用同一条队列恢复路径。 */
export function withdrawQueuedComposer(
  key: string,
  current: ComposerQueueState,
  drafts: Pick<Drafts, 'set' | 'delete'>,
  ids?: string[]
): ComposerQueueState {
  // 自动收起时保留暂停项的边界，只有点选撤回才合入输入框。
  const taken = current.queue.filter((item) => ids ? ids.includes(item.id) : !item.pausedFor)
  // 合并草稿时，排队消息的选择不能替用户决定如何执行另一份内容。
  const single = taken.length === 1 && !current.draft.trim() && !current.attachments.length &&
    !current.references?.length && !current.team ? taken[0] : undefined
  const selectedCommand = single?.message.type === 'user_message'
    ? matchPromptCommand(single.text, single.message.selectedCommand) : undefined
  const next = taken.length ? {
    queue: current.queue.filter((item) => !taken.includes(item)),
    draft: queueToDraft(current.draft, taken),
    ...(selectedCommand && { selectedCommand, commandTarget: single?.commandTarget }),
    attachments: queueAttachments(taken, current.attachments),
    team: current.team || taken.some((item) => item.team),
    ...(current.references?.length || taken.some((item) => item.references?.length) ? { references: mergeComposerReferences(...taken.map((item) => item.references), current.references) } : {}),
  } : current
  saveComposerDraft(key, single?.firstDraft ? { ...next, firstDraft: single.firstDraft } : next, drafts)
  return next
}

export function saveComposerDraft(
  key: string,
  current: Parked & { draft: string },
  drafts: Pick<Drafts, 'set' | 'delete'>
) {
  if (current.draft) drafts.set(key, current.draft)
  else drafts.delete(key)
  parkComposer(key, current)
}

/** 首问创建期间，即使另一页添加材料后又撤销，纯文字稿也要有自己的快照。 */
export function saveNewTaskDraft(key: string, current: Parked & { draft: string }, drafts: Drafts) {
  saveComposerDraft(key, current, drafts)
  if (current.draft && !parked.has(key)) parked.set(key, { attachments: [], team: false })
  return parked.get(key)
}

/**
 * 离开页面时，材料、团队开关和本机新任务的项目名先存在内存里（文字进草稿），
 * 回来时还给输入框。和草稿一样只在这次打开 App 期间有效，不落盘。
 */
type Parked = ComposerCommand & {
  /** A pure-text first draft also needs a distinct slot from a same-text follow-up. */
  firstDraft?: NativeTask
  attachments: ComposerAttachment[]
  team: boolean
  references?: ComposerReference[]
  project?: string
  queue?: QueuedMessage[]
}
const parked = new Map<string, Parked>()
const lifetimes = new Map<string, AbortController>()

/** Route cleanup may run after successful device removal. Old pages must not recreate drafts. */
export function composerLifetime(hostId: string) {
  const owner = lifetimes.get(hostId) ?? new AbortController()
  lifetimes.set(hostId, owner)
  return owner.signal
}

export function parkComposer(key: string, value: Parked) {
  const queue = value.queue?.filter(item => item.pausedFor)
  if (!value.firstDraft?.draft && !value.attachments.length && !value.team && !value.references?.length &&
      !value.project && !value.selectedCommand && !queue?.length) {
    parked.delete(key)
    return
  }
  parked.set(key, {
    ...(value.firstDraft && { firstDraft: value.firstDraft }),
    attachments: [...value.attachments],
    team: value.team,
    ...(value.selectedCommand && { selectedCommand: { ...value.selectedCommand }, commandTarget: value.commandTarget }),
    ...(value.references?.length ? { references: [...value.references] } : {}),
    ...(queue?.length ? { queue } : {}),
    ...(value.project ? { project: value.project } : {}),
  })
}

/** 只读不取走：React 开发模式可能把初始化函数调用两次。 */
export function parkedComposer(key: string): Parked | undefined {
  return parked.get(key)
}

export function clearParkedComposer(key: string) {
  parked.delete(key)
}

export function clearHostComposers(hostId: string) {
  lifetimes.get(hostId)?.abort()
  lifetimes.delete(hostId)
  for (const key of parked.keys()) if (key.startsWith(hostId + ':')) parked.delete(key)
}
