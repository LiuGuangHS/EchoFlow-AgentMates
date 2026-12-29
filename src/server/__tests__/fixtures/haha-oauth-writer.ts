import { basename, join } from 'node:path'
import { getEchoFlowInternalDir } from '../../../utils/echoFlowConfigRoot.js'
import { lock, replaceLockedFile, withLease } from '../../../utils/lockfile.js'
import { echoFlowOAuthService as peer } from '../../services/echoFlowOAuthService.js'

const root = process.env.CLAUDE_CONFIG_DIR
if (!root || root !== process.env.HOME || !basename(root).startsWith('haha-oauth-test-')) {
  throw new Error('Expected an isolated OAuth fixture')
}

const action = process.argv[2]
if (action === 'metadata') {
  const file = join(getEchoFlowInternalDir(), 'oauth.json')
  await withLease(onCompromised => lock(file, { realpath: false, onCompromised }), async () => {
    const tokens = await peer.loadTokens()
    if (!tokens) throw new Error('Expected an existing grant')
    // The parent starts its competing write only after this process owns the lock.
    console.log('locked')
    await Bun.stdin.text()
    await replaceLockedFile(file, JSON.stringify({ ...tokens, subscriptionType: 'team', future: { retain: true } }))
  })
} else if (action === 'login') {
  const tokens = await peer.loadTokens()
  if (tokens?.accessToken !== 'A') throw new Error('Expected login A')
  await peer.saveTokens({ ...tokens, accessToken: 'B', refreshToken: 'refresh-B' })
} else if (action === 'logout') {
  await peer.deleteTokens()
} else {
  throw new Error('Unexpected OAuth fixture action')
}
