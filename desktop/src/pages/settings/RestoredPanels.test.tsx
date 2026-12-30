import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { settingsApi } from '@/api/settings'
import { DataSettings } from './DataSettings'
import { RuntimeBehaviorSettings } from './RuntimeBehaviorSettings'
import { NetworkSettings } from './NetworkSettings'
import { GeneralSettings } from './GeneralSettings'
import { RuntimeSettings } from './RuntimeSettings'
import { useSettingsStore } from '../../stores/settingsStore'
import { WEB_SEARCH_MODE_VALUES, WEB_SEARCH_MODE_LABEL_KEYS, isValidHttpProxyUrl } from './shared'
import { translate } from '@/i18n'
import { LOCALE_STORAGE_KEY } from '@/i18n/locale'
import { getDesktopHost } from '@/lib/desktopHost'
import { useSessionStore } from '@/stores/sessionStore'
import { useOpenTargetStore } from '@/stores/openTargetStore'

vi.mock('@/lib/desktopRuntime', () => ({ isDesktopRuntime: () => true }))

// The Runtime cards poll host status on mount. browserHost's implementation
// reaches fetch() with an AbortSignal jsdom rejects, so stub those two calls
// while keeping every other host method from the real browser fallback.
vi.mock('@/lib/desktopHost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/desktopHost')>()
  const base = actual.getDesktopHost()
  // A stable host object: RuntimeSettings' refresh callbacks depend on [host],
  // so returning a fresh object on every call would loop its mount effects.
  const stableHost = {
    ...base,
    isDesktop: true,
    runtime: {
      ...base.runtime,
      getClaudeCode: vi.fn().mockResolvedValue({ defaultRuntimeId: 'bundled', hasInstalledRuntime: true }),
      setClaudeCode: vi.fn().mockResolvedValue({ defaultRuntimeId: 'installed', hasInstalledRuntime: true }),
    },
    runtimeDiscovery: {
      ...base.runtimeDiscovery,
      list: vi.fn().mockResolvedValue({ installations: [] }),
      antigravity: vi.fn(),
    },
    deepSeekHarness: {
      ...base.deepSeekHarness,
      getStatus: vi.fn().mockResolvedValue({
        state: 'unavailable', version: null, url: null, error: null, nodeVersion: null, nodeSource: null,
      }),
    },
  }
  return {
    ...actual,
    getDesktopHost: () => stableHost,
  }
})

beforeEach(() => {
  // RuntimeBehaviorSettings loads output styles on mount via this store
  // action. Stub it so the mount effect never reaches fetch() in jsdom,
  // whose undici rejects the helper's AbortSignal.
  useSettingsStore.setState({
    locale: 'en',
    fetchOutputStyles: vi.fn().mockResolvedValue(undefined),
  })
})

afterEach(() => {
  cleanup()
})

describe('shared WebSearch / proxy logic', () => {
  it('offers all six modes including DeepSeek from one shared list', () => {
    expect(WEB_SEARCH_MODE_VALUES).toEqual([
      'auto', 'tavily', 'brave', 'deepseek', 'anthropic', 'disabled',
    ])
    expect(WEB_SEARCH_MODE_LABEL_KEYS.deepseek).toBe('settings.general.webSearch.mode.deepseek')
  })

  it('accepts an authenticated proxy only when credentials are allowed', () => {
    const authenticated = 'http://user:password@127.0.0.1:7890'
    expect(isValidHttpProxyUrl(authenticated, true)).toBe(true)
    expect(isValidHttpProxyUrl(authenticated)).toBe(false)
  })
})

