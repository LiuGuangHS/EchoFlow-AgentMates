import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { createDirectConnectSession, DirectConnectError } from './createDirectConnectSession.js'
import { rewriteDirectConnect } from './directConnectRuntime.js'

const url = 'cc://offline/fixture-secret'
const unixUrl = 'cc+unix://fixture-secret'
const serverUrl = 'https://direct-connect.invalid'
const originals = {
  './parseConnectUrl.js': { ...await import('./parseConnectUrl.js') },
  './connectHeadless.js': { ...await import('./connectHeadless.js') },
}

// Bun retains the generated module's __stubMissing export across live updates.
function replace(path: keyof typeof originals, source: object) {
  delete require.cache[require.resolve(path)]
  mock.module(path, () => source)
}

afterEach(() => {
  replace('./parseConnectUrl.js', originals['./parseConnectUrl.js'])
  replace('./connectHeadless.js', originals['./connectHeadless.js'])
})

test.each([
  { name: 'help', args: [url, '--help'], index: 0, print: false, expected: ['--help'] },
  {
    name: 'a leading option with a flag-like value', args: ['--system-prompt', '--help', '-p', url],
    index: 3, print: true, expected: ['--system-prompt', '--help', 'open', '<target>', '-p'],
  },
  {
    name: 'an inline prompt', args: [url, '--print=hello', '--output-format', 'json'],
    index: 0, print: true, expected: ['open', '<target>', '--print=hello', '--output-format', 'json'],
  },
  { name: 'empty print', args: [unixUrl, '--print'], index: 0, print: true, expected: ['open', '<target>', '--print'] },
  { name: 'explicit open', args: ['open', unixUrl], index: 1, print: true, expected: ['open', '<target>'] },
])('rewrites $name without exposing or parsing the target before the action', ({ args, index, print, expected }) => {
  const parseConnectUrl = mock()
  replace('./parseConnectUrl.js', { parseConnectUrl })
  const request = rewriteDirectConnect([...args], index)
  expect(request.args).toEqual([...expected])
  expect(request.print).toBe(print)
  expect(parseConnectUrl).not.toHaveBeenCalled()
})

test.each([
  { name: 'a Unix target', args: [unixUrl] },
  { name: 'another TCP target', args: ['cc://other/second-secret'] },
  { name: 'SSH', args: ['ssh', 'offline'] },
  { name: 'assistant', args: ['assistant'] },
  { name: 'a URI handler', args: ['--handle-uri', 'unused'] },
])('rejects a second startup mode with $name', ({ args }) => {
  expect(() => rewriteDirectConnect([url, ...args], 0)).toThrow(
    new DirectConnectError('Direct Connect cannot be combined with another session or startup mode.'),
  )
})

test('the generated, marked and incomplete parsers fail before print dispatch', async () => {
  const parseConnectUrl = mock(() => ({ serverUrl }))
  const runConnectHeadless = mock()
  replace('./connectHeadless.js', { runConnectHeadless })
  const request = rewriteDirectConnect([url, '-p'], 0)
  for (const source of [originals['./parseConnectUrl.js'], { __stubMissing: true, parseConnectUrl }, {}]) {
    replace('./parseConnectUrl.js', source)
    await expect(request.prepare(false, true)).rejects.toThrow('Direct Connect is unavailable in this build.')
  }
  expect(parseConnectUrl).not.toHaveBeenCalled()
  expect(runConnectHeadless).not.toHaveBeenCalled()
})

test('parser errors and malformed results cannot echo the URL or credentials', async () => {
  const parseConnectUrl = mock((input: string): unknown => { throw new Error('Rejected ' + input) })
  replace('./parseConnectUrl.js', { parseConnectUrl })
  const prepare = () => rewriteDirectConnect([url], 0).prepare(false, false)
  const invalid = { name: 'DirectConnectError', message: 'Invalid Direct Connect URL.' }
  await expect(prepare()).rejects.toMatchObject(invalid)
  for (const result of [null, { serverUrl: 'relative/fixture-secret' }, { serverUrl, authToken: 42 }]) {
    parseConnectUrl.mockReturnValueOnce(result)
    await expect(prepare()).rejects.toMatchObject(invalid)
  }
})

