import '../../../preload.ts'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import chalk from 'chalk'
import figures from 'figures'
import React from 'react'
import * as hooks from 'usehooks-ts'
import { renderTestTerminal } from '../../../tests/fixtures/terminal.js'
import * as notices from '../../context/notifications.js'
import { VoiceProvider } from '../../context/voice.js'
import * as suggestions from '../../hooks/fileSuggestions.js'
import * as ink from '../../ink.js'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import reconciler from '../../ink/reconciler.js'
import { renderSync } from '../../ink/root.js'
import { stringWidth } from '../../ink/stringWidth.js'
import { DEFAULT_BINDINGS } from '../../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../../keybindings/KeybindingContext.js'
import { parseBindings } from '../../keybindings/parser.js'
import * as bindings from '../../keybindings/useKeybinding.js'
import * as appState from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import * as swarms from '../../utils/agentSwarmsEnabled.js'
import * as shell from '../../utils/execFileNoThrow.js'
import * as lockfile from '../../utils/lockfile.js'
import * as registry from '../../utils/swarm/backends/registry.js'
import * as detection from '../../utils/swarm/backends/detection.js'
import * as teamDiscovery from '../../utils/teamDiscovery.js'
import * as teamHelpers from '../../utils/swarm/teamHelpers.js'
import * as mailbox from '../../utils/teammateMailbox.js'
import * as tasks from '../../utils/tasks.js'
import * as dialog from '../design-system/Dialog.js'
import * as status from '../PromptInput/Notifications.js'
import PromptInput from '../PromptInput/PromptInput.js'
import { TeamsDialog } from './TeamsDialog.js'

const tick = () => new Promise(resolve => setTimeout(resolve, 20))

const TEAM = 'team-x'

type Handlers = {
  cycleMode: (() => void) | undefined
  input: ((input: string, key: Record<string, unknown>) => void) | undefined
  setMemberMode: any
  setMultipleMemberModes: any
  removePane: ReturnType<typeof mock<(team: string, pane: string) => void>>
  writeToMailbox: any
  removeRejects: { value: boolean }
}

let spies: any[] = []
let unmount: (() => Promise<void>) | undefined

function teammateStatuses() {
  return [
    {
      name: 'worker-a',
      agentId: 'worker-a@team-x',
      status: 'idle' as const,
      tmuxPaneId: '%1',
      cwd: '/tmp',
      backendType: 'tmux' as const,
      mode: 'default',
    },
    {
      name: 'worker-b',
      agentId: 'worker-b@team-x',
      status: 'running' as const,
      tmuxPaneId: '%2',
      cwd: '/tmp',
      backendType: 'tmux' as const,
      mode: 'default',
    },
  ]
}

