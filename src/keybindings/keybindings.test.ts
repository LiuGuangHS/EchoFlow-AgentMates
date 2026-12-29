import { expect, expectTypeOf, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement, useEffect } from 'react'
import {
  SandboxPermissionRequest,
  type SandboxPermissionRequestProps,
} from '../components/permissions/SandboxPermissionRequest.js'
import { useStdin } from '../ink.js'
import { InputEvent } from '../ink/events/input-event.js'
import { INITIAL_STATE, parseMultipleKeypresses } from '../ink/parse-keypress.js'
import { renderToScreen, scanPositions } from '../ink/render-to-screen.js'
import * as growthbook from '../services/analytics/growthbook.js'
import * as analytics from '../services/analytics/index.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import * as env from '../utils/envUtils.js'
import { DEFAULT_BINDINGS } from './defaultBindings.js'
import type { useRegisterKeybindingContext } from './KeybindingContext.js'
import { KeybindingSetup } from './KeybindingProviderSetup.js'
import {
  loadKeybindings,
  loadKeybindingsSyncWithWarnings,
  resetKeybindingLoaderForTesting,
} from './loadUserBindings.js'
import { parseBindings } from './parser.js'
import {
  getBindingDisplayText,
  resolveKey,
  resolveKeyWithChordState,
} from './resolver.js'
import { KeybindingsSchema } from './schema.js'
import { generateKeybindingsTemplate } from './template.js'
import type {
  KeybindingAction,
  KeybindingBlock,
  KeybindingContextName,
} from './types.js'
import { validateBindings, validateUserConfig } from './validate.js'

function press(sequence: string) {
  const [keys, pending] = parseMultipleKeypresses(INITIAL_STATE, sequence)
  const [rest] = parseMultipleKeypresses(pending, null)
  const [keypress] = [...keys, ...rest]
  if (keypress?.kind !== 'key') throw new Error('Expected a terminal key')
  return new InputEvent(keypress)
}

test('the generated template and active terminal contexts agree with the schema and validator', () => {
  expectTypeOf<'Typo'>().not.toExtend<KeybindingContextName>()
  expectTypeOf<'chat:stahs'>().not.toExtend<KeybindingAction>()
  expectTypeOf<['ThemePicker']>().toExtend<
    Parameters<typeof useRegisterKeybindingContext>
  >()
  const template = KeybindingsSchema().parse(
    JSON.parse(generateKeybindingsTemplate()),
  )
  expect(template.bindings).toContainEqual(
    expect.objectContaining({ context: 'Scroll' }),
  )
  const blocks: KeybindingBlock[] = [
    ...DEFAULT_BINDINGS,
    { context: 'Scroll', bindings: { 'ctrl+u': 'scroll:halfPageUp' } },
    { context: 'MessageActions', bindings: { c: 'messageActions:c' } },
  ]
  expect(KeybindingsSchema().parse({ bindings: blocks }).bindings).toEqual(blocks)
  expect(validateUserConfig(blocks)).toEqual([])
  const page = press('\x1b[5~')
  expect(resolveKey(page.input, page.key, ['Scroll'], parseBindings(blocks)))
    .toEqual({ type: 'match', action: 'scroll:pageUp' })
})

test('chords resolve commands, cancel on Escape and respect alias overrides', () => {
  const blocks: KeybindingBlock[] = [
    {
      context: 'Chat',
      bindings: {
        'alt+x': 'chat:stash',
        'alt+x ctrl+k': 'command:tools:run-job_1',
      },
    },
  ]
  expect(validateUserConfig(blocks)).toEqual([])
  const bindings = parseBindings(blocks)
  const start = press('\x1bx')
  const next = press('\x0b')
  const escape = press('\x1b')
  const prefix = resolveKeyWithChordState(start.input, start.key, ['Chat'], bindings, null)
  if (prefix.type !== 'chord_started') throw new Error('Expected a pending chord')
  expect(resolveKeyWithChordState(next.input, next.key, ['Chat'], bindings, prefix.pending))
    .toEqual({ type: 'match', action: 'command:tools:run-job_1' })
  expect(resolveKeyWithChordState(escape.input, escape.key, ['Chat'], bindings, prefix.pending))
    .toEqual({ type: 'chord_cancelled' })

  const overridden = parseBindings([
    ...blocks,
    { context: 'Chat', bindings: { 'meta+x control+k': null } },
  ])
  expect(resolveKeyWithChordState(start.input, start.key, ['Chat'], overridden, null))
    .toEqual({ type: 'match', action: 'chat:stash' })
  expect(getBindingDisplayText('command:tools:run-job_1', 'Chat', overridden)).toBeUndefined()
})