test('a non-interactive session needs print mode and print requires a working runner', async () => {
  replace('./parseConnectUrl.js', { parseConnectUrl: () => ({ serverUrl }) })
  await expect(rewriteDirectConnect([url], 0).prepare(false, true)).rejects.toThrow(
    'Direct Connect requires an interactive terminal or --print.',
  )
  const runConnectHeadless = mock()
  for (const source of [originals['./connectHeadless.js'], { __stubMissing: true, runConnectHeadless }, {}]) {
    replace('./connectHeadless.js', source)
    await expect(rewriteDirectConnect([url, '--print'], 0).prepare(false, true)).rejects.toThrow(
      'Direct Connect print mode is unavailable in this build.',
    )
  }
  expect(runConnectHeadless).not.toHaveBeenCalled()
})

test('an interactive target keeps option values out of the permission decision', async () => {
  const parseConnectUrl = mock(() => ({ serverUrl, dangerouslySkipPermissions: true }))
  replace('./parseConnectUrl.js', { parseConnectUrl })
  const request = rewriteDirectConnect([url, '--system-prompt', '--dangerously-skip-permissions'], 0)
  expect(request.args).toEqual(['--system-prompt', '--dangerously-skip-permissions'])
  const prepared = await request.prepare(false, false)
  expect(prepared.target).toStrictEqual({ serverUrl, authToken: undefined, dangerouslySkipPermissions: false })
  expect(prepared.runHeadless).toBeUndefined()
  expect(parseConnectUrl).toHaveBeenCalledTimes(1)
  expect(parseConnectUrl).toHaveBeenCalledWith(url)
})

test('print prepares one authenticated remote session and hands its config to the selected runner', async () => {
  const parseConnectUrl = mock(() => ({ serverUrl, authToken: 'fixture-token' }))
  const runConnectHeadless = mock(async () => {})
  replace('./parseConnectUrl.js', { parseConnectUrl })
  replace('./connectHeadless.js', { runConnectHeadless })
  using post = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    session_id: 'remote-session', ws_url: 'wss://direct-connect.invalid/session', work_dir: '/remote/work',
  }))
  const options = ['--dangerously-skip-permissions', '--output-format', 'json']
  const request = rewriteDirectConnect([...options, '-p', 'hello', unixUrl], 5)
  expect(request.args).toEqual([...options, 'open', '<target>', '-p', 'hello'])
  const { target, runHeadless } = await request.prepare(true, true)
  expect(parseConnectUrl).toHaveBeenCalledTimes(1)
  expect(parseConnectUrl).toHaveBeenCalledWith(unixUrl)
  expect(post).not.toHaveBeenCalled()
  expect(runConnectHeadless).not.toHaveBeenCalled()
  if (!runHeadless) throw new Error('Expected a Direct Connect print runner')

  const { config, workDir } = await createDirectConnectSession({ ...target, cwd: '/fixture/project' })
  expect(post).toHaveBeenCalledTimes(1)
  const call = post.mock.calls[0]
  if (!call) throw new Error('Expected session creation')
  const [endpoint, init] = call
  expect(endpoint).toBe(serverUrl + '/sessions')
  expect(init?.method).toBe('POST')
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-token')
  expect(JSON.parse(String(init?.body))).toEqual({ cwd: '/fixture/project', dangerously_skip_permissions: true })
  expect(workDir).toBe('/remote/work')
  await runHeadless(config, 'hello', 'json', false)
  expect(runConnectHeadless).toHaveBeenCalledTimes(1)
  expect(runConnectHeadless).toHaveBeenCalledWith(
    { serverUrl, authToken: 'fixture-token', sessionId: 'remote-session', wsUrl: 'wss://direct-connect.invalid/session' },
    'hello', 'json', false,
  )
})
