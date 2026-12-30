import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { browserHost } from '@/lib/desktopHost/browserHost'
import { EmptySession } from '@/pages/EmptySession'
import { createDefaultSessionState, useChatStore } from '@/stores/chatStore'
import { useProviderStore } from '@/stores/providerStore'
import { DRAFT_RUNTIME_SELECTION_KEY, useSessionRuntimeStore } from '@/stores/sessionRuntimeStore'
import { useSettingsStore } from '@/stores/settingsStore'
import workbenchCss from '@/theme/workbench.css?raw'
import { ChatInput } from './ChatInput'

const modelId = 'claude-opus-5-long-context-enterprise-reasoning-deployment'

beforeEach(() => {
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 503 }))
  useSettingsStore.setState({ locale: 'en', permissionMode: 'acceptEdits', effortLevel: 'xhigh' })
  useProviderStore.setState({
    activeId: 'fixture',
    hasLoadedProviders: true,
    providers: [{
      id: 'fixture', name: 'Fixture', presetId: 'custom', apiFormat: 'anthropic',
      apiKey: 'fixture', baseUrl: 'https://fixture.invalid',
      models: { main: modelId, haiku: '', sonnet: '', opus: '' },
    }],
  })
  useChatStore.setState({
    sessions: {
      chat: {
        ...createDefaultSessionState(),
        messages: [{ id: '1', type: 'assistant_text', content: 'Ready', timestamp: 1 }],
        composerDraft: { input: 'sample', attachments: [] },
      },
    },
  })
})

afterEach(() => {
  cleanup()
  useChatStore.setState(useChatStore.getInitialState(), true)
  useProviderStore.setState(useProviderStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useSessionRuntimeStore.setState(useSessionRuntimeStore.getInitialState(), true)
  vi.unstubAllGlobals()
})

it.each([
  ['chat', 'chat-input-toolbar'],
  [DRAFT_RUNTIME_SELECTION_KEY, 'empty-session-toolbar'],
])('shares the available toolbar space with the real model and effort controls in %s', async (key, toolbarId) => {
  const openFiles = vi.fn(async () => [])
  vi.stubGlobal('desktopHost', {
    ...browserHost,
    kind: 'electron',
    isDesktop: true,
    capabilities: { ...browserHost.capabilities, dialogs: true },
    dialogs: { ...browserHost.dialogs, open: openFiles },
  })
  useSessionRuntimeStore.getState().setSelection(key, { providerId: 'fixture', modelId, effortLevel: 'xhigh' })
  render(<>
    <style>{workbenchCss}</style>
    {key === 'chat' ? <ChatInput compact sessionId={key} /> : <EmptySession />}
  </>)
  const toolbar = screen.getByTestId(toolbarId)
  expect(toolbar.querySelector('style')).toBeNull()
  const controls = within(toolbar)
  const model = controls.getByRole('button', { name: modelId + ', Fixture' })
  const effort = controls.getByRole('button', { name: 'Effort: X-High' })
  const tools = controls.getByRole('button', { name: 'Open composer tools' })

  // jsdom resolves the shared style rules but does not lay out the row.
  // Check the actual two callers so a fixed-width wrapper cannot creep back in.
  expect(getComputedStyle(toolbar).flexWrap).toBe('wrap')
  expect(getComputedStyle(controls.getByTestId(toolbarId + '-trailing')).display).toBe('contents')
  expect(getComputedStyle(controls.getByTestId('model-selector-shell')).flexGrow).toBe('1')
  expect(model.querySelector('span')).toHaveClass('truncate')
  expect(effort).toBeEnabled()
  expect(controls.getByRole('button', { name: 'Run' })).toBeInTheDocument()

  fireEvent.click(tools)
  expect(await screen.findByRole('option', { name: /Add files or photos/ })).toBeVisible()
  fireEvent.keyDown(tools, { key: 'Escape' })
  expect(tools).toHaveFocus()
  fireEvent.click(tools)
  const addFiles = await screen.findByRole('option', { name: /Add files or photos/ })
  await act(async () => { fireEvent.click(addFiles) })
  expect(openFiles).toHaveBeenCalledOnce()

  fireEvent.click(model)
  fireEvent.keyDown(await screen.findByRole('combobox'), { key: 'Escape' })
  expect(model).toHaveFocus()

  await act(async () => { fireEvent.click(effort) })
  expect(await screen.findByRole('slider', { name: 'Effort' })).toBeVisible()
})
