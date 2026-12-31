import { expect, spyOn, test } from 'bun:test'
import type { NonSharedBuffer } from 'node:buffer'
import * as childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Ink from '../ink/ink.js'
import instances from '../ink/instances.js'
import * as cleanup from './cleanupRegistry.js'
import { getTerminalPanel, getTerminalPanelSocket } from './terminalPanel.js'

test('Alt+J reattaches to one tmux session after fallback and closes its server at shutdown', async () => {
  // Keep tmux discovery and cleanup state local to this panel.
  const Panel = getTerminalPanel().constructor as new () => ReturnType<typeof getTerminalPanel>
  const panel = new Panel()
  const previous = instances.get(process.stdout)
  const { PATH, SHELL } = process.env
  const bin = mkdtempSync(join(tmpdir(), 'panel-'))
  const shell = join(bin, 'fixture-shell')
  const screens: string[] = []
  const socket = getTerminalPanelSocket()
  const commands: string[][] = []
  let creationFails = true
  let exists = false
  type SpawnArgs<Options> =
    | [options?: Options]
    | [args?: readonly string[], options?: Options]
  function run(
    command: string,
    ...args: SpawnArgs<childProcess.SpawnSyncOptionsWithBufferEncoding>
  ): childProcess.SpawnSyncReturns<NonSharedBuffer>
  function run(
    command: string,
    ...args: SpawnArgs<childProcess.SpawnSyncOptionsWithStringEncoding>
  ): childProcess.SpawnSyncReturns<string>
  function run(
    command: string,
    ...args: SpawnArgs<childProcess.SpawnSyncOptions>
  ): ReturnType<typeof childProcess.spawnSync>
  function run(
    command: string,
    argsOrOptions: readonly string[] | childProcess.SpawnSyncOptions = [],
    options?: childProcess.SpawnSyncOptions,
  ): childProcess.SpawnSyncReturns<string | NonSharedBuffer | null> {
    if (command !== 'tmux' && command !== shell) throw new Error('Unexpected shell launch')
    const args: readonly string[] = Array.isArray(argsOrOptions) ? argsOrOptions : []
    const settings = options ?? argsOrOptions
    commands.push([command, ...args])
    const missing = args.includes('has-session') && !exists
    if (args.includes('new-session')) exists = !creationFails
    if (command === shell) screens.push('direct')
    if (args.includes('attach-session')) screens.push('tmux')
    const failed = missing || (args.includes('new-session') && creationFails)
    const encoding = 'encoding' in settings ? settings.encoding : undefined
    const empty = encoding && encoding !== 'buffer' ? '' : Buffer.alloc(0)
    const stream = 'stdio' in settings && settings.stdio === 'inherit' ? null : empty
    return {
      pid: 1,
      output: [null, stream, stream],
      stdout: stream,
      stderr: stream,
      status: failed ? 1 : 0,
      signal: null,
    }
  }
  const spawn = spyOn(childProcess, 'spawnSync').mockImplementation(run)
  const detached = Object.assign(new EventEmitter(), { unref() {} })
  const shutdown = spyOn(childProcess, 'spawn').mockReturnValue(detached as childProcess.ChildProcess)
  const register = spyOn(cleanup, 'registerCleanup').mockReturnValue(() => {})
  try {
    process.env.PATH = bin
    process.env.SHELL = shell
    instances.delete(process.stdout)
    panel.toggle()
    expect(commands).toEqual([])
    instances.set(process.stdout, {
      enterAlternateScreen() { screens.push('enter') },
      exitAlternateScreen() { screens.push('exit') },
    } as Ink)
    panel.toggle()
    expect(screens).toEqual(['enter', 'direct', 'exit'])
    expect(commands.at(-1)).toEqual([shell, '-i', '-l'])
    expect(register).not.toHaveBeenCalled()

    creationFails = false
    screens.length = 0
    commands.length = 0
    panel.toggle()
    panel.toggle()
    expect(screens).toEqual(['enter', 'tmux', 'exit', 'enter', 'tmux', 'exit'])
    const attach = ['tmux', '-L', socket, 'attach-session', '-t', 'panel']
    expect(commands.filter(args => args.includes('attach-session'))).toEqual([attach, attach])
    expect(commands.filter(args => args.includes('new-session'))).toHaveLength(1)
    const bindings = commands.filter(args => args.includes('bind-key'))
    expect(bindings).toHaveLength(1)
    const [binding] = bindings
    expect(binding.slice(0, 7)).toEqual(['tmux', '-L', socket, 'bind-key', '-n', 'M-j', 'detach-client'])
    const status = binding.indexOf('status-right')
    expect(binding.slice(status - 2, status + 2)).toEqual([
      'set-option', '-g', 'status-right', ' Alt+J to return to EchoFlow AgentMates ',
    ])
    expect(register).toHaveBeenCalledTimes(1)
    expect(shutdown).not.toHaveBeenCalled()
    const [[cleanupPanel]] = register.mock.calls
    await cleanupPanel()
    expect(shutdown.mock.calls).toEqual([[
      'tmux', ['-L', socket, 'kill-server'], { detached: true, stdio: 'ignore' },
    ]])
    // A missing tmux binary at shutdown must not bring down the parent.
    expect(() => detached.emit('error', new Error('ENOENT'))).not.toThrow()
  } finally {
    shutdown.mockRestore()
    spawn.mockRestore()
    register.mockRestore()
    if (previous) instances.set(process.stdout, previous)
    else instances.delete(process.stdout)
    if (PATH === undefined) delete process.env.PATH
    else process.env.PATH = PATH
    if (SHELL === undefined) delete process.env.SHELL
    else process.env.SHELL = SHELL
    rmSync(bin, { recursive: true, force: true })
  }
})