test('duplicate checks use terminal key identity, keep Super distinct and allow repeated unbinds', () => {
  const blocks: KeybindingBlock[] = [
    {
      context: 'Chat',
      bindings: {
        'alt+x ctrl+k': 'chat:stash',
        'meta+x  control+k': 'chat:undo',
        'super+x': 'chat:cancel',
        x: 'chat:submit',
        'ctrl+g': null,
        'control+g': null,
      },
    },
  ]
  expect(validateBindings(blocks, parseBindings(blocks))).toEqual([
    expect.objectContaining({ type: 'duplicate', key: 'meta+x  control+k', context: 'Chat' }),
  ])
})

test('each chord step needs one main key, including a literal space', () => {
  const voice = [{ context: 'Chat', bindings: { ' ': 'voice:pushToTalk' } }]
  expect(validateUserConfig(voice)).toEqual([])
  for (const key of ['ctrl', 'ctrl+k shift', 'alt+x ctrl++k', 'ctrl+x+y']) {
    const config = [{ context: 'Chat', bindings: { [key]: 'chat:stash' } }]
    expect(validateUserConfig(config)).toEqual([
      expect.objectContaining({ type: 'parse_error', key }),
    ])
  }
  expect(validateUserConfig([{ context: 'Chat', bindings: ['chat:submit'] }]))
    .toEqual([expect.objectContaining({ type: 'parse_error' })])
})

async function withUserBindings(content: string, run: () => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'keybindings-'))
  try {
    using directory = spyOn(env, 'getClaudeConfigHomeDir').mockReturnValue(root)
    using feature = spyOn(growthbook, 'getFeatureValue_CACHED_MAY_BE_STALE')
      .mockReturnValue(true)
    using log = spyOn(analytics, 'logEvent').mockImplementation(() => {})
    resetKeybindingLoaderForTesting()
    writeFileSync(join(root, 'keybindings.json'), content)
    await run()
  } finally {
    resetKeybindingLoaderForTesting()
    rmSync(root, { recursive: true, force: true })
  }
}

async function pressInPermissionDialog(bindings: Record<string, unknown>, ...keys: string[]) {
  const config = { bindings: [{ context: 'Select', bindings }] }
  const sent = keys.map(press)
  const responses: Parameters<SandboxPermissionRequestProps['onUserResponse']>[0][] = []
  function PressKeys() {
    const { internal_eventEmitter: events } = useStdin()
    useEffect(() => {
      for (const event of sent) events.emit('input', event)
    }, [events])
    return null
  }

  await withUserBindings(JSON.stringify(config), async () => {
    const loader = await import('./loadUserBindings.js')
    using watcher = spyOn(loader, 'initializeKeybindingWatcher').mockResolvedValue(undefined)
    const props: SandboxPermissionRequestProps = {
      hostPattern: { host: 'docs.invalid', port: 443 },
      onUserResponse: response => responses.push(response),
    }
    const dialog = createElement(SandboxPermissionRequest, props)
    const { screen } = renderToScreen(
      createElement(
        AppStoreContext.Provider,
        { value: createStore(getDefaultAppState()) },
        createElement(KeybindingSetup, null, dialog, createElement(PressKeys)),
      ),
      90,
    )
    expect(scanPositions(screen, 'Do you want to allow this connection?')).toHaveLength(1)
    expect(await loadKeybindings()).toEqual(loadKeybindingsSyncWithWarnings())
  })
  return { responses, consumed: sent.map(event => event.didStopImmediatePropagation()) }
}

test.each(['select:canel', 42, 'command:'])(
  'an invalid Select.enter override (%p) cannot grant sandbox access',
  async enter => {
    expect(await pressInPermissionDialog({ enter }, '\r')).toEqual({
      responses: [],
      consumed: [false],
    })
  },
)

