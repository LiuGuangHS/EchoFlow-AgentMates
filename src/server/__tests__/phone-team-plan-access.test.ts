import { expect, test } from 'bun:test'
import { isPhoneWorkspaceRoute } from '../../shared/phoneWorkspace.js'
import { isPublicBusinessPathAllowed } from '../publicAccess.js'

test('public team plans permit review and end while recovery and runtime control stay private', () => {
  const plan = new URL('https://fixture.test/api/teams/review%20team/plan')
  for (const action of ['recover', 'pause', 'resume']) {
    const url = new URL(plan.href + '/' + action)
    expect(isPhoneWorkspaceRoute('POST', url.pathname, false)).toBe(true)
    expect(isPublicBusinessPathAllowed(url, 'POST')).toBe(false)
  }
  expect(isPublicBusinessPathAllowed(new URL('/api/teams/session/lead/plan', plan), 'GET')).toBe(true)
  expect(isPublicBusinessPathAllowed(new URL(plan.href + '/end'), 'POST')).toBe(true)
})
