import { t } from '../i18n'
import { useUIStore } from '../stores/uiStore'
import type { AttachmentRef, ClientMessage } from '../types/chat'
import { isPublicAccessRuntime } from './publicAccessRuntime'
import { getPhoneWorkspace } from './phoneWorkspace'
import { parseExpertiseSelection } from '../../../src/shared/expertise'
import { matchPromptCommand } from '../../../src/shared/promptCommand'
import { PHONE_MESSAGE_LIMIT_BYTES } from '../../../src/shared/phoneWorkspace'

type UserFrame = Extract<ClientMessage, { type: 'user_message' }>

export function userMessageFrame(
  content: string,
  attachments?: AttachmentRef[],
  sessionReferences?: UserFrame['sessionReferences'],
  ultracode?: boolean,
  selection?: UserFrame['expertise'],
  command?: UserFrame['selectedCommand'],
): UserFrame {
  const expertise = parseExpertiseSelection(selection)
  const selectedCommand = matchPromptCommand(content, command)
  return {
    type: 'user_message', content, attachments,
    ...(ultracode ? { ultracode: true } : {}),
    ...(sessionReferences?.length ? { sessionReferences } : {}),
    ...(expertise?.ids.length ? { expertise } : {}),
    ...(selectedCommand && { selectedCommand }),
  }
}

// Count the actual UTF-8 frame, including JSON escapes, references and base64.
export function checkUserMessageBudget(frame: UserFrame, maxMiB = 16): boolean {
  const phone = getPhoneWorkspace()
  const bytes = phone
    ? PHONE_MESSAGE_LIMIT_BYTES[phone.remote ? 'remote' : 'lan']
    : (isPublicAccessRuntime() ? 1 : maxMiB) * 1024 * 1024
  const limit = bytes / (1024 * 1024)
  // The phone checks the complete sequenced message and rejects the limit itself.
  const budget = phone ? bytes - 1 : bytes
  const payload = phone ? { cseq: Number.MAX_SAFE_INTEGER, ...frame } : frame
  if (frame.content.length <= budget && new TextEncoder().encode(JSON.stringify(payload)).byteLength <= budget) return true
  useUIStore.getState().addToast({ type: 'error', message: t('chat.messageTooLarge', { limit }) })
  return false
}