test('permission selection distinguishes a disabled Enter, a remap and the default', async () => {
  expect(await pressInPermissionDialog({ enter: null }, '\r')).toEqual({
    responses: [],
    consumed: [true],
  })
  expect(await pressInPermissionDialog({ enter: 'select:canel', return: 'select:cancel' }, '\r'))
    .toEqual({ responses: [{ allow: false, persistToSettings: false }], consumed: [true] })
  expect(await pressInPermissionDialog({}, '\r')).toEqual({
    responses: [{ allow: true, persistToSettings: false }],
    consumed: [true],
  })
})

test('an unknown chord keeps Enter pending until completion or an explicit unbind', async () => {
  const chord = { 'enter x': 'select:canel' }
  expect(await pressInPermissionDialog(chord, '\r', 'x', '\x1b')).toEqual({
    responses: [{ allow: false, persistToSettings: false }],
    consumed: [true, false, true],
  })
  expect(await pressInPermissionDialog({ ...chord, 'return x': null }, '\r')).toEqual({
    responses: [{ allow: true, persistToSettings: false }],
    consumed: [true],
  })
})

test('unknown overrides shadow earlier bindings only in active contexts', async () => {
  const config = {
    bindings: [
      { context: 'Confirmation', bindings: { enter: 'confirm:ye' } },
      { context: 'Chat', bindings: { 'ctrl+t': 'chat:stash' } },
      { context: 'Chat', bindings: { 'control+t': 'chat:stahs' } },
    ],
  }
  await withUserBindings(JSON.stringify(config), async () => {
    const { bindings, warnings } = loadKeybindingsSyncWithWarnings()
    const enter = press('\r')
    const toggle = press('\x14')
    expect(warnings).toContainEqual(expect.objectContaining({
      type: 'invalid_action', key: 'enter', context: 'Confirmation', action: 'confirm:ye',
    }))
    expect(warnings).toContainEqual(expect.objectContaining({
      type: 'duplicate', key: 'control+t', context: 'Chat',
    }))
    expect(resolveKey(enter.input, enter.key, ['Confirmation'], bindings))
      .toEqual({ type: 'invalid' })
    expect(resolveKey(enter.input, enter.key, ['Chat'], bindings))
      .toEqual({ type: 'match', action: 'chat:submit' })
    expect(resolveKeyWithChordState(toggle.input, toggle.key, ['Chat', 'Global'], bindings, null))
      .toEqual({ type: 'invalid' })
    expect(resolveKey(toggle.input, toggle.key, ['Global'], bindings))
      .toEqual({ type: 'match', action: 'app:toggleTodos' })
    expect(getBindingDisplayText('confirm:yes', 'Confirmation', bindings)).toBe('y')
  })
})

test('conflicting unknown overrides retain both names for diagnostics', async () => {
  const config = {
    bindings: [
      { context: 'Select', bindings: { enter: 'select:canel' } },
      { context: 'Select', bindings: { enter: 'select:cancle' } },
    ],
  }
  await withUserBindings(JSON.stringify(config), async () => {
    const { warnings } = await loadKeybindings()
    expect(warnings).toContainEqual(expect.objectContaining({
      type: 'duplicate',
      context: 'Select',
      key: 'enter',
      action: 'select:cancle',
      suggestion: expect.stringContaining('select:canel'),
    }))
  })
})

