import { expect, spyOn, test } from 'bun:test'
import { createToolUseContext } from '../../tests/fixtures/toolUseContext.js'
import * as policy from '../services/policyLimits/index.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import { inputSchema } from '../tools/AgentTool/AgentTool.js'
import * as remote from '../utils/background/remote/remoteSession.js'
import * as repository from '../utils/detectRepository.js'
import * as teleport from '../utils/teleport.js'
import setup from './remote-setup/index.js'
import { launchRemoteReview } from './review/reviewRemote.js'
import ultraplan from './ultraplan.js'

test('remote review reports blocking preconditions before inspecting the repository or launching', async () => {
  using checks = spyOn(remote, 'checkBackgroundRemoteSessionEligibility').mockResolvedValue([
    { type: 'no_remote_environment' }, { type: 'not_logged_in' }, { type: 'no_git_remote' },
  ])
  using detect = spyOn(repository, 'detectCurrentRepositoryWithHost').mockResolvedValue(null)
  using launch = spyOn(teleport, 'teleportToRemote').mockRejectedValue(new Error('Unexpected launch'))
  const context = createToolUseContext(getDefaultAppState())
  expect(await launchRemoteReview('42', context)).toEqual([{
    type: 'text',
    text: [
      'Ultrareview cannot launch:',
      'Please run /login and sign in with your Claude.ai account (not Console).',
      'Background tasks require a GitHub remote. Add one with `git remote add origin REPO_URL`.',
    ].join('\n'),
  }])
  expect(detect).not.toHaveBeenCalled()

  // Review supplies its own environment. Missing that alone still allows the PR check.
  checks.mockResolvedValue([{ type: 'no_remote_environment' }])
  expect(await launchRemoteReview('42', context)).toBeNull()
  expect(detect).toHaveBeenCalledTimes(1)
  expect(launch).not.toHaveBeenCalled()
})

test('external command and agent gates keep unavailable remote options out of the UI', () => {
  using blocked = spyOn(policy, 'isPolicyAllowed').mockReturnValue(false)
  expect(setup.isHidden).toBe(true)
  expect(setup.isEnabled()).toBe(false)
  expect(ultraplan.isEnabled()).toBe(false)
  const task = { description: 'Inspect files', prompt: 'Read the project' }
  expect(inputSchema().safeParse(task).success).toBe(true)
  expect(inputSchema().safeParse({ ...task, isolation: 'remote' }).success).toBe(false)
})
