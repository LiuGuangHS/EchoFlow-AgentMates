import { expect, test } from 'bun:test'
import {
  EXPERTISE_IDS,
  includesPaperReproduction,
  PAPER_REPRODUCTION_IDS,
  parseExpertiseIds,
  parseExpertiseSelection,
} from './expertise.js'

test('snapshots ordered IDs without retaining client instructions or sharing the draft', () => {
  const draft = { version: 1, ids: ['writing', 'research', 'coding'], instructions: 'untrusted' }
  const queued = parseExpertiseSelection(draft)
  draft.ids.splice(0, draft.ids.length)
  expect(queued).toEqual({ version: 1, ids: ['writing', 'research', 'coding'] })
  expect(parseExpertiseSelection(draft)).toEqual({ version: 1, ids: [] })
  expect(parseExpertiseSelection(undefined)).toBeUndefined()
})

test('accepts all four methods and recognizes paper reproduction in any order', () => {
  expect(parseExpertiseIds(EXPERTISE_IDS)).toEqual(['research', 'coding', 'data-analysis', 'writing'])
  expect(PAPER_REPRODUCTION_IDS).toEqual(['research', 'coding', 'data-analysis'])
  expect(includesPaperReproduction(['coding', 'writing', 'research', 'data-analysis'])).toBe(true)
  for (const omitted of PAPER_REPRODUCTION_IDS) {
    expect(includesPaperReproduction(EXPERTISE_IDS.filter(id => id !== omitted))).toBe(false)
  }
})

test('requires a versioned object with its own selection fields', () => {
  for (const value of [
    null, [], {}, { ids: [] }, { version: 1 }, { version: '1', ids: [] },
    { version: 2, ids: ['coding'] },
    Object.assign(Object.create({ version: 1 }), { ids: ['coding'] }),
    Object.assign(Object.create({ ids: ['coding'] }), { version: 1 }),
    Object.assign([], { version: 1, ids: ['research'] }),
    { version: 1, get ids() { throw new Error('Selection must contain data fields') } },
  ]) {
    expect(parseExpertiseSelection(value)).toBeUndefined()
  }
})

test('rejects a malformed ID list as a whole', () => {
  for (const ids of [
    'research', ['research', 'research'], ['coding', 'unknown'], [null], ['__proto__'],
    ['constructor'], ['Coding'], ['writing '], new Array(1), [...EXPERTISE_IDS, 'other'],
    Object.setPrototypeOf(new Array(1), ['research']),
  ]) {
    expect(parseExpertiseIds(ids)).toBeUndefined()
    expect(parseExpertiseSelection({ version: 1, ids })).toBeUndefined()
  }
})
