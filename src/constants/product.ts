import { PRODUCT_CLI_COMMAND, PRODUCT_IDENTITY, PRODUCT_NAME } from '../utils/productIdentity.generated.js'

export const PRODUCT_URL = 'https://claude.com/claude-code'

export function getClaudeCodeInstallHelp(cliPackage: string | undefined) {
  const npmCleanupTargets = ['@anthropic-ai/claude-code']
  if (cliPackage && !npmCleanupTargets.includes(cliPackage)) {
    npmCleanupTargets.push(cliPackage)
  }
  const identity = `This command downloads and installs Anthropic's Claude Code (claude), a separate CLI from ${PRODUCT_NAME} (${PRODUCT_CLI_COMMAND}).`
  const cleanup = `After setup, the installer tries to uninstall ${npmCleanupTargets.join(' and ')} globally with npm. ` +
    'Cleanup also targets the old ~/.claude/local installation and its claude shell alias.'
  return {
    summary: "Install Anthropic's native claude CLI (may remove global npm packages)",
    description: `${identity} Use [target] to select stable, latest, or a specific version of the native build.\n\n${cleanup}`,
    identity,
    cleanup,
    force: 'Reinstall Claude Code even if already installed',
  }
}

export const CLAUDE_CODE_INSTALL_HELP = getClaudeCodeInstallHelp(
  typeof MACRO === 'undefined' ? PRODUCT_IDENTITY.packages.cli : MACRO.PACKAGE_URL,
)

// Claude Code Remote session URLs
export const CLAUDE_AI_BASE_URL = 'https://claude.ai'
export const CLAUDE_AI_STAGING_BASE_URL = 'https://claude-ai.staging.ant.dev'
export const CLAUDE_AI_LOCAL_BASE_URL = 'http://localhost:4000'

/**
 * Determine if we're in a staging environment for remote sessions.
 * Checks session ID format and ingress URL.
 */
export function isRemoteSessionStaging(
  sessionId?: string,
  ingressUrl?: string,
): boolean {
  return (
    sessionId?.includes('_staging_') === true ||
    ingressUrl?.includes('staging') === true
  )
}

/**
 * Determine if we're in a local-dev environment for remote sessions.
 * Checks session ID format (e.g. `session_local_...`) and ingress URL.
 */
export function isRemoteSessionLocal(
  sessionId?: string,
  ingressUrl?: string,
): boolean {
  return (
    sessionId?.includes('_local_') === true ||
    ingressUrl?.includes('localhost') === true
  )
}

/**
 * Get the base URL for Claude AI based on environment.
 */
export function getClaudeAiBaseUrl(
  sessionId?: string,
  ingressUrl?: string,
): string {
  if (isRemoteSessionLocal(sessionId, ingressUrl)) {
    return CLAUDE_AI_LOCAL_BASE_URL
  }
  if (isRemoteSessionStaging(sessionId, ingressUrl)) {
    return CLAUDE_AI_STAGING_BASE_URL
  }
  return CLAUDE_AI_BASE_URL
}

/**
 * Get the full session URL for a remote session.
 *
 * The cse_→session_ translation is a temporary shim gated by
 * tengu_bridge_repl_v2_cse_shim_enabled (see isCseShimEnabled). Worker
 * endpoints (/v1/code/sessions/{id}/worker/*) want `cse_*` but the claude.ai
 * frontend currently routes on `session_*` (compat/convert.go:27 validates
 * TagSession). Same UUID body, different tag prefix. Once the server tags by
 * environment_kind and the frontend accepts `cse_*` directly, flip the gate
 * off. No-op for IDs already in `session_*` form. See toCompatSessionId in
 * src/bridge/sessionIdCompat.ts for the canonical helper (lazy-required here
 * to keep constants/ leaf-of-DAG at module-load time).
 */
export function getRemoteSessionUrl(
  sessionId: string,
  ingressUrl?: string,
): string {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { toCompatSessionId } =
    require('../bridge/sessionIdCompat.js') as typeof import('../bridge/sessionIdCompat.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
  const compatId = toCompatSessionId(sessionId)
  const baseUrl = getClaudeAiBaseUrl(compatId, ingressUrl)
  return `${baseUrl}/code/${compatId}`
}