function setup(): Handlers {
  const handlers: Handlers = {
    cycleMode: undefined,
    input: undefined,
    setMemberMode: undefined as never,
    setMultipleMemberModes: undefined as never,
    removePane: mock(() => {}),
    writeToMailbox: undefined as never,
    removeRejects: { value: false },
  }
  const state = {
    toolPermissionContext: { isBypassPermissionsModeAvailable: false },
    teamContext: {
      teamName: TEAM,
      leadAgentId: `team-lead@${TEAM}`,
      teammates: { 'worker-a@team-x': { name: 'worker-a' } },
    },
    inbox: { messages: [] },
  } as any
  function readTeam(): teamHelpers.TeamFile {
    return {
      name: TEAM, leadAgentId: state.teamContext.leadAgentId, createdAt: 1,
      members: teammateStatuses().map(member => ({
        ...member, mode: 'default', isActive: member.status !== 'idle', joinedAt: 1, subscriptions: [],
      })),
    }
  }

  spies = [
    spyOn(ink, 'Box').mockImplementation(() => <></>),
    spyOn(ink, 'Text').mockImplementation(() => <></>),
    spyOn(ink, 'useInput').mockImplementation((handler: any) => {
      // TeamsDialog's own handler takes (input, key) and closes over the current
      // dialog level; its detail view hooks a second, key-less input handler.
      if (handler.length > 1) handlers.input = handler
    }),
    spyOn(dialog, 'Dialog').mockReturnValue(null as never),
    spyOn(bindings, 'useKeybindings').mockImplementation((actions: any) => {
      for (const [action, handler] of Object.entries(actions)) {
        if (action === 'confirm:cycleMode') handlers.cycleMode = handler as () => void
      }
    }),
    spyOn(appState, 'useAppState').mockImplementation((selector: any) => selector(state)),
    spyOn(appState, 'useAppStateStore').mockReturnValue(createStore(state)),
    spyOn(teamHelpers, 'readTeamFile').mockImplementation(readTeam),
    spyOn(tasks, 'withTaskListLifecycleLock').mockImplementation((_id, run) =>
      run({ active: true, assertHeld: noop })),
    spyOn(teamHelpers, 'mutateTeamFileAsync').mockImplementation(async (teamName, mutate) => {
      const team = readTeam()
      const before = [...team.members]
      const after = mutate(team) || team
      for (const member of before) {
        if (!after.members.includes(member)) handlers.removePane(teamName, member.tmuxPaneId)
      }
      if (handlers.removeRejects.value) throw new Error('team file is locked')
      return after
    }),
    spyOn(teamDiscovery, 'getTeammateStatuses').mockImplementation(() => teammateStatuses() as never),
    spyOn(registry, 'ensureBackendsRegistered').mockImplementation(async () => {}),
    spyOn(registry, 'getBackendByType').mockReturnValue({ killPane: async () => {} } as never),
    spyOn(registry, 'getCachedBackend').mockReturnValue({ supportsHideShow: false } as never),
    spyOn(detection, 'isInsideTmuxSync').mockReturnValue(false),
    spyOn(tasks, 'listTasks').mockImplementation(async () => []),
    spyOn(tasks, 'unassignTeammateTasks').mockImplementation(async () => ({
      unassignedTasks: [],
      notificationMessage: 'worker-a has shut down.',
    })),
    spyOn(mailbox, 'sendShutdownRequestToMailbox').mockImplementation(async target => ({
      requestId: 'shutdown-fixture', target,
    })),
    spyOn(mailbox, 'writeToMailbox').mockResolvedValue(true),
    spyOn(teamHelpers, 'setMemberMode').mockImplementation(async () => true as never),
    spyOn(teamHelpers, 'setMultipleMemberModes').mockImplementation(async () => true as never),
  ]
  handlers.writeToMailbox = mailbox.writeToMailbox
  handlers.setMemberMode = teamHelpers.setMemberMode
  handlers.setMultipleMemberModes = teamHelpers.setMultipleMemberModes

  const app = renderTestTerminal(
    <TerminalSizeContext.Provider value={{ columns: 96, rows: 48 }}>
      <TeamsDialog
        initialTeams={[{ name: TEAM, memberCount: 2, runningCount: 1, idleCount: 1 }]}
        onDone={() => {}}
      />
    </TerminalSizeContext.Provider>,
  )
  unmount = app.unmount
  return handlers
}

afterEach(async () => {
  try {
    await unmount?.()
  } finally {
    unmount = undefined
    for (const spy of spies.reverse()) spy.mockRestore()
    spies = []
  }
})

test('cycles modes and kills teammates from both the list and the detail view', async () => {
  const handlers = setup()
  await tick()

  // List view: cycling affects every teammate in one batch write.
  handlers.cycleMode?.()
  await tick()
  expect(handlers.setMultipleMemberModes).toHaveBeenCalledTimes(1)
  const [batchTeam, batchUpdates] = handlers.setMultipleMemberModes.mock.calls[0] as [string, Array<{ memberName: string }>]
  expect(batchTeam).toBe(TEAM)
  expect(batchUpdates.map(update => update.memberName)).toEqual(['worker-a', 'worker-b'])
  expect(handlers.writeToMailbox).toHaveBeenCalledTimes(2)

  // List view: killing the selected teammate removes it from the team file.
  handlers.input?.('k', {})
  await tick()
  expect(handlers.removePane).toHaveBeenCalledWith(TEAM, '%1')

  // Enter drills into the selected teammate, where cycling touches only that one.
  handlers.input?.('', { return: true })
  await tick()
  handlers.cycleMode?.()
  await tick()
  expect(handlers.setMemberMode).toHaveBeenCalledTimes(1)
  expect(handlers.setMemberMode.mock.calls[0][0]).toBe(TEAM)
  expect(handlers.setMemberMode.mock.calls[0][1]).toBe('worker-a')

  // Detail view: killing returns to the list.
  handlers.removePane.mockClear()
  handlers.input?.('k', {})
  await tick()
  expect(handlers.removePane).toHaveBeenCalledWith(TEAM, '%1')

  // List view: pruning kills every idle teammate.
  handlers.removePane.mockClear()
  handlers.input?.('p', {})
  await tick()
  expect(handlers.removePane).toHaveBeenCalledWith(TEAM, '%1')
})

test('reports failures when mode sync and teammate removal reject', async () => {
  const handlers = setup()
  handlers.removeRejects.value = true
  await tick()

  // List view cycle failure.
  handlers.setMultipleMemberModes.mockImplementation(async () => {
    throw new Error('config.json is locked')
  })
  handlers.cycleMode?.()
  await tick()

  // List view kill failure.
  handlers.input?.('k', {})
  await tick()

  // Detail view cycle failure.
  handlers.input?.('', { return: true })
  await tick()
  handlers.setMemberMode.mockImplementation(async () => {
    throw new Error('config.json is locked')
  })
  handlers.cycleMode?.()
  await tick()

  // Detail view kill failure leaves the detail open, so step back to the list.
  handlers.input?.('k', {})
  await tick()
  handlers.input?.('', { leftArrow: true })
  await tick()

  // List view prune failure.
  handlers.input?.('p', {})
  await tick()

  expect(handlers.setMultipleMemberModes).toHaveBeenCalledTimes(1)
  expect(handlers.setMemberMode).toHaveBeenCalledTimes(1)
  expect(handlers.removePane.mock.calls.length).toBeGreaterThanOrEqual(3)
})

