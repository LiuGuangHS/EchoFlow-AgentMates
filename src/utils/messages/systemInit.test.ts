import '../../../preload.ts'
import { feature } from 'bun:bundle'
import { expect, mock, spyOn, test } from 'bun:test'
import { join, resolve } from 'node:path'
import * as auth from '../auth.js'
import * as fastMode from '../fastMode.js'
import { PeerInboxError, startPeerInbox } from '../peerInbox.js'
import * as settings from '../settings/settings.js'
import { buildSystemInitMessage, type SystemInitInputs } from './systemInit.js'

// Build the other feature configuration in memory. Keep the actual peerInbox
// module external so both message builders see the CLI's one live binding.
async function buildVariant(enabled: boolean): Promise<typeof buildSystemInitMessage> {
  const { outputs } = await Bun.build({
    entrypoints: [join(import.meta.dir, 'systemInit.ts')],
    features: enabled ? ['UDS_INBOX'] : [],
    target: 'bun',
    minify: { syntax: true },
    plugins: [{
      name: 'shared-init-dependencies',
      setup(build) {
        build.onResolve({ filter: /^(\.\.\/|src\/)/ }, ({ path, resolveDir }) => ({
          path: Bun.resolveSync(path, resolveDir),
          external: true,
        }))
      },
    }],
  })
  const url = URL.createObjectURL(outputs[0]!)
  try {
    return (await import(url)).buildSystemInitMessage
  } finally {
    URL.revokeObjectURL(url)
  }
}

test('system/init only advertises the current process binding in a UDS build', async () => {
  using key = spyOn(auth, 'getAnthropicApiKeyWithSource').mockReturnValue({ key: null, source: 'none' })
  using config = spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue({})
  using fast = spyOn(fastMode, 'getFastModeState').mockReturnValue('off')
  const enabled = feature('UDS_INBOX') ? true : false
  const other = await buildVariant(!enabled)
  const withInbox = enabled ? buildSystemInitMessage : other
  const withoutInbox = enabled ? other : buildSystemInitMessage
  const inputs: SystemInitInputs = {
    tools: [{ name: 'Agent' }, { name: 'Read' }], mcpClients: [], model: 'fixture-model',
    permissionMode: 'plan', commands: [{ name: 'help', description: 'Help' }],
    agents: [], skills: [], plugins: [], fastMode: false,
  }
  const inherited = process.env.CLAUDE_CODE_MESSAGING_SOCKET
  const original = { ...await import('../udsMessaging.js') }
  const modulePath = require.resolve('../udsMessaging.js')
  let socket: string | undefined = 'parent.sock'
  const read = mock(() => socket)
  delete require.cache[modulePath]
  mock.module('../udsMessaging.js', () => ({
    getDefaultUdsSocketPath: () => 'automatic.sock',
    startUdsMessaging: async (path: string) => { socket = resolve(path) },
    getUdsMessagingSocketPath: read,
    setOnEnqueue() {},
  }))
  try {
    process.env.CLAUDE_CODE_MESSAGING_SOCKET = socket
    expect(withInbox(inputs)).not.toHaveProperty('messaging_socket_path')
    expect(read).not.toHaveBeenCalled()
    await startPeerInbox()
    const first = withInbox(inputs)
    read.mockClear()
    const ordinary = withoutInbox(inputs)
    expect(ordinary).toMatchObject({
      type: 'system', subtype: 'init', tools: ['Task', 'Read'],
      slash_commands: [{ name: 'help', description: 'Help' }],
    })
    expect(ordinary).not.toHaveProperty('messaging_socket_path')
    expect(read).not.toHaveBeenCalled()
    const announced = { ...ordinary, uuid: expect.any(String), messaging_socket_path: resolve('automatic.sock') }
    expect(first).toEqual(announced)
    const replacement = startPeerInbox('chosen.sock')
    expect(withInbox(inputs)).not.toHaveProperty('messaging_socket_path')
    await replacement
    expect(withInbox(inputs)).toHaveProperty('messaging_socket_path', resolve('chosen.sock'))
    expect(first).toHaveProperty('messaging_socket_path', resolve('automatic.sock'))
    socket = undefined
    expect(() => withInbox(inputs)).toThrow(PeerInboxError)
    socket = resolve('chosen.sock')
    expect(() => withInbox(inputs)).toThrow(PeerInboxError)
    expect(withoutInbox(inputs)).not.toHaveProperty('messaging_socket_path')
    await startPeerInbox()
    socket = 'parent.sock'
    expect(withInbox(inputs)).not.toHaveProperty('messaging_socket_path')
    await startPeerInbox()
    fast.mockImplementationOnce(() => {
      socket = 'other.sock'
      return 'off'
    })
    expect(withInbox(inputs)).not.toHaveProperty('messaging_socket_path')
  } finally {
    if (inherited === undefined) delete process.env.CLAUDE_CODE_MESSAGING_SOCKET
    else process.env.CLAUDE_CODE_MESSAGING_SOCKET = inherited
    delete require.cache[require.resolve('../peerInbox.js')]
    delete require.cache[modulePath]
    mock.module('../udsMessaging.js', () => original)
  }
})
