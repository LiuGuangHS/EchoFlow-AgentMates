// This registration is shared by the sidecar, Electron and the browser.
// Changing the documentation site alone must never move an OAuth callback.
export const ECHOFLOWSIHUB_REDIRECT_URI = 'https://agentmates.echoflow.cn/oauth/callback'

export const ECHOFLOWSIHUB_APP = {
  client_id: 'app_81d7e757b3248c5a7a2c',
  scope: 'profile email channel:read usage:read balance:read offline_access',
} as const
