import type { UUID } from 'crypto'
import { useEffect, useRef } from 'react'
import { getSessionId } from '../bootstrap/state.js'
import { useAppState } from '../state/AppState.js'
import type { SessionId } from '../types/ids.js'
import type { Message } from '../types/message.js'
import { isAgentSwarmsEnabled } from '../utils/agentSwarmsEnabled.js'
import { logError } from '../utils/log.js'
import {
  cleanMessagesForLogging,
  isChainParticipant,
  recordTranscript,
} from '../utils/sessionStorage.js'

type TranscriptCursor = {
  sessionId: SessionId
  firstUuid: UUID
  length: number
  parentUuid: UUID | undefined
}

/** Submit only the new REPL tail, keeping the full array for tool-result pairing. */
export function useLogMessages(messages: Message[], ignore: boolean = false) {
  const teamContext = useAppState(s => s.teamContext)
  const cursor = useRef<TranscriptCursor | undefined>(undefined)

  useEffect(() => {
    if (ignore) return
    const firstUuid = messages[0]?.uuid
    if (!firstUuid) {
      cursor.current = undefined
      return
    }

    // Only scan the new tail between renders. A session switch can preserve
    // the same prefix, compaction replaces the head, and rewind shrinks it.
    const sessionId = getSessionId()
    const previous = cursor.current
    const isIncremental =
      previous?.sessionId === sessionId &&
      previous.firstUuid === firstUuid &&
      previous.length <= messages.length
    const startIndex = isIncremental ? previous.length : 0
    if (startIndex === messages.length) return

    const slice = startIndex === 0 ? messages : messages.slice(startIndex)
    // Match the storage dependency key, including the full REPL tool context.
    // Progress-only renders must not lose a pending parent or its correction.
    const last = cleanMessagesForLogging(slice, messages).findLast(isChainParticipant)
    if (!last) {
      if (isIncremental) previous.length = messages.length
      else cursor.current = undefined
      return
    }
    const current: TranscriptCursor = {
      sessionId,
      firstUuid,
      length: messages.length,
      parentUuid: last.uuid,
    }
    cursor.current = current
    void recordTranscript(
      slice,
      isAgentSwarmsEnabled()
        ? {
            teamName: teamContext?.teamName,
            agentName: teamContext?.selfAgentName,
          }
        : {},
      isIncremental ? previous.parentUuid : undefined,
      messages,
    ).then(
      recorded => {
        // Compaction may skip messagesToKeep. Correct only this render's
        // cursor, never a later render or another session's cursor.
        current.parentUuid = recorded ?? undefined
      },
      error => {
        // Replay through normal dedup on the next render after a failed append.
        if (cursor.current === current) cursor.current = undefined
        logError(error)
      },
    )
  }, [messages, ignore, teamContext?.teamName, teamContext?.selfAgentName])
}
