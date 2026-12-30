/** Local command output shared by the CLI, server and desktop transcript reader. */
type GoalCommandOutput =
  | { action: 'created'; status: 'active'; objective?: string; message: string }
  | { action: 'status'; status: 'continuing' | 'waiting_team'; message: string }
  | { action: 'cleared' | 'completed' | 'message'; message: string }

const WAITING_TEAM_PREFIX = 'Goal waiting for teammates:'

export function parseGoalCommandOutput(
  output: string,
  command?: { name: string; args?: string } | null,
): GoalCommandOutput | null {
  if (command && command.name !== 'goal') return null
  const message = output.trim()
  if (!message) return null
  if (message.startsWith('Goal set:')) {
    const objective = message.slice('Goal set:'.length).trim()
    return { action: 'created', status: 'active', objective: objective || undefined, message }
  }
  if (message.startsWith('Goal continuing:')) {
    return { action: 'status', status: 'continuing', message }
  }
  if (message.startsWith(WAITING_TEAM_PREFIX)) {
    return { action: 'status', status: 'waiting_team', message }
  }
  if (message === 'Goal cleared.' || message.startsWith('Goal cleared:')) {
    return { action: 'cleared', message }
  }
  if (message === 'Goal marked complete.') return { action: 'completed', message }
  if (message === 'No active goal.' || command?.name === 'goal') return { action: 'message', message }
  return null
}

export function looksLikeGoalCommandOutput(output: string): boolean {
  return parseGoalCommandOutput(output) !== null
}

export function goalWaitingReason(message: string | undefined): string {
  const text = message?.trim() ?? ''
  const reason = text.startsWith(WAITING_TEAM_PREFIX) ? text.slice(WAITING_TEAM_PREFIX.length).trim() : text
  // The hook's default is UI copy. Let the caller supply it in the current locale.
  return reason === 'more work is required' ? '' : reason
}