const down = '\x1b[B'
const up = '\x1b[A'
const left = '\x1b[D'
const enter = '\r'
const shiftTab = '\x1b[Z'
const noop = () => {}

type Member = teamHelpers.TeamFile['members'][number]
const [a, b, c] = ['a', 'b', 'c'].map((id, i): Member => ({
  name: id, agentId: id + '@' + TEAM, tmuxPaneId: '%' + (i + 1), backendType: 'tmux',
  joinedAt: i + 1, sessionId: 'session-' + id, isActive: true, cwd: '/tmp', subscriptions: [],
}))

// Exercise the real renderer, stdin, Dialog and keybindings against a private team file.
function panel(members: Member[] = [a, b, c], columns = 96, options: {
  realTimer?: boolean
  colorLevel?: 0 | 2 | 3
  prompt?: React.ReactNode
} = {}) {
  const previousDir = process.env.CLAUDE_CONFIG_DIR
  const previousColor = process.env.NO_COLOR
  const previousLevel = chalk.level
  const dir = mkdtempSync(join(tmpdir(), 'teams-dialog-'))
  process.env.CLAUDE_CONFIG_DIR = dir
  // Chalk reads the terminal capability at import time.
  chalk.level = options.colorLevel ?? 0
  if (chalk.level) delete process.env.NO_COLOR
  else process.env.NO_COLOR = '1'
  const input = Object.assign(new PassThrough(), { isTTY: true, ref: noop, unref: noop, setRawMode: noop })
  const output = Object.assign(new PassThrough(), { columns, rows: 48, isTTY: false })
  let app: ReturnType<typeof renderSync> | undefined
  unmount = async () => {
    try {
      app?.unmount()
      await app?.waitUntilExit()
    } finally {
      app?.cleanup()
      input.destroy()
      output.destroy()
      mock.restore()
      chalk.level = previousLevel
      if (previousDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previousDir
      if (previousColor === undefined) delete process.env.NO_COLOR
      else process.env.NO_COLOR = previousColor
      rmSync(dir, { recursive: true, force: true })
    }
  }
  function replace(roster: Member[], overrides: Partial<teamHelpers.TeamFile> = {}) {
    const team: teamHelpers.TeamFile = {
      name: TEAM, leadAgentId: 'team-lead@' + TEAM, createdAt: 10, members: roster, ...overrides,
    }
    const file = teamHelpers.getTeamFilePath(team.name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(team))
  }
  replace(members)
  const store = createStore<appState.AppState>({
    ...appState.getDefaultAppState(),
    teamContext: {
      teamName: TEAM, leadAgentId: 'team-lead@' + TEAM, teamFilePath: teamHelpers.getTeamFilePath(TEAM),
      teammates: Object.fromEntries(members.map(m => [m.agentId, {
        name: m.name, tmuxSessionName: 'test', tmuxPaneId: m.tmuxPaneId, cwd: m.cwd, spawnedAt: m.joinedAt,
      }])),
    },
  })
  const initialContext = store.getState().teamContext!
  function respawn(member: Member, tmuxPaneId = member.tmuxPaneId) {
    store.setState(prev => {
      const team = prev.teamContext!
      const replacement = { ...team.teammates[member.agentId]!, spawnedAt: 50, tmuxPaneId }
      const teammates = { ...team.teammates, [member.agentId]: replacement }
      return { ...prev, teamContext: { ...team, teammates } }
    })
  }
  const kill = mock(async (_pane: string, _external?: boolean) => true)
  const register = spyOn(registry, 'ensureBackendsRegistered').mockResolvedValue()
  spyOn(registry, 'getBackendByType').mockReturnValue({ killPane: kill } as never)
  const backend = spyOn(registry, 'getCachedBackend').mockReturnValue({ supportsHideShow: true } as never)
  spyOn(detection, 'isInsideTmuxSync').mockReturnValue(false)
  const lifecycle = spyOn(tasks, 'withTaskListLifecycleLock')
  const unassign = spyOn(tasks, 'unassignTeammateTasks')
  const shutdown = spyOn(mailbox, 'sendShutdownRequestToMailbox')
    .mockImplementation(async target => ({ requestId: 'shutdown', target }))
  const send = spyOn(mailbox, 'writeToMailbox').mockResolvedValue(true)
  const focus = spyOn(shell, 'execFileNoThrow').mockResolvedValue({ stdout: '', stderr: '', code: 0 })
  let refresh = noop
  if (!options.realTimer) spyOn(hooks, 'useInterval').mockImplementation(callback => { refresh = callback })
  const done = mock(noop)
  let frame = ''
  let rawFrame = ''
  output.setEncoding('utf8')
  output.on('data', chunk => {
    const text = Bun.stripANSI(chunk).trim()
    if (text) {
      frame = text
      rawFrame = chunk
    }
  })
  function dialogFor(team: string) {
    return (
      <appState.AppStoreContext.Provider value={store}>
        <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
          pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={noop}
          activeContexts={new Set()} registerActiveContext={noop} unregisterActiveContext={noop}
          handlerRegistryRef={{ current: new Map() }}>
          {options.prompt ?? <TeamsDialog initialTeams={team ? [{ name: team, memberCount: members.length, runningCount: 0, idleCount: 0 }] : []}
            onDone={done} />}
        </KeybindingProvider>
      </appState.AppStoreContext.Provider>
    )
  }
  app = renderSync(dialogFor(TEAM), {
    stdin: input, stdout: output, stderr: output,
    exitOnCtrlC: false, patchConsole: false,
  })
  async function screen(text: string) {
    const deadline = Date.now() + 1800
    while (!frame.includes(text) && Date.now() < deadline) await Bun.sleep(5)
    expect(frame).toContain(text)
    return frame
  }
  async function press(...keys: string[]) {
    for (const key of keys) {
      reconciler.flushSyncWork()
      reconciler.flushPassiveEffects()
      input.write(key)
      // A lone Escape waits for Ink's 50 ms escape-sequence timeout.
      await Bun.sleep(key === '\x1b' ? 65 : 0)
    }
    await tick()
    // A render can finish before the roster write and task cleanup. Let the
    // transaction finish while this panel still owns its directory and spies.
    await Promise.all(lifecycle.mock.results.map(result => result.value))
  }
  return {
    press, screen, replace, respawn, register, backend, kill, unassign, shutdown, send, focus, done, store,
    async waitForModeMessages(count: number) {
      // Mode changes persist the roster before sending to the selected mailboxes.
      const deadline = Date.now() + 1800
      while (send.mock.calls.length < count && Date.now() < deadline) await Bun.sleep(5)
      expect(send).toHaveBeenCalledTimes(count)
    },
    rawFrame: () => rawFrame,
    read: () => teamHelpers.readTeamFile(TEAM)!,
    async refresh() {
      refresh()
      await tick()
    },
    async team(name: string) {
      const teamContext = name
        ? { ...initialContext, teamName: name, teamFilePath: teamHelpers.getTeamFilePath(name) }
        : undefined
      store.setState(prev => ({ ...prev, teamContext }))
      app!.rerender(dialogFor(name))
      await tick()
    },
  }
}

test('discovery accepts an already read team and keeps name-based discovery live', async () => {
  const ui = panel([{ ...a, name: 'team-lead' }, { ...b, isActive: false }, { ...c, backendType: 'process' }])
  await ui.screen('@b')
  const snapshot = ui.read()
  snapshot.hiddenPaneIds = [b.tmuxPaneId]
  ui.replace([a])
  const read = spyOn(teamHelpers, 'readTeamFile')
  const statuses = teamDiscovery.getTeammateStatuses(snapshot)
  expect(read).not.toHaveBeenCalled()
  expect(statuses.map(t => [t.name, t.status, t.backendType, t.isHidden])).toEqual([
    ['b', 'idle', 'tmux', true], ['c', 'running', undefined, false],
  ])
  expect(teamDiscovery.getTeammateStatuses(TEAM).map(t => t.name)).toEqual(['a'])
  expect(read).toHaveBeenCalledTimes(1)
})

test('Ink refresh renders status and identity from one team read and rechecks before acting', async () => {
  const ui = panel()
  await ui.screen('@a')
  const snapshot = ui.read()
  snapshot.members[0] = { ...a, model: 'first-version' }
  ui.replace([{ ...a, sessionId: 'replacement', model: 'second-version' }, b, c])
  const read = spyOn(teamHelpers, 'readTeamFile').mockReturnValueOnce(snapshot)
  await ui.refresh()
  expect(read).toHaveBeenCalledTimes(1)
  expect(await ui.screen('first-version')).not.toContain('second-version')
  await ui.press('s')
  expect(ui.shutdown).not.toHaveBeenCalled()
  await ui.screen('second-version')
})

test('Ink consumes stale member keys after the interval removes the selected row', async () => {
  const ui = panel([a, b, c], 96, { realTimer: true })
  await ui.screen('@a')
  await ui.press(down)
  await ui.screen(figures.pointer + ' @b')
  ui.replace([a, c])
  const frame = await ui.screen('2 teammates')
  expect(frame).toContain('select')
  expect(frame).not.toContain('k kill')
  ui.backend.mockClear()
  await ui.press('s', 'k', 'h', 'H', shiftTab, enter)
  expect(ui.backend).not.toHaveBeenCalled()
  expect({
    shutdown: ui.shutdown.mock.calls.map(args => args[0]),
    kill: ui.kill.mock.calls.map(args => args[0]),
    unassign: ui.unassign.mock.calls.map(args => args[1]),
  }).toEqual({ shutdown: [], kill: [], unassign: [] })
  expect(ui.send).not.toHaveBeenCalled()
  expect(ui.read().members).toEqual([a, c])
  await ui.press(down, 's')
  expect(ui.shutdown.mock.calls.map(args => args[0])).toEqual(['a'])
})

test('Ink follows a reordered selection through detail and back, with bounded arrows and mode scope', async () => {
  const ui = panel()
  await ui.screen('@a')
  await ui.press(up, 's', down, down, down, 's', up)
  ui.replace([c, a, b])
  await ui.refresh()
  await ui.press('s', enter, shiftTab)
  expect(ui.shutdown.mock.calls.map(args => args[0])).toEqual(['a', 'c', 'b'])
  await ui.waitForModeMessages(1)
  expect(ui.send.mock.calls.map(args => args[0])).toEqual(['b'])
  await ui.press(left, 's', shiftTab)
  expect(ui.shutdown.mock.calls.at(-1)?.[0]).toBe('b')
  await ui.waitForModeMessages(4)
  expect(ui.send.mock.calls.slice(1).map(args => args[0])).toEqual(['c', 'a', 'b'])
  await ui.press(enter)
  await ui.screen(figures.arrowLeft + '/Esc back')
  await ui.press('\x1b')
  await ui.screen('3 teammates')
  expect(ui.done).not.toHaveBeenCalled()
  await ui.press('\x1b')
  expect(ui.done).toHaveBeenCalledTimes(1)
})

test.each(['agent', 'pane', 'backend', 'session', 'joined', 'team', 'empty'])(
  'Ink refuses a stale detail after %s changes, even before the next tick', async change => {
    const ui = panel()
    await ui.screen('@a')
    await ui.press(down, enter)
    await ui.screen(figures.arrowLeft + '/Esc back')
    const replacement = { ...b }
    if (change === 'agent') replacement.agentId = 'other@team-x'
    if (change === 'pane') replacement.tmuxPaneId = '%4'
    if (change === 'backend') replacement.backendType = 'iterm2'
    if (change === 'session') replacement.sessionId = 'new'
    if (change === 'joined') replacement.joinedAt++
    const roster = change === 'empty' ? [] : [a, replacement, c]
    ui.replace(roster, change === 'team' ? { createdAt: 11 } : {})
    await ui.press(change === 'pane' ? 'k' : 's', 'k', 's', 'h', shiftTab, enter, enter)
    expect(ui.shutdown).not.toHaveBeenCalled()
    expect(ui.kill).not.toHaveBeenCalled()
    expect(ui.unassign).not.toHaveBeenCalled()
    expect(ui.send).not.toHaveBeenCalled()
    expect(ui.focus).not.toHaveBeenCalled()
    expect(ui.done).not.toHaveBeenCalled()
    expect(ui.read().members).toEqual(roster)
    await ui.screen(roster.length ? '3 teammates' : 'No teammates')
  },
)

test('Ink drops a replaced detail on refresh without pruning idle neighbors or cycling the list', async () => {
  const idle = { ...c, isActive: false }
  const ui = panel([a, b, idle])
  await ui.screen('@a')
  await ui.press(down, enter)
  ui.replace([a, { ...b, sessionId: 'replacement' }, idle])
  await ui.refresh()
  await ui.press('p', 'k', 's', shiftTab)
  expect(ui.kill).not.toHaveBeenCalled()
  expect(ui.shutdown).not.toHaveBeenCalled()
  expect(ui.send).not.toHaveBeenCalled()
  await ui.screen('3 teammates')
})

test('Ink renders a Chinese selection and emoji in a narrow terminal', async () => {
  const ui = panel([{ ...a, name: '甲', model: '🔎' }, { ...b, name: '乙' }], 24)
  const frame = await ui.screen(figures.pointer + ' @甲')
  expect(frame).toContain('🔎')
  expect(ui.rawFrame()).not.toMatch(/\x1b\[[\d;]*m/)
  expect(Math.max(...frame.split('\n').map(line => stringWidth(line)))).toBeLessThanOrEqual(24)
  await ui.press(down)
  await ui.screen(figures.pointer + ' @乙')
})

test.each([0, 2, 3] as const)('narrow Ink keeps the pointer with the member at color level %i', async colorLevel => {
  const member = { ...b, name: '乙👩‍💻', model: '🔎', mode: 'plan' as const, isActive: false }
  const ui = panel([{ ...a, name: '甲' }, member], 24, { colorLevel })
  ui.replace([{ ...a, name: '甲' }, member], { hiddenPaneIds: [member.tmuxPaneId] })
  await ui.refresh()
  await ui.press(down)
  const frame = await ui.screen('[hidden]')
  const selected = frame.split('\n').find(line => line.includes(figures.pointer))
  expect(selected).toContain('@乙👩‍💻')
  expect(frame).toContain('[idle]')
  expect(frame).toContain('🔎')
  expect(frame).toContain('shift+tab')
  const raw = ui.rawFrame()
  if (colorLevel === 0) expect(raw).not.toMatch(/\x1b\[[\d;]*m/)
  else expect(raw).toContain(colorLevel === 3 ? '\x1b[38;2;' : '\x1b[38;5;')
  expect(Math.max(...raw.split('\n').map(line => stringWidth(Bun.stripANSI(line))))).toBeLessThanOrEqual(24)
  await ui.press('s')
  expect(ui.shutdown.mock.calls.map(args => args[0])).toEqual([member.name])
})

test('narrow Ink keeps joined emoji intact in long names, prompt preview and expansion', async () => {
  const name = '乙'.repeat(8) + '👩‍💻签名'
  const prompt = '请复核🧑‍💻任务结果和状态'.repeat(6) + '\n完毕'
  const ui = panel([{ ...a, name, prompt, color: 'blue' }], 24, { colorLevel: 3 })
  const list = await ui.screen('签名')
  expect(list).toContain('👩‍💻')
  expect(list.replace(/\s/g, '')).toContain('@' + name)
  await ui.press(enter)
  const preview = await ui.screen('Prompt')
  expect(preview).toContain('👩‍💻')
  expect(preview.match(/🧑‍💻/g)).toHaveLength(4)
  expect(preview).not.toContain('完毕')
  await ui.press('p')
  const expanded = await ui.screen('完毕')
  expect(expanded.replace(/\s/g, '')).toContain(prompt.replace(/\s/g, ''))
  expect(expanded.match(/🧑‍💻/g)).toHaveLength(6)
  expect(Math.max(...expanded.split('\n').map(line => stringWidth(line)))).toBeLessThanOrEqual(24)
})

test('narrow Ink routes Shift+Tab by level and restores the prompt cursor after Escape', async () => {
  const changeMode = mock(noop)
  const submit = mock(async (_input: string) => {})
  const selector = mock(noop)
  const draft = '中文🧑‍💻尾'
  function Prompt() {
    const [input, setInput] = React.useState(draft)
    const context = appState.useAppState(state => state.toolPermissionContext)
    return <VoiceProvider>
      <PromptInput
        debug={false} verbose={false} isLoading={false} ideSelection={undefined}
        toolPermissionContext={context} setToolPermissionContext={changeMode}
        apiKeyStatus="valid" commands={[]} agents={[]} messages={[]} mcpClients={[]}
        onAutoUpdaterResult={mock()} autoUpdaterResult={null}
        input={input} onInputChange={setInput} onSubmit={submit} submitCount={0}
        mode="prompt" onModeChange={mock()} vimMode="INSERT" setVimMode={mock()}
        stashedPrompt={undefined} setStashedPrompt={mock()} onShowMessageSelector={selector}
        pastedContents={{}} setPastedContents={mock()} showBashesDialog={false} setShowBashesDialog={mock()}
        onExit={mock()} getToolUseContext={mock()} isSearchingHistory={false}
        setIsSearchingHistory={mock()} helpOpen={false} setHelpOpen={mock()}
      />
    </VoiceProvider>
  }
  spyOn(swarms, 'isAgentSwarmsEnabled').mockReturnValue(true)
  spyOn(registry, 'isInProcessEnabled').mockReturnValue(false)
  spyOn(detection, 'isInsideTmux').mockResolvedValue(false)
  spyOn(status, 'Notifications').mockReturnValue(null)
  spyOn(suggestions, 'startBackgroundCacheRefresh').mockImplementation(noop)
  spyOn(notices, 'useNotifications').mockReturnValue({ addNotification: mock(), removeNotification: mock() })
  const ui = panel([{ ...a, name: '甲' }, { ...b, name: '乙👩‍💻' }], 24, { prompt: <Prompt />, realTimer: true })
  await ui.screen(draft)
  await ui.press(down)
  expect(ui.store.getState().footerSelection).toBe('teams')
  await ui.press(enter)
  await ui.screen(figures.pointer + ' @甲')
  await ui.press(down, enter, shiftTab)
  const detail = await ui.screen('@乙👩‍💻')
  await ui.waitForModeMessages(1)
  expect(ui.send.mock.calls.map(args => args[0])).toEqual(['乙👩‍💻'])
  expect(ui.store.getState().activeOverlays.has('teams-dialog')).toBe(true)
  await ui.press('\x1b')
  await ui.screen('Team team-x')
  await ui.press(shiftTab)
  await ui.waitForModeMessages(3)
  expect(ui.send.mock.calls.map(args => args[0])).toEqual(['乙👩‍💻', '甲', '乙👩‍💻'])
  expect(changeMode).not.toHaveBeenCalled()
  await ui.press('\x1b')
  await ui.screen(draft)
  expect(ui.store.getState().activeOverlays.has('teams-dialog')).toBe(false)
  expect(ui.store.getState().footerSelection).toBeNull()
  await ui.press(left, 's', 'k')
  await ui.screen('中文🧑‍💻sk尾')
  expect(ui.shutdown).not.toHaveBeenCalled()
  expect(ui.kill).not.toHaveBeenCalled()
  expect(selector).not.toHaveBeenCalled()
  expect(submit).not.toHaveBeenCalled()
  expect(detail).toContain('Esc back')
})

test('stale keyboard callbacks cannot shut down or remove a previous selection', async () => {
  const handlers = setup()
  await tick()
  const previous = handlers.input!
  handlers.input!('', { downArrow: true })
  await tick()
  previous('s', {})
  previous('k', {})
  await tick()
  expect(mailbox.sendShutdownRequestToMailbox).not.toHaveBeenCalled()
  expect(handlers.removePane).not.toHaveBeenCalled()
  expect(tasks.unassignTeammateTasks).not.toHaveBeenCalled()
})

test.each(['s', 'k'])('Ink consumes %s sent with navigation before the next paint', async key => {
  const ui = panel()
  await ui.screen('@a')
  await ui.press(down + down + key)
  expect(ui.kill).not.toHaveBeenCalled()
  expect(ui.shutdown).not.toHaveBeenCalled()
  await ui.screen(figures.pointer + ' @c')
  await ui.press('s')
  expect(ui.shutdown.mock.calls.map(args => args[0])).toEqual(['c'])
})

test.each(['registration', 'kill', 'lock', 'write'])(
  'Ink protects a reused ID and pane during %s', async stage => {
    const ui = panel()
    await ui.screen('@a')
    const roster = [{ ...a, joinedAt: 42, sessionId: 'new-a' }, b, c]
    const replace = () => ui.replace(roster)
    if (stage === 'registration') ui.register.mockImplementation(async () => replace())
    if (stage === 'kill') ui.kill.mockImplementation(async () => {
      replace()
      return true
    })
    if (stage === 'lock') {
      const lock = lockfile.lock
      spyOn(lockfile, 'lock').mockImplementation(async (file, options) => {
        if (file === teamHelpers.getTeamFilePath(TEAM)) replace()
        return lock(file, options)
      })
    }
    if (stage === 'write') {
      const write = lockfile.replaceLockedFile
      spyOn(lockfile, 'replaceLockedFile').mockImplementation(async (file, content) => {
        await write(file, content)
        if (file === teamHelpers.getTeamFilePath(TEAM)) replace()
      })
    }
    await ui.press('k')
    expect(ui.register).toHaveBeenCalledTimes(1)
    expect(ui.kill).toHaveBeenCalledTimes(stage === 'registration' ? 0 : 1)
    expect(ui.read().members).toEqual(roster)
    expect(ui.unassign).not.toHaveBeenCalled()
    expect(ui.store.getState().inbox.messages).toHaveLength(0)
  },
)

test('a delayed kill cannot close a later detail or remove a new AppState member', async () => {
  const ui = panel()
  await ui.screen('@a')
  const pending = Promise.withResolvers<boolean>()
  ui.kill.mockReturnValueOnce(pending.promise)
  await ui.press(enter, 'k', left, down, enter)
  expect(ui.kill).toHaveBeenCalledWith('%1', true)
  ui.respawn(a, '%8')
  pending.resolve(true)
  await tick()
  expect(await ui.screen(figures.arrowLeft + '/Esc back')).toContain('@b')
  await ui.press('s')
  expect(ui.shutdown.mock.calls.map(args => args[0])).toEqual(['b'])
  expect(ui.store.getState().teamContext?.teammates[a.agentId]?.tmuxPaneId).toBe('%8')
  expect(ui.store.getState().inbox.messages).toHaveLength(0)
})

test('Ink never switches an old detail to a new team or re-arms it on an empty refresh', async () => {
  const ui = panel()
  await ui.screen('@a')
  await ui.press(enter)
  await ui.team('')
  await ui.press('s', 'k')
  ui.replace([a], { name: 'other' })
  await ui.team('other')
  await ui.press('s', 'k')
  expect(ui.shutdown).not.toHaveBeenCalled()
  expect(ui.kill).not.toHaveBeenCalled()
  await ui.screen('Team other')
  await ui.press(down, 's')
  expect(ui.shutdown.mock.calls.map(args => args.slice(0, 2))).toEqual([['a', 'other']])
})

test('Ink rechecks idleness before pruning and retains cleanup if pane termination fails', async () => {
  const idle = { ...a, isActive: false }
  const ui = panel([idle, b])
  await ui.screen('@a')
  ui.replace([a, { ...b, isActive: false }])
  await ui.press('p')
  expect(ui.kill).not.toHaveBeenCalled()
  ui.replace([idle, b], { hiddenPaneIds: ['%1', '%2'] })
  await ui.refresh()
  ui.kill.mockRejectedValueOnce(new Error('pane already closed'))
  await ui.press('p')
  expect(ui.kill).toHaveBeenCalledTimes(1)
  expect(ui.unassign).toHaveBeenCalledWith(TEAM, a.agentId, a.name, 'terminated')
  expect(ui.read().members).toEqual([b])
  expect(ui.read().hiddenPaneIds).toEqual(['%2'])
  expect(ui.store.getState().teamContext?.teammates[a.agentId]).toBeUndefined()
  expect(ui.store.getState().inbox.messages).toHaveLength(1)
})

test('Ink removes only the selected legacy member when pane IDs are shared', async () => {
  const first = { ...a, backendType: undefined, tmuxPaneId: '' }
  const second = { ...b, backendType: undefined, tmuxPaneId: '' }
  const ui = panel([first, second])
  await ui.screen('@a')
  await ui.press(down, enter, 'k')
  expect(ui.kill).not.toHaveBeenCalled()
  expect(ui.read().members).toEqual([first])
  expect(ui.unassign).toHaveBeenCalledWith(TEAM, b.agentId, b.name, 'terminated')
  await ui.screen('1 teammate')
})

test('Ink rejects a respawn in the live store before the file changes', async () => {
  const ui = panel()
  await ui.screen('@a')
  await ui.press(down, enter)
  ui.respawn(b)
  await ui.press('k', 's')
  expect(ui.kill).not.toHaveBeenCalled()
  expect(ui.shutdown).not.toHaveBeenCalled()
  expect(ui.read().members).toEqual([a, b, c])
})

test('Ink does not unassign a respawn that appeared while the removal was committed', async () => {
  const ui = panel()
  await ui.screen('@a')
  const write = lockfile.replaceLockedFile
  spyOn(lockfile, 'replaceLockedFile').mockImplementation(async (file, content) => {
    await write(file, content)
    if (file !== teamHelpers.getTeamFilePath(TEAM)) return
    ui.respawn(a)
  })
  await ui.press('k')
  expect(ui.read().members).toEqual([b, c])
  expect(ui.unassign).not.toHaveBeenCalled()
  expect(ui.store.getState().teamContext?.teammates[a.agentId]?.spawnedAt).toBe(50)
  expect(ui.store.getState().inbox.messages).toHaveLength(0)
})

test('Ink refuses an ambiguous destination and an empty tmux pane', async () => {
  const ui = panel([a, { ...b, tmuxPaneId: a.tmuxPaneId }, { ...c, tmuxPaneId: '' }])
  await ui.screen('@a')
  await ui.press('s', down, down, down, 'k')
  expect(ui.kill).not.toHaveBeenCalled()
  expect(ui.shutdown).not.toHaveBeenCalled()
  expect(ui.unassign).not.toHaveBeenCalled()
})

test('Ink removes the reordered member and releases only its unfinished tasks', async () => {
  const ui = panel()
  await ui.screen('@a')
  for (const owner of [a.agentId, b.name, b.agentId, c.name]) {
    await tasks.createTask(TEAM, {
      subject: owner, description: 'fixture', owner, blocks: [], blockedBy: [],
      status: owner === b.agentId ? 'completed' : 'in_progress',
    })
  }
  await ui.press(down, enter)
  ui.replace([c, a, b])
  await ui.refresh()
  await ui.press('k')
  await ui.screen('2 teammates')
  expect(ui.kill.mock.calls).toEqual([['%2', true]])
  expect(ui.read().members).toEqual([c, a])
  expect(ui.unassign).toHaveBeenCalledTimes(1)
  const owners = (await tasks.listTasks(TEAM)).sort((x, y) => x.id.localeCompare(y.id))
  expect(owners.map(task => [task.owner, task.status])).toEqual([
    [a.agentId, 'in_progress'], [undefined, 'pending'], [b.agentId, 'completed'], [c.name, 'in_progress'],
  ])
  await ui.press('k', 's')
  expect(ui.kill).toHaveBeenCalledTimes(1)
  expect(ui.shutdown).not.toHaveBeenCalled()
})
