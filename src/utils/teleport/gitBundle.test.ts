import { expect, spyOn, test } from 'bun:test'
import axios from 'axios'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as files from '../../services/api/filesApi.js'
import * as oauth from '../../services/oauth/client.js'
import * as auth from '../auth.js'
import * as exec from '../execFileNoThrow.js'
import * as tempfile from '../tempfile.js'
import { teleportToRemote } from '../teleport.js'
import * as bundles from './gitBundle.js'

for (const failure of ['git', 'upload']) {
  test(`a ${failure} failure preserves its error and cleans up the partial bundle`, async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'teleport-bundle-'))
    const path = join(cwd, 'seed.bundle')
    try {
      await mkdir(join(cwd, '.git'))
      using temp = spyOn(tempfile, 'generateTempFilePath').mockReturnValue(path)
      using git = spyOn(exec, 'execFileNoThrowWithCwd').mockImplementation(async (_, args) => {
        if (args[0] === 'bundle') {
          await writeFile(path, 'offline fixture')
          if (failure === 'git') return { code: 128, stdout: '', stderr: 'bad ref' }
        }
        return { code: 0, stdout: args[0] === 'for-each-ref' ? 'refs/heads/main' : '', stderr: '' }
      })
      using upload = spyOn(files, 'uploadFile').mockResolvedValue({
        success: false, path, error: 'file rejected',
      })
      const result = await bundles.createAndUploadGitBundle(
        { oauthToken: 'offline', sessionId: 'fixture' }, { cwd },
      )
      if (failure === 'git') {
        expect(result).toEqual({
          success: false, failReason: 'git_error', error: 'git bundle create --all failed (128): bad ref',
        })
        expect(upload).not.toHaveBeenCalled()
      } else {
        expect(result).toEqual({ success: false, error: 'file rejected' })
        expect(upload).toHaveBeenCalledTimes(1)
      }
      expect(existsSync(path)).toBe(false)
      expect(git.mock.calls.slice(-2).map(([, args]) => args)).toEqual([
        ['update-ref', '-d', 'refs/seed/stash'],
        ['update-ref', '-d', 'refs/seed/root'],
      ])
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
}

test('an explicit environment stops before session creation when its bundle fails', async () => {
  using refresh = spyOn(auth, 'checkAndRefreshOAuthTokenIfNeeded').mockResolvedValue(false)
  using tokens = spyOn(auth, 'getClaudeAIOAuthTokens').mockReturnValue({
    accessToken: 'offline', refreshToken: null, expiresAt: null,
    scopes: [], subscriptionType: null, rateLimitTier: null,
  })
  using org = spyOn(oauth, 'getOrganizationUUID').mockResolvedValue('fixture')
  using bundle = spyOn(bundles, 'createAndUploadGitBundle').mockResolvedValue({
    success: false, failReason: 'empty_repo', error: 'Repository has no commits yet',
  })
  using post = spyOn(axios, 'post').mockRejectedValue(new Error('Unexpected session request'))
  const signal = new AbortController().signal
  const session = await teleportToRemote({
    initialMessage: null, environmentId: 'offline', useBundle: true, signal,
  })
  expect(session).toBeNull()
  expect(bundle).toHaveBeenCalledTimes(1)
  expect(bundle.mock.calls[0]?.[1]?.signal).toBe(signal)
  expect(post).not.toHaveBeenCalled()
})
