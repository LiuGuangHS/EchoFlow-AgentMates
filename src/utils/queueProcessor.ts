import type { QueuedCommand } from '../types/textInputTypes.js'
import {
  dequeue,
  dequeueAllMatching,
  hasCommandsInQueue,
  isSlashCommand,
  peek,
} from './messageQueueManager.js'

type ProcessQueueParams = {
  executeInput: (commands: QueuedCommand[]) => Promise<void>
}

type ProcessQueueResult = {
  processed: boolean
}

function isLiteralNotice(cmd: QueuedCommand): boolean {
  return cmd.mode === 'task-notification' || cmd.isSynthetic === true
}

function needsOwnTurn(cmd: QueuedCommand): boolean {
  if (cmd.mode === 'bash') return true
  if (isLiteralNotice(cmd)) return false

  // The REPL resolves bridge commands through isBridgeSafeCommand even with
  // skipSlashCommands set. Reserve a turn for that decision, passing the
  // original flags through to processUserInput.
  return isSlashCommand(
    cmd.bridgeOrigin ? { mode: cmd.mode, value: cmd.value } : cmd,
  )
}

/**
 * Processes commands from the queue.
 *
 * Slash commands (starting with '/') and bash-mode commands are processed
 * one at a time so each goes through the executeInput path individually.
 * Bash commands need individual processing to preserve per-command error
 * isolation, exit codes, and progress UI. Other non-slash commands are
 * batched: all items **with the same mode** as the highest-priority item
 * are drained at once and passed as a single array to executeInput — each
 * becomes its own user message with its own UUID. Different modes
 * (e.g. prompt vs task-notification) are never mixed because they are
 * treated differently downstream.
 *
 * The caller is responsible for ensuring no query is currently running
 * and for calling this function again after each command completes
 * until the queue is empty.
 *
 * @returns result with processed status
 */
export function processQueueIfReady({
  executeInput,
}: ProcessQueueParams): ProcessQueueResult {
  // This processor runs on the REPL main thread between turns. Skip anything
  // addressed to a subagent — an unfiltered peek() returning a subagent
  // notification would set targetMode, dequeueAllMatching would find nothing
  // matching that mode with agentId===undefined, and we'd return processed:
  // false with the queue unchanged → the React effect never re-fires and any
  // queued user prompt stalls permanently.
  const isMainThread = (cmd: QueuedCommand) => cmd.agentId === undefined

  const next = peek(isMainThread)
  if (!next) {
    return { processed: false }
  }

  // Slash commands and bash-mode commands are processed individually.
  // Bash commands need per-command error isolation, exit codes, and progress UI.
  if (needsOwnTurn(next)) {
    const cmd = dequeue(isMainThread)!
    void executeInput([cmd])
    return { processed: true }
  }

  // Drain all non-slash-command items with the same mode at once.
  const targetMode = next.mode
  const commands = dequeueAllMatching(
    cmd => isMainThread(cmd) && cmd.mode === targetMode && !needsOwnTurn(cmd),
  )
  if (commands.length === 0) {
    return { processed: false }
  }

  // handlePromptSubmit forwards only these two flags to the slash dispatcher.
  // A notice must stay literal even when its text names a bridge-safe skill.
  const inputs = commands.map(cmd =>
    isLiteralNotice(cmd)
      ? { ...cmd, skipSlashCommands: true, bridgeOrigin: false }
      : cmd,
  )
  void executeInput(inputs)
  return { processed: true }
}

/**
 * Checks if the queue has pending commands.
 * Use this to determine if queue processing should be triggered.
 */
export function hasQueuedCommands(): boolean {
  return hasCommandsInQueue()
}