describe('settings form controls', () => {
  beforeEach(() => {
    const initial = useSettingsStore.getState()
    return () => {
      cleanup()
      useSettingsStore.setState(initial)
    }
  })

  it('exposes the selected WebSearch button and keeps draft changes local to Network', () => {
    useSettingsStore.setState({ webSearch: {} })
    render(<NetworkSettings />)
    const group = within(screen.getByRole('group', { name: 'WebSearch' }))
    expect(group.getAllByRole('button').map(button => button.textContent)).toEqual([
      'Auto', 'Tavily', 'Brave', 'DeepSeek', 'Model native', 'Off',
    ])
    const auto = group.getByRole('button', { name: 'Auto' })
    const brave = group.getByRole('button', { name: 'Brave' })
    expect(auto).toHaveAttribute('aria-pressed', 'true')
    expect(brave).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(brave)
    expect(auto).toHaveAttribute('aria-pressed', 'false')
    expect(brave).toHaveAttribute('aria-pressed', 'true')
    expect(useSettingsStore.getState().webSearch).toEqual({})
  })

  it.each([
    ['General', GeneralSettings],
    ['Network', NetworkSettings],
  ] as const)('links manual proxy errors and restores the hint in %s', (_, Panel) => {
    const initialTargets = useOpenTargetStore.getState()
    useOpenTargetStore.setState({ ensureTargets: async () => {} })
    useSettingsStore.setState({
      network: { aiRequestTimeoutMs: 60000, proxy: { mode: 'manual', url: '' } },
      fetchAppMode: async () => {},
    })
    try {
      render(<Panel />)
      const input = screen.getByLabelText(translate('en', 'settings.general.networkProxyUrl'))
      expect(input).toBeInvalid()
      expect(input).toHaveAccessibleDescription('Enter a proxy URL.')
      expect(screen.getByRole('alert')).toHaveTextContent('Enter a proxy URL.')
      fireEvent.change(input, { target: { value: 'invalid' } })
      expect(input).toHaveAccessibleDescription('Enter an HTTP or HTTPS proxy URL.')
      fireEvent.change(input, { target: { value: 'http://127.0.0.1:7890' } })
      expect(input).toBeValid()
      expect(input).toHaveAccessibleDescription(translate('en', 'settings.general.networkProxyUrlHint'))
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      cleanup()
      useOpenTargetStore.setState(initialTargets)
    }
  })

  it('names the portalled response language list after its trigger', () => {
    const initialTargets = useOpenTargetStore.getState()
    useSettingsStore.setState({ fetchAppMode: async () => {} })
    useOpenTargetStore.setState({ ensureTargets: async () => {} })
    try {
      const { container } = render(<GeneralSettings />)
      const trigger = screen.getByRole('button', { name: 'Response Language' })
      fireEvent.click(trigger)
      const list = screen.getByRole('listbox', { name: 'Response Language' })
      expect(container).not.toContainElement(list)
      expect(trigger).toHaveAttribute('aria-controls', list.id)
    } finally {
      cleanup()
      useOpenTargetStore.setState(initialTargets)
    }
  })

  it('keeps Ctrl+End from saving a different language in General settings', () => {
    const initialTargets = useOpenTargetStore.getState()
    const initialLang = document.documentElement.lang
    const storedLocale = localStorage.getItem(LOCALE_STORAGE_KEY)
    const saveLocale = vi.spyOn(getDesktopHost().app, 'setLocalePreference').mockResolvedValue(undefined)
    useSettingsStore.setState({ locale: 'zh', fetchAppMode: vi.fn().mockResolvedValue(undefined) })
    useOpenTargetStore.setState({ ensureTargets: vi.fn().mockResolvedValue(undefined) })
    try {
      render(<GeneralSettings />)
      const chinese = screen.getByRole('radio', { name: '简体中文' })
      chinese.focus()
      expect(fireEvent.keyDown(chinese, { key: 'End', ctrlKey: true })).toBe(true)
      expect(chinese).toHaveFocus()
      expect(chinese).toBeChecked()
      expect(useSettingsStore.getState().locale).toBe('zh')
      expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe(storedLocale)
      expect(saveLocale).not.toHaveBeenCalled()

      fireEvent.keyDown(chinese, { key: 'End' })
      expect(screen.getByRole('radio', { name: '한국어' })).toBeChecked()
      expect(saveLocale).toHaveBeenCalledExactlyOnceWith('kr')
    } finally {
      cleanup()
      saveLocale.mockRestore()
      useOpenTargetStore.setState(initialTargets)
      document.documentElement.lang = initialLang
      if (storedLocale === null) localStorage.removeItem(LOCALE_STORAGE_KEY)
      else localStorage.setItem(LOCALE_STORAGE_KEY, storedLocale)
    }
  })

  it.each(['zh', 'en'] as const)('keeps %s timeout feedback below the entire stepper', (locale) => {
    useSettingsStore.setState({ locale })
    render(<NetworkSettings />)
    const timeout = screen.getByRole('spinbutton', { name: translate(locale, 'settings.general.networkTimeout') })
    const decrease = screen.getByRole('button', { name: translate(locale, 'settings.general.networkTimeoutDecrease') })
    const increase = screen.getByRole('button', { name: translate(locale, 'settings.general.networkTimeoutIncrease') })
    const hint = translate(locale, 'settings.general.networkTimeoutHint')
    expect(timeout).toHaveAccessibleDescription(hint)
    const row = screen.getByText(hint).previousElementSibling
    expect(row).toHaveClass('flex-wrap')
    expect(row).toContainElement(timeout)
    expect(row).toContainElement(decrease)
    expect(row).toContainElement(increase)
    expect(row).toContainElement(screen.getByText(translate(locale, 'settings.general.networkTimeoutUnit')))
    fireEvent.change(timeout, { target: { value: '29' } })
    const error = screen.getByRole('alert')
    expect(error.previousElementSibling).toBe(row)
    expect(timeout).toHaveAccessibleDescription(error.textContent!)
    fireEvent.change(timeout, { target: { value: '60' } })
    fireEvent.click(decrease)
    expect(timeout).toHaveValue(30)
    expect(timeout).toHaveAccessibleDescription(hint)
  })

  it('restores the timeout hint and steps in seconds after invalid input', () => {
    render(<NetworkSettings />)
    const timeout = screen.getByRole('spinbutton', { name: 'AI request timeout' })
    expect(timeout).toHaveAttribute('min', '30')
    fireEvent.change(timeout, { target: { value: '' } })
    expect(timeout).toHaveAttribute('aria-invalid', 'true')
    expect(timeout).toHaveAccessibleDescription('Enter a timeout.')
    fireEvent.change(timeout, { target: { value: '60' } })
    fireEvent.click(screen.getByRole('button', { name: 'Increase by 30 seconds' }))
    expect(timeout).toHaveValue(90)
    expect(timeout).not.toHaveAttribute('aria-invalid')
    expect(timeout).toHaveAccessibleDescription()
    expect(screen.queryByText('Enter a timeout.')).not.toBeInTheDocument()
  })

  it.each(['zh', 'en'] as const)('keeps %s retention feedback below the controls', (locale) => {
    useSettingsStore.setState({ locale, cleanupPeriodDays: 30, fetchAppMode: vi.fn().mockResolvedValue(undefined) })
    render(<DataSettings />)
    const days = screen.getByRole('spinbutton', { name: translate(locale, 'settings.general.sessionRetentionLabel') })
    const save = screen.getByRole('button', { name: translate(locale, 'settings.general.sessionRetentionSave') })
    const hint = translate(locale, 'settings.general.sessionRetentionHint')
    const row = screen.getByText(hint).previousElementSibling
    expect(row).toHaveClass('flex-wrap')
    expect(row).toContainElement(days)
    expect(row).toContainElement(save)
    expect(days).toHaveAccessibleDescription(hint)
    fireEvent.change(days, { target: { value: '' } })
    expect(days).toHaveAccessibleDescription(translate(locale, 'settings.general.sessionRetentionRequired'))
    expect(screen.getByRole('alert').previousElementSibling).toBe(row)
  })

  it('blocks empty retention and allows zero days', () => {
    useSettingsStore.setState({ cleanupPeriodDays: 30, fetchAppMode: vi.fn().mockResolvedValue(undefined) })
    render(<DataSettings />)
    const days = screen.getByRole('spinbutton', { name: 'Keep session history for' })
    const save = screen.getByRole('button', { name: 'Save' })
    fireEvent.change(days, { target: { value: '' } })
    expect(days).toHaveAccessibleDescription('Enter a number of days.')
    expect(save).toBeDisabled()
    fireEvent.change(days, { target: { value: '0' } })
    expect(days).toHaveValue(0)
    expect(days).not.toHaveAttribute('aria-invalid')
    expect(save).toBeEnabled()
  })

  it('keeps custom word line breaks while saving distinct trimmed terms', async () => {
    const user = userEvent.setup()
    const localRedaction = { enabled: true, personalInfo: false, customWords: [] }
    useSettingsStore.setState({ localRedaction, fetchAppMode: async () => {} })
    const update = vi.spyOn(settingsApi, 'updateUser').mockResolvedValue({ ok: true })
    try {
      render(<DataSettings />)
      const words = screen.getByRole('textbox', { name: 'Custom words' })
      await user.type(words, 'alpha{Enter}beta')
      expect(words).toHaveValue('alpha\nbeta')
      await user.type(words, '{Enter}  alpha  {Enter}{Enter}')
      expect(words).toHaveValue('alpha\nbeta\n  alpha  \n\n')
      await user.tab()
      expect(words).toHaveValue('alpha\nbeta')
      expect(update).toHaveBeenLastCalledWith({ localRedaction: { ...localRedaction, customWords: ['alpha', 'beta'] } })
    } finally {
      update.mockRestore()
    }
  })

  it('retains failed custom words for correction and clears obsolete errors on newer edits', async () => {
    const localRedaction = { enabled: true, personalInfo: true, customWords: ['saved'] }
    useSettingsStore.setState({ localRedaction, fetchAppMode: async () => {} })
    const delayed = Promise.withResolvers<{ ok: true }>()
    const update = vi.spyOn(settingsApi, 'updateUser')
      .mockRejectedValueOnce(new Error('save failed'))
      .mockResolvedValueOnce({ ok: true })
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValue({ ok: true })
    try {
      render(<DataSettings />)
      const words = screen.getByRole('textbox', { name: 'Custom words' })
      fireEvent.change(words, { target: { value: 'alpha\n' } })
      expect(await screen.findByRole('alert')).toHaveTextContent('save failed')
      fireEvent.blur(words)
      expect(words).toHaveValue('alpha\n')
      expect(words).toHaveAccessibleDescription('save failed')
      expect(useSettingsStore.getState().localRedaction).toEqual(localRedaction)
      await act(async () => { fireEvent.click(screen.getByRole('switch', { name: 'Include personal information' })) })
      expect(words).toHaveAccessibleDescription('save failed')
      expect(update).toHaveBeenLastCalledWith({ localRedaction: { ...localRedaction, personalInfo: false } })
      fireEvent.change(words, { target: { value: 'alpha\nb' } })
      fireEvent.change(words, { target: { value: 'alpha\nbeta' } })
      await act(async () => delayed.reject(new Error('superseded')))
      expect(screen.queryByRole('alert')).toBeNull()
      expect(update).toHaveBeenLastCalledWith({ localRedaction: { enabled: true, personalInfo: false, customWords: ['alpha', 'beta'] } })
    } finally {
      update.mockRestore()
    }
  })

  it('links the preflight hint and toggles skipping from the label', () => {
    const setSkipWebFetchPreflight = vi.fn()
    useSettingsStore.setState({ skipWebFetchPreflight: false, setSkipWebFetchPreflight })
    render(<NetworkSettings />)
    const name = 'Skip WebFetch domain preflight'
    const box = screen.getByRole('checkbox', { name })
    expect(box).toHaveAccessibleDescription(/restore the upstream safety preflight/)
    fireEvent.click(screen.getByText(name))
    expect(setSkipWebFetchPreflight).toHaveBeenCalledWith(true)
  })

  it('keeps the thinking hint clickable and separate from the checkbox name', () => {
    const setThinkingEnabled = vi.fn()
    useSettingsStore.setState({ thinkingEnabled: true, setThinkingEnabled })
    render(<RuntimeBehaviorSettings />)
    const box = screen.getByRole('checkbox', { name: 'Enable thinking mode' })
    expect(box).toBeChecked()
    expect(box).toHaveAccessibleDescription(/--thinking disabled/)
    fireEvent.click(screen.getByText(/--thinking disabled/))
    expect(setThinkingEnabled).toHaveBeenCalledWith(false)
  })
})

