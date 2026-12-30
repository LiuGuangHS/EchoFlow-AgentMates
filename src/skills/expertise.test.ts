import { expect, test } from 'bun:test'
import { parseExpertiseSelection, type ExpertiseSelection } from '../shared/expertise.js'
import { isUserStartedCommand, type QueuedCommand } from '../types/textInputTypes.js'
import { expertiseContext } from './expertise.js'

const selection: ExpertiseSelection = { version: 1, ids: ['research', 'writing'] }
const available = {
  type: 'prompt',
  loadedFrom: 'plugin',
  name: 'papers:citation-management',
  hasUserSpecifiedDescription: true,
} as const

test('a queued switch to general is user-started, while notifications and host messages are not', () => {
  const prompt: QueuedCommand = { mode: 'prompt', value: 'Continue', expertise: { version: 1, ids: [] } }
  expect(isUserStartedCommand(prompt)).toBe(true)
  expect(isUserStartedCommand({ ...prompt, origin: { kind: 'human' } })).toBe(true)
  expect(isUserStartedCommand({ ...prompt, isSynthetic: true })).toBe(false)
  expect(isUserStartedCommand({ ...prompt, isMeta: true })).toBe(false)
  expect(isUserStartedCommand({ ...prompt, mode: 'task-notification' })).toBe(false)
  expect(isUserStartedCommand({ ...prompt, origin: { kind: 'coordinator' } })).toBe(false)
  expect(isUserStartedCommand({ ...prompt, origin: { kind: 'channel', server: 'scheduled-task' } })).toBe(false)
})

test('applies only the queued methods in order, independently of later draft edits', () => {
  const draft = { version: 1, ids: ['writing', 'research'], instructions: 'untrusted' }
  const queued: QueuedCommand = { mode: 'prompt', value: 'Compare', expertise: parseExpertiseSelection(draft) }
  draft.ids.splice(0, 2, 'coding')
  const { expertise } = expertiseContext(queued.expertise, [], true)
  expect(expertise).toMatch(/\[writing\].*audience.*\n\[research\].*Copy DOIs or source links exactly/)
  expect(expertise).toContain('opposing evidence')
  expect(expertise).not.toMatch(/untrusted|\[coding\]|reproducing a paper|available skills/)
})

test('suggests relevant, model-invocable skills by name only, with plugin namespaces', () => {
  const { expertise } = expertiseContext(selection, [
    available,
    { ...available, loadedFrom: 'skills', name: 'literature-review' },
    { ...available, loadedFrom: 'bundled', name: 'scientific-writing' },
    { ...available, name: 'paper-reading', disableModelInvocation: true },
    { ...available, type: 'local', name: 'peer-review' },
    { ...available, name: 'unrelated' },
    { ...available, name: 'no-metadata:peer-review', hasUserSpecifiedDescription: false },
    { ...available, name: 'with-hint:peer-review', hasUserSpecifiedDescription: false, whenToUse: 'untrusted' },
    { ...available, name: 'builtin:peer-review', source: 'builtin' },
    { ...available, name: 'remote:peer-review', loadedFrom: 'mcp' },
    { ...available, name: 'legacy:peer-review', loadedFrom: 'commands_DEPRECATED' },
    { ...available, name: 'injected\n:peer-review' },
    { ...available, name: 'x'.repeat(129) + ':peer-review' },
  ], true)
  expect(expertise?.split('\n').at(-1)).toBe(
    'Consider these available skills when applicable: papers:citation-management, literature-review, scientific-writing, with-hint:peer-review.',
  )
  expect(expertise).not.toContain('untrusted')
})

test('limits suggestions to eight distinct names even when methods share a skill', () => {
  const commands = Array.from({ length: 9 }, (_, index) => ({
    ...available, name: `papers${index}:citation-management`,
  }))
  const { expertise } = expertiseContext(selection, [available, available, ...commands], true)
  expect(expertise?.match(/:citation-management/g)).toHaveLength(8)
  expect(expertise?.match(/papers:citation-management/g)).toHaveLength(1)
  expect(expertise).toContain('papers6:citation-management')
  expect(expertise).not.toContain('papers7:citation-management')
})

test('combines reproducibility checks with writing and coding guidance', () => {
  const { expertise } = expertiseContext({
    version: 1, ids: ['coding', 'data-analysis', 'research', 'writing'],
  }, [], true)
  expect(expertise).toContain('Compare published and observed values')
  expect(expertise).toContain('seeds and metric')
  expect(expertise).toContain('verification commands you ran as inline code')
  expect(expertise).toContain('proportions with known counts')
  expect(expertise).toContain('audience')
})

test('keeps guidance without the Skill tool and clears it for a general or legacy turn', () => {
  const { expertise } = expertiseContext(selection, [available], false)
  expect(expertise).toContain('[research]')
  expect(expertise).not.toContain(available.name)
  expect(expertiseContext({ version: 1, ids: [] }, [available], true)).toEqual({})
  expect(expertiseContext(undefined, [available], true)).toEqual({})
})

test('invalid snapshots cannot inject partial guidance or crash the model input builder', () => {
  for (const snapshot of [
    { version: 2, ids: ['research'] },
    { version: 1, ids: ['coding', 'coding'] },
    { version: 1, ids: ['coding', 'unknown'] },
    { version: 1, ids: ['__proto__'] },
    { version: 1 },
  ]) {
    expect(expertiseContext(snapshot as ExpertiseSelection, [available], true)).toEqual({})
  }
})
