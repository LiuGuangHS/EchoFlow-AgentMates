export type Workflow = 'claude' | 'claude-review'
export type WorkflowAction = 'update' | 'skip' | 'exit'
export type ApiKeyOption = 'existing' | 'new' | 'oauth'
export type AuthType = 'api_key' | 'oauth_token'

export type Warning = {
  title: string
  message: string
  instructions: string[]
}

export type State = {
  step:
    | 'check-gh'
    | 'warnings'
    | 'choose-repo'
    | 'install-app'
    | 'check-existing-workflow'
    | 'select-workflows'
    | 'api-key'
    | 'oauth-flow'
    | 'check-existing-secret'
    | 'creating'
    | 'success'
    | 'error'
  currentRepo: string
  useCurrentRepo: boolean
  selectedRepoName: string
  workflowExists: boolean
  workflowAction?: Exclude<WorkflowAction, 'exit'>
  selectedWorkflows: Workflow[]
  currentWorkflowInstallStep: number
  selectedApiKeyOption: ApiKeyOption
  useExistingKey: boolean
  apiKeyOrOAuthToken: string
  authType: AuthType
  secretExists: boolean
  useExistingSecret: boolean
  secretName: string
  warnings: Warning[]
  error?: string
  errorReason?: string
  errorInstructions?: string[]
}