describe('restored Network panel', () => {
  it('renders the DeepSeek search mode and its API key field', () => {
    render(<NetworkSettings />)

    expect(screen.getByRole('button', { name: 'DeepSeek' })).toBeInTheDocument()
    expect(document.querySelector('#web-search-deepseek-key')).toBeInTheDocument()
  })

  it('lets an authenticated proxy URL pass validation (credentials allowed)', async () => {
    useSettingsStore.setState((state) => ({
      network: {
        ...state.network,
        proxy: { ...state.network.proxy, mode: 'manual', url: '' },
      },
    }))
    render(<NetworkSettings />)

    const proxyInput = document.querySelector('#network-proxy-url') as HTMLInputElement
    expect(proxyInput).toBeTruthy()
    fireEvent.change(proxyInput, { target: { value: 'http://user:password@127.0.0.1:7890' } })

    // The invalid-URL message only disappears when the credentials-aware
    // validator (allowCredentials = true) accepts the URL.
    await waitFor(() => {
      expect(screen.queryByText('Enter an HTTP or HTTPS proxy URL.')).not.toBeInTheDocument()
    })
  })
})

describe('shared General and Network settings', () => {
  it('reads settings saved from Network in General and vice versa', async () => {
    const initial = useSettingsStore.getState()
    const initialTargets = useOpenTargetStore.getState()
    const setNetwork = vi.fn(async (network: Parameters<typeof initial.setNetwork>[0]) => { useSettingsStore.setState({ network }) })
    const setWebSearch = vi.fn(async (webSearch: Parameters<typeof initial.setWebSearch>[0]) => { useSettingsStore.setState({ webSearch }) })
    useSettingsStore.setState({
      network: { aiRequestTimeoutMs: 120000, proxy: { mode: 'manual', url: 'http://127.0.0.1:8000' } },
      webSearch: { mode: 'auto', tavilyApiKey: '', braveApiKey: '', deepseekApiKey: '' },
      setNetwork,
      setWebSearch,
      fetchAppMode: vi.fn().mockResolvedValue(undefined),
    })
    useOpenTargetStore.setState({ ensureTargets: vi.fn().mockResolvedValue(undefined) })
    try {
      const view = render(<NetworkSettings />)
      fireEvent.change(document.querySelector('#network-proxy-url')!, { target: { value: 'http://127.0.0.1:9000' } })
      fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]!)
      await waitFor(() => expect(setNetwork).toHaveBeenCalled())
      fireEvent.click(screen.getByRole('button', { name: 'DeepSeek' }))
      fireEvent.change(document.querySelector('#web-search-deepseek-key')!, { target: { value: 'fake-network-key' } })
      fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[1]!)
      await waitFor(() => expect(setWebSearch).toHaveBeenCalled())
      view.unmount()

      const general = render(<GeneralSettings />)
      expect(document.querySelector('#network-proxy-url')).toHaveValue('http://127.0.0.1:9000')
      expect(document.querySelector('#web-search-deepseek-key')).toHaveValue('fake-network-key')
      expect(screen.getByRole('radio', { name: 'DeepSeek' })).toBeChecked()
      fireEvent.change(document.querySelector('#network-proxy-url')!, { target: { value: 'http://127.0.0.1:9100' } })
      const networkSection = screen.getByRole('heading', { name: 'Network' }).closest('section')!
      fireEvent.click(within(networkSection).getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(useSettingsStore.getState().network.proxy.url).toBe('http://127.0.0.1:9100'))
      fireEvent.change(document.querySelector('#web-search-deepseek-key')!, { target: { value: 'fake-general-key' } })
      const searchSection = document.querySelector('#web-search-deepseek-key')!.closest('section')!
      fireEvent.click(within(searchSection).getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(useSettingsStore.getState().webSearch.deepseekApiKey).toBe('fake-general-key'))
      general.unmount()
      render(<NetworkSettings />)
      expect(document.querySelector('#network-proxy-url')).toHaveValue('http://127.0.0.1:9100')
      expect(document.querySelector('#web-search-deepseek-key')).toHaveValue('fake-general-key')
    } finally {
      cleanup()
      useSettingsStore.setState(initial)
      useOpenTargetStore.setState(initialTargets)
    }
  })
})

