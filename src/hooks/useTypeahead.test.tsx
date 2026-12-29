import { expect, mock, spyOn, test } from 'bun:test'
import React from 'react'
import { renderToScreen } from '../ink/render-to-screen.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import * as files from './fileSuggestions.js'
import { useTypeahead } from './useTypeahead.js'

test('typeahead warms the index before the first mention and unsubscribes on unmount', () => {
  using refresh = spyOn(files, 'startBackgroundCacheRefresh').mockImplementation(() => {})
  const unsubscribe = mock()
  using subscribe = spyOn(files, 'onIndexBuildComplete').mockReturnValue(unsubscribe)
  function Prompt() {
    useTypeahead({
      input: '', cursorOffset: 0, mode: 'prompt', commands: [], agents: [],
      suggestionsState: { suggestions: [], selectedSuggestion: -1 },
      setSuggestionsState: mock(), markAccepted: mock(),
      onInputChange: mock(), onSubmit: mock(), setCursorOffset: mock(),
    })
    return null
  }
  renderToScreen(
    <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
      <Prompt />
    </AppStoreContext.Provider>,
    80,
  )
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(subscribe).toHaveBeenCalledTimes(1)
  expect(unsubscribe).toHaveBeenCalledTimes(1)
})