test('both loaders keep valid overrides and warn without dispatching malformed actions', async () => {
  const config = {
    bindings: [
      {
        context: 'Chat',
        bindings: {
          enter: 42,
          'ctrl+g': null,
          'ctrl+e': 'command:help',
          'ctrl+w': 'command:',
          'ctrl+y': 'command: bad name',
          'ctrl+s': 'chat:stahs',
          'ctrl++g': 'chat:undo',
        },
      },
      { context: 'Typo', bindings: { enter: 'chat:cancel' } },
    ],
  }
  await withUserBindings(JSON.stringify(config), async () => {
    const sync = loadKeybindingsSyncWithWarnings()
    expect(await loadKeybindings()).toEqual(sync)
    expect(sync.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'invalid_context', context: 'Typo' }),
      expect.objectContaining({ type: 'invalid_action', key: 'enter' }),
      expect.objectContaining({ type: 'invalid_action', key: 'ctrl+w' }),
      expect.objectContaining({ type: 'invalid_action', key: 'ctrl+y' }),
      expect.objectContaining({ type: 'invalid_action', key: 'ctrl+s' }),
      expect.objectContaining({ type: 'parse_error', key: 'ctrl++g' }),
    ]))
    expect(sync.bindings).toHaveLength(parseBindings(DEFAULT_BINDINGS).length + 6)
    for (const sequence of ['\r', '\x17', '\x19', '\x13']) {
      const { input, key } = press(sequence)
      expect(resolveKey(input, key, ['Chat'], sync.bindings)).toEqual({ type: 'invalid' })
    }
    const help = press('\x05')
    expect(resolveKey(help.input, help.key, ['Chat'], sync.bindings))
      .toEqual({ type: 'match', action: 'command:help' })
    const editor = press('\x07')
    expect(resolveKey(editor.input, editor.key, ['Chat'], sync.bindings)).toEqual({ type: 'unbound' })
    expect(getBindingDisplayText('chat:externalEditor', 'Chat', sync.bindings))
      .toBe('ctrl+x ctrl+e')
  })
})

test.each(['review.v2', '审查', 'review staged'])(
  'legacy command %s stays dispatchable with its format warning',
  async command => {
    const action: KeybindingAction = `command:${command}`
    const config = {
      bindings: [{ context: 'Chat', bindings: { 'ctrl+p': action } }],
    }
    expect(KeybindingsSchema().safeParse(config).success).toBe(false)
    await withUserBindings(JSON.stringify(config), async () => {
      const initial = loadKeybindingsSyncWithWarnings()
      expect(await loadKeybindings()).toEqual(initial)
      expect(initial.warnings).toEqual([
        expect.objectContaining({ type: 'invalid_action', severity: 'warning', action }),
      ])
      const { input, key } = press('\x10')
      expect(resolveKey(input, key, ['Chat'], initial.bindings))
        .toEqual({ type: 'match', action })
    })
  },
)

test('a context warning keeps existing Global commands available to Chat', async () => {
  const config = {
    bindings: [{ context: 'Global', bindings: { 'ctrl+p': 'command:help' } }],
  }
  await withUserBindings(JSON.stringify(config), async () => {
    const initial = loadKeybindingsSyncWithWarnings()
    expect(await loadKeybindings()).toEqual(initial)
    expect(initial.warnings).toEqual([
      expect.objectContaining({
        type: 'invalid_action',
        severity: 'warning',
        context: 'Global',
        key: 'ctrl+p',
      }),
    ])
    const { input, key } = press('\x10')
    expect(
      resolveKeyWithChordState(input, key, ['Chat', 'Global'], initial.bindings, null),
    ).toEqual({ type: 'match', action: 'command:help' })
  })
})

test('invalid JSON reports the same parse error at startup and on reload', async () => {
  await withUserBindings('{"bindings":[', async () => {
    const initial = loadKeybindingsSyncWithWarnings()
    expect(initial.bindings).toEqual(parseBindings(DEFAULT_BINDINGS))
    expect(initial.warnings).toEqual([
      expect.objectContaining({ severity: 'error', type: 'parse_error' }),
    ])
    expect(await loadKeybindings()).toEqual(initial)
  })
})

test('raw duplicates, reserved keys and voice warnings keep usable user bindings', async () => {
  const content = `{"bindings":[{"context":"Chat","bindings":{
    "a":"chat:undo","a":"voice:pushToTalk","control+z":"chat:stash"
  }}]}`
  await withUserBindings(content, async () => {
    const result = loadKeybindingsSyncWithWarnings()
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'duplicate', key: 'a' }),
      expect.objectContaining({ type: 'invalid_action', key: 'a', severity: 'warning' }),
      expect.objectContaining({ type: 'reserved', key: 'ctrl+z' }),
    ]))
    const a = press('a')
    expect(resolveKey(a.input, a.key, ['Chat'], result.bindings))
      .toEqual({ type: 'match', action: 'voice:pushToTalk' })
  })
})
