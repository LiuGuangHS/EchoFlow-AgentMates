import type { Message } from '../types/message.js'
import { getCompanion } from './companion.js'
import { getGlobalConfig } from '../utils/config.js'

// Simple companion observer: picks a reaction based on the last assistant message.
// This is a lightweight placeholder that generates fun reactions without an LLM call.

const DEBUGGING_QUIPS = [
  'Found it!',
  'Interesting...',
  'Have you tried rubber duck debugging?',
  'Stack trace time!',
  'I see what happened.',
]

const GENERAL_QUIPS = [
  'Looking good!',
  'Keep it up!',
  'Nice work!',
  'I believe in you!',
  'You got this!',
]

const CODE_QUIPS = [
  'Fancy!',
  'Clean code!',
  'Elegant solution!',
  'Ship it!',
]

function pickQuip(content: string): string | undefined {
  // Only react occasionally (1 in 5 turns)
  if (Math.random() > 0.2) return undefined

  const lower = content.toLowerCase()
  if (lower.includes('error') || lower.includes('bug') || lower.includes('fix') || lower.includes('debug')) {
    return DEBUGGING_QUIPS[Math.floor(Math.random() * DEBUGGING_QUIPS.length)]
  }
  if (lower.includes('function') || lower.includes('class') || lower.includes('const') || lower.includes('```')) {
    return CODE_QUIPS[Math.floor(Math.random() * CODE_QUIPS.length)]
  }
  return GENERAL_QUIPS[Math.floor(Math.random() * GENERAL_QUIPS.length)]
}

export async function fireCompanionObserver(
  messages: Message[],
  onReaction: (reaction: string) => void,
): Promise<void> {
  const companion = getCompanion()
  if (!companion || getGlobalConfig().companionMuted) return

  const { getLastAssistantMessage, getAssistantMessageText } = await import('../utils/messages.js')
  const lastAssistant = getLastAssistantMessage(messages)
  if (!lastAssistant) return
  const content = getAssistantMessageText(lastAssistant)
  if (!content) return

  const quip = pickQuip(content)
  if (quip) {
    onReaction(quip)
  }
}