describe('restored Runtime panel', () => {
  it('keeps the verified CLI version when a previous WSL check finishes late', async () => {
    const discovery = getDesktopHost().runtimeDiscovery
    const installed = { productId: 'antigravity', source: 'current-system', status: 'available', version: '1.5.9' } as const
    const wsl = { ...installed, source: 'wsl', distribution: 'Ubuntu' } as const
    const old = { installations: [installed, wsl] }
    let finish!: (value: typeof old) => void
    vi.mocked(discovery.list).mockResolvedValueOnce({ installations: [installed] })
      .mockReturnValueOnce(new Promise<typeof old>(resolve => { finish = resolve }))
      .mockResolvedValueOnce({ installations: [{ ...installed, version: '1.5.20' }, wsl] })
    vi.mocked(discovery.antigravity).mockResolvedValueOnce({ state: 'available', version: '1.5.20' })
      .mockResolvedValueOnce({ state: 'updated', version: '1.5.20' })
    render(<RuntimeSettings />)
    fireEvent.click(await screen.findByRole('button', { name: 'Check for CLI updates' }))
    const update = await screen.findByRole('button', { name: 'Update to 1.5.20' })
    fireEvent.click(screen.getByRole('button', { name: 'Check WSL' }))
    fireEvent.click(update)
    await screen.findByText('Updated to 1.5.20.')
    await act(async () => finish(old))
    const local = screen.getByRole('button', { name: 'Check account' }).closest('li')!
    expect(local).not.toHaveTextContent('1.5.9')
    expect(discovery.list).toHaveBeenLastCalledWith({ includeWsl: true })
  })

  it('identifies Antigravity separately from its WSL distribution', async () => {
    vi.mocked(getDesktopHost().runtimeDiscovery.list).mockResolvedValueOnce({ installations: [
      { productId: 'antigravity', source: 'wsl', distribution: 'Ubuntu', status: 'available', version: '1.5.20' },
    ] })
    render(<RuntimeSettings />)
    const row = (await screen.findByText('Antigravity CLI')).closest('li')!
    expect(row).toHaveTextContent('WSL · Ubuntu')
    expect(within(row).queryByRole('button')).toBeNull()
  })

  it('changes only the default runtime without replaying or replacing the active session', async () => {
    const sessionsBefore = useSessionStore.getState()
    const fetch = vi.spyOn(globalThis, 'fetch')
    try {
      render(<RuntimeSettings />)
      await waitFor(() => expect(getDesktopHost().runtime.getClaudeCode).toHaveBeenCalled())
      fireEvent.click(screen.getByRole('button', { name: 'CLI runtime' }))
      fireEvent.click(screen.getByRole('option', { name: 'External Agent on this computer' }))
      await waitFor(() => expect(getDesktopHost().runtime.setClaudeCode).toHaveBeenCalledWith('installed'))
      expect(useSessionStore.getState().activeSessionId).toBe(sessionsBefore.activeSessionId)
      expect(useSessionStore.getState().sessions).toBe(sessionsBefore.sessions)
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      fetch.mockRestore()
    }
  })

  it('names the bundled runtime once in the discovery row', async () => {
    vi.mocked(getDesktopHost().runtimeDiscovery.list).mockResolvedValueOnce({ installations: [
      { productId: 'echoflow-agent', source: 'bundled', status: 'available', version: '1.0.0' },
    ] })
    render(<RuntimeSettings />)
    const row = (await screen.findByText('Built-in · Found · 1.0.0')).closest('li')
    expect(row).toHaveTextContent('EchoFlow AgentMates')
    expect(row?.textContent?.match(/EchoFlow AgentMates/g)).toHaveLength(1)
  })

  it('mounts the behaviour, discovery, EchoFlow AgentMates and DeepSeek harness cards', async () => {
    render(<RuntimeSettings />)

    await waitFor(() => {
      expect(screen.getAllByText('Runtime management').length).toBeGreaterThan(0)
      expect(screen.getAllByText('Output Style').length).toBeGreaterThan(0)
      expect(screen.getAllByText('Installed runtimes').length).toBeGreaterThan(0)
      expect(screen.getAllByText('EchoFlow AgentMates runtime').length).toBeGreaterThan(0)
      expect(screen.getAllByText('DeepSeek Harness').length).toBeGreaterThan(0)
      expect(screen.getByRole('button', { name: 'CLI runtime' })).toBeInTheDocument()
      for (const title of ['Ultracode', 'Agent Teams', 'Automatic question answers', 'Auto-dream']) {
        expect(screen.getByText(title)).toBeInTheDocument()
      }
    })
  })
})
