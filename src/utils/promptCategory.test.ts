import { expect, expectTypeOf, spyOn, test } from 'bun:test'
import type { QuerySource } from '../constants/querySource.js'
import { getQuerySourceForAgent, getQuerySourceForREPL } from './promptCategory.js'
import * as settings from './settings/settings.js'

test('query sources distinguish named built-ins from private agent names', () => {
  expectTypeOf<string>().not.toExtend<QuerySource>()
  expectTypeOf<'agent:custom:private'>().not.toExtend<QuerySource>()
  expectTypeOf<'agent:builtin:Explore'>().toExtend<QuerySource>()
  expect(getQuerySourceForAgent('Explore', true)).toBe('agent:builtin:Explore')
  expect(getQuerySourceForAgent(undefined, true)).toBe('agent:default')
  expect(getQuerySourceForAgent('private', false)).toBe('agent:custom')
})

test('only built-in output styles contribute their names to a REPL source', () => {
  const current = spyOn(settings, 'getSettings_DEPRECATED')
  try {
    current.mockReturnValue({})
    expect(getQuerySourceForREPL()).toBe('repl_main_thread')
    for (const outputStyle of ['Learning', 'Explanatory']) {
      current.mockReturnValue({ outputStyle })
      expect(getQuerySourceForREPL()).toBe(`repl_main_thread:outputStyle:${outputStyle}`)
    }
    for (const outputStyle of ['private', 'constructor', '__proto__']) {
      current.mockReturnValue({ outputStyle })
      expect(getQuerySourceForREPL()).toBe('repl_main_thread:outputStyle:custom')
    }
  } finally {
    current.mockRestore()
  }
})
