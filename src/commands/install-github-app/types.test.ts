import { expect, expectTypeOf, test } from 'bun:test'
import {
  CODE_REVIEW_PLUGIN_WORKFLOW_CONTENT,
  WORKFLOW_CONTENT,
} from '../../constants/github-app.js'
import type { State, Warning, Workflow } from './types.js'

test('workflow choices match the jobs in both shipped templates', () => {
  const templates = {
    claude: WORKFLOW_CONTENT,
    'claude-review': CODE_REVIEW_PLUGIN_WORKFLOW_CONTENT,
  }
  expectTypeOf<Workflow>().toEqualTypeOf<keyof typeof templates>()
  expectTypeOf<State['selectedWorkflows']>().toEqualTypeOf<Workflow[]>()
  for (const [workflow, template] of Object.entries(templates)) {
    expect(Bun.YAML.parse(template)).toHaveProperty(['jobs', workflow, 'steps'])
  }
})

test('wizard state tracks setup choices, credentials and recoverable warnings', () => {
  expectTypeOf<State['step']>().toEqualTypeOf<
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
  >()
  expectTypeOf<State['workflowAction']>().toEqualTypeOf<'update' | 'skip' | undefined>()
  expectTypeOf<State['selectedApiKeyOption']>().toEqualTypeOf<'existing' | 'new' | 'oauth'>()
  expectTypeOf<State['authType']>().toEqualTypeOf<'api_key' | 'oauth_token'>()
  expectTypeOf<State['warnings']>().toEqualTypeOf<Warning[]>()
  expectTypeOf<Warning>().toEqualTypeOf<{
    title: string
    message: string
    instructions: string[]
  }>()
})
