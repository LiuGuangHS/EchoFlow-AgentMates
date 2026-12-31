import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'

import { adaptersApi } from '../api/adapters'
import { endConnection } from '@/api/connectionLifetime'
import { api } from '../api/client'
import { browserHost } from '@/lib/desktopHost/browserHost'
import { AdapterSettings } from './AdapterSettings'
import { useAdapterStore } from '../stores/adapterStore'
import { useSettingsStore } from '../stores/settingsStore'
import type { AdapterFileConfig } from '../types/adapter'

const FEISHU_CREATE_BOT_URL = 'https://open.feishu.cn/page/openclaw?form=multiAgent'
const IM_CONFIG_DOCS_URL = 'https://agentmates.echoflow.cn/im/'

function renderAdapterSettings(
  config: AdapterFileConfig,
  overrides: Partial<ReturnType<typeof useAdapterStore.getState>> = {},
) {
  useSettingsStore.setState({ locale: 'en' })
  useAdapterStore.setState({
    config,
    isLoading: false,
    fetchConfig: vi.fn(async () => {}),
    updateConfig: vi.fn(async () => {}),
    startWhatsAppLogin: vi.fn(async () => ({ message: 'ok', sessionKey: 'whatsapp-session' })),
    pollWhatsAppLogin: vi.fn(async () => ({ connected: false })),
    unbindWechatAccount: vi.fn(async () => {}),
    unbindWhatsAppAccount: vi.fn(async () => {}),
    unbindDingtalkBot: vi.fn(async () => {}),
    removePairedUser: vi.fn(async () => {}),
    beginDingtalkRegistration: vi.fn(async () => ({
      deviceCode: 'device-code',
      verificationUriComplete: 'https://example.com/auth',
      intervalSeconds: 1,
      expiresInSeconds: 60,
    })),
    pollDingtalkRegistration: vi.fn(async () => ({ status: 'PENDING' })),
    // The scan-to-bind flows and the Slack manifest all reach the server, so
    // every one of them is stubbed by default; a test that cares overrides it.
    beginFeishuRegistration: vi.fn(async () => ({
      sessionKey: 'feishu-session',
      verificationUri: 'https://open.feishu.cn/page/launcher',
      expiresInSeconds: 600,
      // The hook polls at whatever cadence the server reports, so a short one
      // keeps these tests inside a normal waitFor window.
      intervalSeconds: 0.02,
      message: 'scan me',
      qrDataUrl: 'data:image/png;base64,feishu',
    })),
    pollFeishuRegistration: vi.fn(async () => ({ status: 'waiting' })),
    cancelFeishuRegistration: vi.fn(async () => {}),
    unbindFeishuApp: vi.fn(async () => {}),
    startWecomLogin: vi.fn(async () => ({
      sessionKey: 'wecom-session',
      verificationUrl: 'https://work.weixin.qq.com/ai/qc/confirm',
      pollIntervalMs: 20,
      message: 'scan me',
      qrDataUrl: 'data:image/png;base64,wecom',
    })),
    pollWecomLogin: vi.fn(async () => ({ connected: false, status: 'waiting' })),
    unbindWecomBot: vi.fn(async () => {}),
    startQqLogin: vi.fn(async () => ({
      sessionKey: 'qq-session',
      verificationUrl: 'https://qq.example/scan',
      pollIntervalMs: 20,
      message: 'scan me',
      qrDataUrl: 'data:image/png;base64,qq',
    })),
    pollQqLogin: vi.fn(async () => ({ connected: false, status: 'waiting' })),
    unbindQqBot: vi.fn(async () => {}),
    getSlackManifest: vi.fn(async () => ({
      manifest: '{\n  "settings": {\n    "socket_mode_enabled": true\n  }\n}',
      createAppUrl: 'https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D',
    })),
    unbindSlackApp: vi.fn(async () => {}),
    ...overrides,
  } as Partial<ReturnType<typeof useAdapterStore.getState>>)

  return render(<AdapterSettings />)
}

afterEach(() => {
  cleanup()
  useAdapterStore.setState(useAdapterStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
})

describe('AdapterSettings IM setup entry', () => {
  it('wraps the eight platform tabs in a narrow pane and reaches the last one by keyboard', async () => {
    renderAdapterSettings({})
    const tabs = screen.getByRole('tablist', { name: 'IM adapter' })
    expect(within(tabs).getAllByRole('tab')).toHaveLength(8)
    expect(tabs).toHaveClass('flex-wrap', 'max-w-full')
    const first = within(tabs).getByRole('tab', { name: 'Telegram' })
    const telegram = screen.getByRole('tabpanel', { name: 'Telegram' })
    expect(telegram).toContainElement(screen.getByLabelText('Bot Token'))
    expect(telegram).toHaveAttribute('aria-labelledby', first.id)
    expect(first).toHaveAttribute('aria-controls', telegram.id)
    first.focus()
    await act(async () => { fireEvent.keyDown(first, { key: 'End' }) })
    expect(within(tabs).getByRole('tab', { name: 'Slack', selected: true })).toHaveFocus()
    expect(screen.getByLabelText('App-Level Token')).toBeVisible()
    const last = within(tabs).getByRole('tab', { name: 'Slack' })
    const slack = screen.getByRole('tabpanel', { name: 'Slack' })
    expect(slack).toContainElement(screen.getByLabelText('App-Level Token'))
    expect(slack).toHaveAttribute('aria-labelledby', last.id)
    expect(last).toHaveAttribute('aria-controls', slack.id)
    for (const tab of within(tabs).getAllByRole('tab', { selected: false })) {
      expect(tab).not.toHaveAttribute('aria-controls')
    }
    fireEvent.keyDown(last, { key: 'Home' })
    expect(first).toHaveFocus()
    expect(screen.getByRole('tabpanel', { name: 'Telegram' })).toContainElement(screen.getByLabelText('Bot Token'))
  })

  it('shows Telegram first by default and links to the unified documentation URL', () => {
    renderAdapterSettings({})

    const tabs = screen.getAllByRole('tab').map((tab) => tab.textContent)
    expect(tabs).toEqual([
      'Telegram',
      'Feishu',
      'WeChat',
      'DingTalk',
      'WhatsApp',
      'WeCom',
      'QQ',
      'Slack',
    ])
    expect(screen.getByRole('tab', { name: 'Telegram' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByLabelText('Bot Token')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'documentation link' })).toHaveAttribute(
      'href',
      IM_CONFIG_DOCS_URL,
    )
  })

  it('only links the mounted form as each platform replaces the previous one', async () => {
    renderAdapterSettings({})
    const tabs = screen.getAllByRole('tab')
    for (const tab of tabs) {
      await act(async () => { fireEvent.click(tab) })
      const panel = screen.getByRole('tabpanel')
      expect(panel).not.toBeEmptyDOMElement()
      expect(panel).toHaveAttribute('aria-labelledby', tab.id)
      expect(document.getElementById(tab.getAttribute('aria-controls')!)).toBe(panel)
      expect(tabs.filter(item => item.hasAttribute('aria-controls'))).toEqual([tab])
    }
  })
})

// #1191: the access boundary is its own setting, separate from the default
// project, and it round-trips through the config patch.
describe('AdapterSettings allowed project roots', () => {
  it('explains the default when no roots are configured', () => {
    renderAdapterSettings({})

    expect(screen.getByText('Allowed project directories')).toBeInTheDocument()
    expect(
      screen.getByText('Default: your home directory (plus the default project, if it is outside home).'),
    ).toBeInTheDocument()
  })

  it('lists configured roots and saves them after removing one', async () => {
    const updateConfig = vi.fn(async (_patch: Partial<AdapterFileConfig>) => {})
    renderAdapterSettings(
      { allowedProjectRoots: ['/Users/me/work', '/Users/me/side'] },
      { updateConfig },
    )

    expect(screen.getByText('/Users/me/work')).toBeInTheDocument()
    expect(screen.getByText('/Users/me/side')).toBeInTheDocument()

    const sideRow = screen.getByText('/Users/me/side').closest('li')!
    fireEvent.click(within(sideRow).getByRole('button', { name: 'Remove' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(updateConfig).toHaveBeenCalledTimes(1)
    })
    expect(updateConfig.mock.calls[0]![0]).toMatchObject({
      allowedProjectRoots: ['/Users/me/work'],
    })
  })

  describe('the "Saved" label', () => {
    // Only the timers this page uses are faked: waitFor and the store promises
    // keep running, so a save is flushed with `act` instead.
    async function saveAndFlush() {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await act(async () => {})
    }

    afterEach(() => {
      vi.useRealTimers()
    })

    it('goes back to "Save" after two seconds', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      renderAdapterSettings({ allowedProjectRoots: ['/Users/me/work'] })

      await saveAndFlush()
      expect(screen.getByRole('button', { name: 'Saved' })).toBeInTheDocument()

      act(() => {
        vi.advanceTimersByTime(2000)
      })
      expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
    })

    // The reset used to be a bare setTimeout, so leaving Settings within the
    // two seconds (or a test ending) let it fire into a torn-down tree and
    // fail the whole run with "window is not defined".
    it('leaves no timer behind once the page is closed', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const { unmount } = renderAdapterSettings({ allowedProjectRoots: ['/Users/me/work'] })

      await saveAndFlush()
      expect(vi.getTimerCount()).toBe(1)

      unmount()

      expect(vi.getTimerCount()).toBe(0)
    })
  })

  // A platform-level list replaces the global one, so a save here would silently
  // not apply to that platform.
  it('warns when a platform overrides the global roots', () => {
    renderAdapterSettings({
      allowedProjectRoots: ['/Users/me/work'],
      whatsapp: { allowedProjectRoots: ['/Users/me/work/sandbox'] },
    })

    expect(
      screen.getByText(
        'Overridden for WhatsApp by a per-platform setting in adapters.json — changes here do not affect WhatsApp.',
      ),
    ).toBeInTheDocument()
  })

  it('shows no override warning when only the global roots are set', () => {
    renderAdapterSettings({ allowedProjectRoots: ['/Users/me/work'] })

    expect(screen.queryByText(/per-platform setting/)).not.toBeInTheDocument()
  })

  it('keeps the default when nothing is configured instead of pinning the default project', async () => {
    const updateConfig = vi.fn(async (_patch: Partial<AdapterFileConfig>) => {})
    renderAdapterSettings({ defaultProjectDir: '/Users/me/work/my-app' }, { updateConfig })

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(updateConfig).toHaveBeenCalledTimes(1)
    })
    const patch = updateConfig.mock.calls[0]![0]
    expect(patch.defaultProjectDir).toBe('/Users/me/work/my-app')
    expect(patch.allowedProjectRoots).toEqual([])
  })
})

describe('AdapterSettings Feishu onboarding', () => {
  it('shows the documented one-click Feishu bot link before credentials are configured', () => {
    renderAdapterSettings({})
    fireEvent.click(screen.getByRole('tab', { name: 'Feishu' }))

    expect(screen.getByText('Need a Feishu bot?')).toBeInTheDocument()
    expect(screen.getByText(/OpenClaw template/)).toBeInTheDocument()
    expect(screen.getByText('1. Create the bot from the template.')).toBeInTheDocument()
    expect(screen.getByText('2. Copy its App ID and App Secret, then fill them in here.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /create feishu bot/i })).toHaveAttribute(
      'href',
      FEISHU_CREATE_BOT_URL,
    )
  })

  it('hides the one-click Feishu bot prompt once saved credentials exist', () => {
    renderAdapterSettings({
      feishu: {
        appId: 'cli_existing',
        appSecret: '****cret',
      },
    })
    fireEvent.click(screen.getByRole('tab', { name: 'Feishu' }))

    expect(screen.queryByRole('link', { name: /create feishu bot/i })).not.toBeInTheDocument()
    expect(screen.queryByText('Need a Feishu bot?')).not.toBeInTheDocument()
  })
})

describe('AdapterSettings config saving', () => {
  it('sends only edited fields to the adapter API so an older panel cannot revert a newer binding', async () => {
    const put = vi.spyOn(api, 'put').mockResolvedValue({ telegram: { allowedUsers: [17] } })
    try {
      renderAdapterSettings({
        telegram: { botToken: '****oken', allowedUsers: [17, 29] },
        feishu: { appId: 'old-app', appSecret: '****cret' },
        allowedProjectRoots: ['/work'],
      }, { updateConfig: useAdapterStore.getInitialState().updateConfig })
      fireEvent.change(screen.getByLabelText('Allowed Users'), { target: { value: '17' } })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
      expect(put).toHaveBeenCalledExactlyOnceWith('/api/adapters', { telegram: { allowedUsers: [17] } })
    } finally { put.mockRestore() }
  })

  it('keeps the previous Telegram list when any entered ID is invalid', async () => {
    const updateConfig = vi.fn(async () => {})
    renderAdapterSettings({ telegram: { allowedUsers: [123] } }, { updateConfig })
    fireEvent.change(screen.getByLabelText('Allowed Users'), { target: { value: '123, typo' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    expect(updateConfig).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('Telegram')
    expect(screen.getByLabelText('Allowed Users')).toHaveValue('123, typo')
  })

  it('discards a revoked Slack credential draft without losing a draft for another platform', async () => {
    const unbindSlackApp = vi.fn(async () => {
      useAdapterStore.setState({ config: { slack: { pairedUsers: [] } } })
    })
    renderAdapterSettings({ slack: { botToken: '****oken', appToken: '****lock' } }, { unbindSlackApp })
    fireEvent.change(screen.getByLabelText('Bot Token'), { target: { value: 'telegram-draft' } })
    fireEvent.click(screen.getByRole('tab', { name: 'Slack' }))
    fireEvent.change(screen.getByLabelText('Bot Token'), { target: { value: 'slack-draft' } })
    fireEvent.click(screen.getByRole('button', { name: /Unbind/ }))
    const dialog = screen.getByRole('dialog')
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: /Unbind/ })) })
    expect(unbindSlackApp).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('Bot Token')).toHaveValue('')
    fireEvent.click(screen.getByRole('tab', { name: 'Telegram' }))
    expect(screen.getByLabelText('Bot Token')).toHaveValue('telegram-draft')
  })

  it('keeps credentials read-only until a failed initial load can be retried', async () => {
    const fetchConfig = vi.fn(async () => {})
    renderAdapterSettings({}, { fetchConfig, hasLoaded: false, error: 'fixture load failed' })
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load')
    const retry = screen.getByRole('button', { name: 'Retry' })
    retry.focus()
    expect(retry).toHaveFocus()
    expect(retry).toHaveAccessibleDescription(/Could not load/)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(fetchConfig).toHaveBeenCalledTimes(2)
    act(() => useAdapterStore.setState({ error: null, hasLoaded: true, config: { telegram: { botToken: '****1234' } } }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(retry).not.toBeInTheDocument()
    expect(screen.getByLabelText('Bot Token')).toHaveValue('****1234')
  })

  it.each([1, null])('unbinds only the pairing shown when the dialog opened (time %s)', async pairedAt => {
    const old = { userId: 'user', ...(pairedAt === null ? {} : { displayName: 'First', pairedAt }) }
    const replacement = { userId: 'user', displayName: 'Replacement', pairedAt: 2 }
    const latest = { wechat: { pairedUsers: [replacement] } }
    const remove = vi.spyOn(adaptersApi, 'removePairedUser').mockResolvedValue(latest)
    try {
      renderAdapterSettings(
        { wechat: { pairedUsers: [old] } },
        { removePairedUser: useAdapterStore.getInitialState().removePairedUser },
      )
      fireEvent.click(screen.getByRole('button', { name: 'Unbind' }))
      const dialog = screen.getByRole('dialog', { name: 'Unbind' })
      act(() => useAdapterStore.setState({ config: latest }))
      await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Unbind' })) })
      expect(remove).toHaveBeenCalledExactlyOnceWith('wechat', 'user', pairedAt)
      expect(screen.getByText('Replacement')).toBeVisible()
    } finally { remove.mockRestore() }
  })

  it('shows legacy pairings and recovers from a refused removal without retrying the new pairing', async () => {
    const remove = vi.fn().mockRejectedValueOnce(new Error('Pairing changed'))
    const fetchConfig = vi.fn(async () => {})
    renderAdapterSettings({ qq: { pairedUsers: [{ userId: 'legacy-user' }] } }, { removePairedUser: remove, fetchConfig })
    const row = screen.getByText('legacy-user').closest('li')!
    expect(row).not.toHaveTextContent('Invalid Date')
    fireEvent.click(within(row).getByRole('button', { name: 'Unbind' }))
    const dialog = screen.getByRole('dialog', { name: 'Unbind' })
    expect(dialog).toHaveTextContent('Allowed Users')
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Unbind' })) })
    expect(remove).toHaveBeenCalledExactlyOnceWith('qq', 'legacy-user', null)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent('Check the latest pairing')
    expect(fetchConfig).toHaveBeenCalledTimes(2)
  })

  it('clears an unsaved WhatsApp allowlist when the same account is bound again', () => {
    const accountJid = '15550000000@s.whatsapp.net'
    renderAdapterSettings({ whatsapp: { accountJid, bindingId: 'first', allowedUsers: ['user-1'] } })
    fireEvent.click(screen.getByRole('tab', { name: 'WhatsApp' }))
    fireEvent.change(screen.getByLabelText('Allowed Users'), { target: { value: 'draft' } })
    act(() => useAdapterStore.setState({
      config: { whatsapp: { accountJid, bindingId: 'replacement', allowedUsers: ['user-2'] } },
    }))
    expect(screen.getByLabelText('Allowed Users')).toHaveValue('user-2')
  })

  it('keeps an edited allowlist through pairing and saves fresh untouched settings', async () => {
    const telegram = { botToken: '****1234', allowedUsers: [101] }
    const updateConfig = vi.fn(async (_patch: Partial<AdapterFileConfig>) => {})
    const generatePairingCode = vi.fn(async () => {
      useAdapterStore.setState({
        config: {
          telegram: { ...telegram, allowedUsers: [101] },
          defaultProjectDir: '/fixture/new',
          allowedProjectRoots: ['/fixture'],
          feishu: { appId: 'fixture', appSecret: '****new1', streamingCard: true },
          pairing: { code: '******', expiresAt: null, createdAt: null },
        },
      })
      return 'ABC234'
    })
    renderAdapterSettings({ telegram }, { generatePairingCode, updateConfig })
    const users = screen.getByLabelText('Allowed Users')
    expect(users).toHaveValue('101')
    fireEvent.change(users, { target: { value: '202' } })
    fireEvent.click(screen.getByRole('button', { name: 'Generate Code' }))
    expect(await screen.findByText('ABC234')).toBeVisible()
    expect(users).toHaveValue('202')
    expect(updateConfig).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    expect(updateConfig).toHaveBeenCalledWith(expect.objectContaining({
      telegram: { botToken: '****1234', allowedUsers: [202] },
      defaultProjectDir: '/fixture/new',
      allowedProjectRoots: ['/fixture'],
      feishu: expect.objectContaining({ appId: 'fixture', appSecret: '****new1', streamingCard: true }),
    }), useAdapterStore.getState().config)
  })

  it('drops only the replaced account edits and clears all local edits on a new connection', () => {
    const telegram = { botToken: '****1234', allowedUsers: [101] }
    renderAdapterSettings({ telegram, feishu: { appId: 'first', appSecret: '****old1' } })
    fireEvent.change(screen.getByLabelText('Allowed Users'), { target: { value: '202' } })
    fireEvent.click(screen.getByRole('tab', { name: 'Feishu' }))
    fireEvent.change(screen.getByLabelText('Allowed Users'), { target: { value: 'old-user' } })
    fireEvent.change(screen.getByLabelText('App Secret'), { target: { value: 'fixture-secret' } })
    act(() => useAdapterStore.setState({
      config: { telegram, feishu: { appId: 'second', appSecret: '****new1', allowedUsers: ['new-user'] } },
    }))
    expect(screen.getByLabelText('Allowed Users')).toHaveValue('new-user')
    expect(screen.getByLabelText('App Secret')).toHaveValue('****new1')
    fireEvent.click(screen.getByRole('tab', { name: 'Telegram' }))
    expect(screen.getByLabelText('Allowed Users')).toHaveValue('202')
    act(() => endConnection())
    expect(screen.getByLabelText('Allowed Users')).toHaveValue('101')
  })

  it('restores saved secret masks without discarding an edit made during save', async () => {
    const pending = pendingResult<void>()
    renderAdapterSettings({ telegram: { allowedUsers: [101] } }, { updateConfig: () => pending.promise })
    fireEvent.change(screen.getByLabelText('Bot Token'), { target: { value: 'fixture-bot-token' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.change(screen.getByLabelText('Allowed Users'), { target: { value: '303' } })
    await act(async () => {
      useAdapterStore.setState({ config: { telegram: { botToken: '****oken', allowedUsers: [101] } } })
      pending.resolve()
    })
    expect(screen.getByLabelText('Bot Token')).toHaveValue('****oken')
    expect(screen.getByLabelText('Allowed Users')).toHaveValue('303')
  })

  it('discards the old connection’s pending pairing and unbind dialog', async () => {
    const pending = pendingResult<string>()
    renderAdapterSettings({ qq: { appId: 'fixture-old' } }, { generatePairingCode: () => pending.promise })
    fireEvent.click(screen.getByRole('button', { name: 'Generate Code' }))
    fireEvent.click(screen.getByRole('tab', { name: 'QQ' }))
    fireEvent.click(screen.getByRole('button', { name: 'Unbind bot account' }))
    expect(screen.getByRole('dialog')).toBeVisible()
    await act(async () => {
      endConnection()
      useAdapterStore.setState({ config: { qq: { appId: 'fixture-new' } } })
      pending.resolve('ABC234')
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByText('ABC234')).toBeNull()
  })

  it('keeps a failed edit for retry and lets a reverted allowlist follow the next refresh', async () => {
    const updateConfig = vi.fn().mockRejectedValueOnce(new Error('Fixture save failed'))
    const telegram = { allowedUsers: [101] }
    renderAdapterSettings({ telegram }, { updateConfig })
    const users = screen.getByLabelText('Allowed Users')
    fireEvent.change(users, { target: { value: '202' } })
    const save = screen.getByRole('button', { name: 'Save' })
    await act(async () => { fireEvent.click(save) })
    expect(save).toHaveAccessibleDescription('Fixture save failed')
    expect(screen.getByRole('alert')).toHaveTextContent('Fixture save failed')
    expect(users).toHaveValue('202')
    fireEvent.change(users, { target: { value: '101' } })
    act(() => useAdapterStore.setState({ config: { telegram: { allowedUsers: [303] } } }))
    expect(users).toHaveValue('303')
  })

  it('does not send WeChat binding-owned fields when saving editable settings', async () => {
    const updateConfig = vi.fn(async (_patch: Partial<AdapterFileConfig>) => {})
    renderAdapterSettings(
      {
        wechat: {
          accountId: 'wx-account',
          botToken: '****oken',
          baseUrl: 'https://ilinkai.weixin.qq.com',
          userId: 'wx-user',
          allowedUsers: ['wx-allowed'],
          pairedUsers: [{ userId: 'wx-user', displayName: 'WeChat User', pairedAt: 1 }],
        },
      },
      { updateConfig },
    )

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(updateConfig).toHaveBeenCalledTimes(1)
    })
    const patch = updateConfig.mock.calls[0]![0]
    expect(patch).toMatchObject({
      wechat: {
        allowedUsers: ['wx-allowed'],
      },
    })
    expect(patch.wechat).toEqual({
      allowedUsers: ['wx-allowed'],
    })
  })

  it('does not send WhatsApp binding-owned fields when saving editable settings', async () => {
    const updateConfig = vi.fn(async (_patch: Partial<AdapterFileConfig>) => {})
    renderAdapterSettings(
      {
        whatsapp: {
          accountJid: '15551234567@s.whatsapp.net',
          authDir: '/tmp/whatsapp-auth',
          allowedUsers: ['15550000000@s.whatsapp.net'],
          pairedUsers: [{
            userId: '15551234567@s.whatsapp.net',
            displayName: 'WhatsApp User',
            pairedAt: 1,
          }],
        },
      },
      { updateConfig },
    )

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(updateConfig).toHaveBeenCalledTimes(1)
    })
    const patch = updateConfig.mock.calls[0]![0]
    expect(patch.whatsapp).toEqual({
      allowedUsers: ['15550000000@s.whatsapp.net'],
    })
  })

  it('submits empty strings when clearing editable configuration', async () => {
    const updateConfig = vi.fn(async (_patch: Partial<AdapterFileConfig>) => {})
    renderAdapterSettings(
      {
        defaultProjectDir: '/tmp/existing-project',
        telegram: { botToken: '****oken' },
        feishu: {
          appId: 'cli_existing',
          appSecret: '****cret',
          encryptKey: '****-key',
          verificationToken: '****oken',
        },
        dingtalk: {
          clientId: 'ding-client',
          clientSecret: '****cret',
          endpoint: 'https://custom.example.com',
          permissionCardTemplateId: 'permission-template',
        },
      },
      { updateConfig },
    )

    fireEvent.click(screen.getByRole('button', { name: 'Clear default project' }))
    fireEvent.change(screen.getByLabelText('Bot Token'), { target: { value: '' } })

    fireEvent.click(screen.getByRole('tab', { name: 'Feishu' }))
    fireEvent.change(screen.getByLabelText('App ID'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('App Secret'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('Encrypt Key'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('Verification Token'), { target: { value: '' } })

    fireEvent.click(screen.getByRole('tab', { name: 'DingTalk' }))
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('Client Secret'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('Stream Endpoint'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('Permission Card Template ID'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(updateConfig).toHaveBeenCalledTimes(1)
    })
    const patch = updateConfig.mock.calls[0]![0]
    expect(patch).toMatchObject({
      defaultProjectDir: '',
      telegram: {
        botToken: '',
        allowedUsers: [],
      },
      feishu: {
        appId: '',
        appSecret: '',
        encryptKey: '',
        verificationToken: '',
        allowedUsers: [],
        streamingCard: false,
      },
      dingtalk: {
        clientId: '',
        clientSecret: '',
        allowedUsers: [],
        endpoint: '',
        permissionCardTemplateId: '',
      },
    })
  })

  // The streaming-card option moved from a bare native checkbox to the shared
  // Switch; the toggle must still land in the saved Feishu patch both ways.
  it('round-trips the Feishu streaming card switch into the saved patch', async () => {
    const updateConfig = vi.fn(async (_patch: Partial<AdapterFileConfig>) => {})
    renderAdapterSettings({ feishu: { appId: 'cli_x', appSecret: 'secret', streamingCard: false } }, { updateConfig })

    fireEvent.click(screen.getByRole('tab', { name: 'Feishu' }))
    const toggle = screen.getByRole('switch', { name: 'Streaming Card Mode' })
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    expect(toggle).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(updateConfig).toHaveBeenCalledTimes(1)
    })
    expect(updateConfig.mock.calls[0]![0].feishu).toMatchObject({ streamingCard: true })

    fireEvent.click(toggle)
    expect(toggle).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }))
    await waitFor(() => {
      expect(updateConfig).toHaveBeenCalledTimes(2)
    })
    expect(updateConfig.mock.calls[1]![0].feishu).toMatchObject({ streamingCard: false })
  })
})

function pendingResult<Value>() {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>(done => { resolve = done })
  return { promise, resolve }
}

describe('AdapterSettings WeChat connection controls', () => {
  function openChannel(reconnectSidecar?: (platform: string) => Promise<void>) {
    const restartSidecar = vi.fn(async () => {})
    vi.stubGlobal('desktopHost', { ...browserHost, isDesktop: true, adapters: { restartSidecar, reconnectSidecar } })
    renderAdapterSettings({ wechat: { accountId: 'wx-account' } })
    fireEvent.click(screen.getByRole('tab', { name: 'WeChat' }))
    return restartSidecar
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('reconnects WeChat once and displays only the status read back from the channel', async () => {
    const pending = pendingResult<void>()
    const reconnect = vi.fn(() => pending.promise)
    const status = vi.spyOn(adaptersApi, 'wechatStatus').mockResolvedValueOnce({ state: 'online' })
      .mockResolvedValueOnce({ state: 'connecting' }).mockResolvedValueOnce({ state: 'expired' })
    const restart = openChannel(reconnect)
    expect(await screen.findByText('WeChat online')).toBeVisible()
    const single = screen.getByRole('button', { name: 'Reconnect WeChat only' })
    const all = screen.getByRole('button', { name: 'Reconnect all messaging services' })
    single.focus()
    expect(single).toHaveFocus()
    fireEvent.click(single)
    expect(single).toBeDisabled()
    expect(single).toHaveAttribute('aria-busy', 'true')
    expect(all).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Refresh status' })).toBeDisabled()
    expect(screen.queryByText('WeChat online')).toBeNull()
    expect(reconnect).toHaveBeenCalledExactlyOnceWith('wechat')
    expect(restart).not.toHaveBeenCalled()
    expect(status).toHaveBeenCalledTimes(1)
    await act(async () => pending.resolve())
    expect(await screen.findByText('Connecting to WeChat')).toBeVisible()
    fireEvent.click(all)
    expect(await screen.findByText('Sign-in expired. Scan again to reconnect.')).toBeVisible()
    expect(restart).toHaveBeenCalledTimes(1)
    expect(reconnect).toHaveBeenCalledTimes(1)
  })

  it('keeps only the existing restart action on a legacy desktop', async () => {
    vi.spyOn(adaptersApi, 'wechatStatus').mockResolvedValue({ state: 'offline' })
    const restart = openChannel()
    expect(await screen.findByText('WeChat offline')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Reconnect WeChat only' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect all messaging services' }))
    await waitFor(() => expect(restart).toHaveBeenCalledTimes(1))
  })

  it('reports an unconfirmed reconnect and permits a status check without restarting all platforms', async () => {
    const status = vi.spyOn(adaptersApi, 'wechatStatus').mockResolvedValueOnce({ state: 'online' })
      .mockResolvedValueOnce({ state: 'offline' })
    const restart = openChannel(vi.fn().mockRejectedValue(new Error('private-fixture')))
    await screen.findByText('WeChat online')
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect WeChat only' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not confirm the WeChat reconnect')
    expect(screen.queryByText('WeChat online')).toBeNull()
    expect(screen.queryByText(/private-fixture/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }))
    expect(await screen.findByText('WeChat offline')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(status).toHaveBeenCalledTimes(2)
    expect(restart).not.toHaveBeenCalled()
  })

  it('ignores a late reconnect receipt after switching away and back', async () => {
    const pending = pendingResult<void>()
    const status = vi.spyOn(adaptersApi, 'wechatStatus').mockResolvedValueOnce({ state: 'offline' })
      .mockResolvedValueOnce({ state: 'online' })
    openChannel(() => pending.promise)
    await screen.findByText('WeChat offline')
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect WeChat only' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Telegram' }))
    fireEvent.click(screen.getByRole('tab', { name: 'WeChat' }))
    expect(await screen.findByText('WeChat online')).toBeVisible()
    await act(async () => pending.resolve())
    expect(status).toHaveBeenCalledTimes(2)
    expect(screen.getByText('WeChat online')).toBeVisible()
  })
})

describe('AdapterSettings account unbind confirmation', () => {
  it('separates binding from connection health and cancels a pending status on tab change', async () => {
    const pending = pendingResult<{ state: 'online' }>()
    const status = vi.spyOn(adaptersApi, 'wechatStatus').mockResolvedValueOnce({ state: 'expired' })
      .mockImplementationOnce(() => pending.promise)
    try {
      renderAdapterSettings({ wechat: { accountId: 'wx-account' } })
      fireEvent.click(screen.getByRole('tab', { name: 'WeChat' }))
      expect(await screen.findByText('Sign-in expired. Scan again to reconnect.')).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }))
      fireEvent.click(screen.getByRole('tab', { name: 'Telegram' }))
      expect(status.mock.calls[1]![0].aborted).toBe(true)
      await act(async () => pending.resolve({ state: 'online' }))
      expect(screen.queryByText('WeChat online')).toBeNull()
    } finally {
      status.mockRestore()
    }
  })

  it('confirms before unbinding a WeChat account', async () => {
    const unbindWechatAccount = vi.fn(async () => {})
    renderAdapterSettings(
      { wechat: { accountId: 'wx-account' } },
      { unbindWechatAccount },
    )

    fireEvent.click(screen.getByRole('tab', { name: 'WeChat' }))
    fireEvent.click(screen.getByRole('button', { name: 'Unbind WeChat account' }))

    expect(unbindWechatAccount).not.toHaveBeenCalled()
    const dialog = screen.getByRole('dialog', { name: 'Unbind WeChat account' })
    expect(within(dialog).getByText(/You will need to scan again/)).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(unbindWechatAccount).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Unbind WeChat account' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Unbind WeChat account' })).getByRole('button', { name: 'Unbind WeChat account' }))

    await waitFor(() => {
      expect(unbindWechatAccount).toHaveBeenCalledTimes(1)
    })
  })

  it('confirms before unbinding a DingTalk bot account', async () => {
    const unbindDingtalkBot = vi.fn(async () => {})
    renderAdapterSettings(
      { dingtalk: { clientId: 'dt-client' } },
      { unbindDingtalkBot },
    )

    fireEvent.click(screen.getByRole('tab', { name: 'DingTalk' }))
    fireEvent.click(screen.getByRole('button', { name: 'Unbind bot account' }))

    expect(unbindDingtalkBot).not.toHaveBeenCalled()
    const dialog = screen.getByRole('dialog', { name: 'Unbind bot account' })
    expect(within(dialog).getByText(/You will need to scan again/)).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Unbind bot account' }))

    await waitFor(() => {
      expect(unbindDingtalkBot).toHaveBeenCalledTimes(1)
    })
  })

  it('describes a failed WhatsApp unbind only on its own action until the retry succeeds', async () => {
    const unbind = vi.fn().mockRejectedValueOnce(new Error('private detail')).mockResolvedValueOnce(undefined)
    const account = { accountJid: 'fixture@s.whatsapp.net', bindingId: 'first' }
    renderAdapterSettings({ whatsapp: account }, { unbindWhatsAppAccount: unbind })
    fireEvent.click(screen.getByRole('tab', { name: 'WhatsApp' }))
    const name = 'Unbind WhatsApp account'
    const action = screen.getByRole('button', { name })
    async function confirm() {
      fireEvent.click(action)
      const dialog = within(screen.getByRole('dialog', { name }))
      await act(async () => { fireEvent.click(dialog.getByRole('button', { name })) })
    }
    await confirm()
    action.focus()
    expect(action).toHaveFocus()
    expect(action).toHaveAccessibleDescription(/Could not confirm the WhatsApp removal/)
    expect(screen.getByRole('alert')).not.toHaveTextContent('private detail')
    expect(screen.getByRole('button', { name: 'Rescan' })).not.toHaveAccessibleDescription()
    await confirm()
    expect(unbind.mock.calls).toEqual([[account], [account]])
    expect(action).not.toHaveAttribute('aria-describedby')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([undefined, 'first'])('freezes WhatsApp confirmation across rebinding (previous %s)', async bindingId => {
    const accountJid = '15550000000@s.whatsapp.net'
    const fetchConfig = vi.fn(async () => {})
    const post = vi.spyOn(api, 'post').mockRejectedValue(new Error('fixture stale binding'))
    try {
      renderAdapterSettings({ whatsapp: { accountJid, bindingId } }, {
        unbindWhatsAppAccount: useAdapterStore.getInitialState().unbindWhatsAppAccount, fetchConfig,
      })
      fireEvent.click(screen.getByRole('tab', { name: 'WhatsApp' }))
      const name = 'Unbind WhatsApp account'
      fireEvent.click(screen.getByRole('button', { name }))
      const dialog = screen.getByRole('dialog', { name })
      expect(post).not.toHaveBeenCalled()
      act(() => useAdapterStore.setState({ config: { whatsapp: { accountJid, bindingId: 'replacement' } } }))
      await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name })) })
      expect(post).toHaveBeenCalledExactlyOnceWith('/api/adapters/whatsapp/unbind', { accountJid, bindingId: bindingId ?? null })
      expect(screen.getByRole('alert')).toHaveTextContent('WhatsApp')
      expect(useAdapterStore.getState().config.whatsapp?.bindingId).toBe('replacement')
      expect(screen.getByRole('button', { name })).not.toHaveAccessibleDescription()
      expect(fetchConfig).toHaveBeenCalledTimes(2)
    } finally { post.mockRestore() }
  })

  it('shows WhatsApp QR binding controls', () => {
    renderAdapterSettings({})

    fireEvent.click(screen.getByRole('tab', { name: 'WhatsApp' }))

    expect(screen.getByText('WhatsApp is not bound')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Scan to Bind' })).toBeInTheDocument()
    expect(screen.getByPlaceholderText('e.g. 15551234567@s.whatsapp.net')).toBeInTheDocument()
  })
})

describe('AdapterSettings scan-to-bind panels', () => {
  it('renders the Feishu QR after starting a scan and clears it on success', async () => {
    const beginFeishuRegistration = vi.fn(async () => ({
      sessionKey: 'feishu-session',
      verificationUri: 'https://open.feishu.cn/page/launcher',
      expiresInSeconds: 600,
      intervalSeconds: 0.02,
      message: 'Waiting for the Feishu scan...',
      qrDataUrl: 'data:image/png;base64,feishu',
    }))
    const pollFeishuRegistration = vi.fn(async () => ({ status: 'success' }))
    renderAdapterSettings({}, { beginFeishuRegistration, pollFeishuRegistration })

    fireEvent.click(screen.getByRole('tab', { name: 'Feishu' }))
    fireEvent.click(screen.getByRole('button', { name: 'Scan to Create' }))

    await waitFor(() => {
      expect(screen.getByAltText('Feishu authorization QR code')).toHaveAttribute(
        'src',
        'data:image/png;base64,feishu',
      )
    })
    expect(beginFeishuRegistration).toHaveBeenCalledTimes(1)

    await waitFor(() => {
      expect(pollFeishuRegistration).toHaveBeenCalledWith('feishu-session')
    })
    // Success clears the code: leaving it on screen invites a second scan that
    // would create a second bot.
    await waitFor(() => {
      expect(screen.queryByAltText('Feishu authorization QR code')).not.toBeInTheDocument()
    })
    expect(screen.getByText('Feishu bot created and bound.')).toBeInTheDocument()
  })

  it('stops polling and reports the reason when the Feishu code expires', async () => {
    const pollFeishuRegistration = vi.fn(async () => ({
      status: 'expired',
      message: 'QR expired, generate a new one.',
    }))
    renderAdapterSettings({}, { pollFeishuRegistration })

    fireEvent.click(screen.getByRole('tab', { name: 'Feishu' }))
    fireEvent.click(screen.getByRole('button', { name: 'Scan to Create' }))

    await waitFor(() => {
      expect(screen.getByText('QR expired, generate a new one.')).toBeInTheDocument()
    })
    await waitFor(() => {
      expect(screen.queryByAltText('Feishu authorization QR code')).not.toBeInTheDocument()
    })
    const callsAfterExpiry = pollFeishuRegistration.mock.calls.length
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(pollFeishuRegistration.mock.calls.length).toBe(callsAfterExpiry)
  })

  it('offers a rebind label and an unbind button once Feishu is configured', () => {
    renderAdapterSettings({ feishu: { appId: 'cli_1', appSecret: '****cret' } })

    fireEvent.click(screen.getByRole('tab', { name: 'Feishu' }))

    expect(screen.getByRole('button', { name: 'Scan Again' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Unbind Feishu bot' })).toBeInTheDocument()
  })

  it('renders the WeCom QR and shows the bound bot id', async () => {
    renderAdapterSettings({ wecom: { botId: 'bot-42' } })

    fireEvent.click(screen.getByRole('tab', { name: 'WeCom' }))
    expect(screen.getByText('bot-42')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Scan Again' }))

    await waitFor(() => {
      expect(screen.getByAltText('WeCom authorization QR code')).toBeInTheDocument()
    })
  })

  it('redraws the QQ QR when the connector rotates the code', async () => {
    let polls = 0
    const pollQqLogin = vi.fn(async () => {
      polls += 1
      return polls === 1
        ? { connected: false, status: 'waiting', qrDataUrl: 'data:image/png;base64,rotated' }
        : { connected: false, status: 'waiting' }
    })
    renderAdapterSettings({}, { pollQqLogin })

    fireEvent.click(screen.getByRole('tab', { name: 'QQ' }))
    fireEvent.click(screen.getByRole('button', { name: 'Scan to Bind' }))

    await waitFor(() => {
      expect(screen.getByAltText('QQ authorization QR code')).toHaveAttribute(
        'src',
        'data:image/png;base64,qq',
      )
    })
    await waitFor(() => {
      expect(screen.getByAltText('QQ authorization QR code')).toHaveAttribute(
        'src',
        'data:image/png;base64,rotated',
      )
    })
    // A later poll that carries no new image must not blank the one on screen.
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(screen.getByAltText('QQ authorization QR code')).toHaveAttribute(
      'src',
      'data:image/png;base64,rotated',
    )
  })

  it('shows the Slack manifest link and JSON only after the tab is opened', async () => {
    const getSlackManifest = vi.fn(async () => ({
      manifest: '{"settings":{"socket_mode_enabled":true}}',
      createAppUrl: 'https://api.slack.com/apps?new_app=1',
    }))
    renderAdapterSettings({}, { getSlackManifest })

    expect(getSlackManifest).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('tab', { name: 'Slack' }))

    await waitFor(() => {
      expect(screen.getByRole('link', { name: /create app from manifest/i })).toHaveAttribute(
        'href',
        'https://api.slack.com/apps?new_app=1',
      )
    })
    expect(screen.getByText('{"settings":{"socket_mode_enabled":true}}')).toBeInTheDocument()
    expect(screen.getByLabelText('Bot Token')).toBeInTheDocument()
    expect(screen.getByLabelText('App-Level Token')).toBeInTheDocument()
  })
})

describe('AdapterSettings saving the new platforms', () => {
  it('sends only the editable allowlist for the QR-bound platforms', async () => {
    const updateConfig = vi.fn(async (_patch: Partial<AdapterFileConfig>) => {})
    renderAdapterSettings(
      {
        wecom: { botId: 'bot-1', secret: '****cret', allowedUsers: ['zhangsan'] },
        qq: { appId: 'app-1', appSecret: '****cret', allowedUsers: ['openid-1'] },
      },
      { updateConfig },
    )

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(updateConfig).toHaveBeenCalledTimes(1)
    })
    const patch = updateConfig.mock.calls[0]![0]
    // Credentials belong to the scan flow. Echoing them back on every Save is
    // how a masked value overwrites a real one.
    expect(patch.wecom).toEqual({ allowedUsers: ['zhangsan'] })
    expect(patch.qq).toEqual({ allowedUsers: ['openid-1'] })
  })

  it('saves both Slack tokens because they are typed by hand', async () => {
    const updateConfig = vi.fn(async (_patch: Partial<AdapterFileConfig>) => {})
    renderAdapterSettings({}, { updateConfig })

    fireEvent.click(screen.getByRole('tab', { name: 'Slack' }))
    fireEvent.change(screen.getByLabelText('Bot Token'), { target: { value: 'xoxb-typed' } })
    fireEvent.change(screen.getByLabelText('App-Level Token'), { target: { value: 'xapp-typed' } })
    fireEvent.change(screen.getByLabelText('Allowed Users'), { target: { value: 'U1, U2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(updateConfig).toHaveBeenCalledTimes(1)
    })
    expect(updateConfig.mock.calls[0]![0].slack).toEqual({
      botToken: 'xoxb-typed',
      appToken: 'xapp-typed',
      allowedUsers: ['U1', 'U2'],
    })
  })
})

describe('AdapterSettings unbind confirmation for the new platforms', () => {
  it.each([
    ['WeCom', { wecom: { botId: 'bot-1' } }, 'Unbind bot account', 'unbindWecomBot'],
    ['QQ', { qq: { appId: 'app-1' } }, 'Unbind bot account', 'unbindQqBot'],
    ['Slack', { slack: { botToken: 'xoxb-1' } }, 'Unbind Slack app', 'unbindSlackApp'],
    ['Feishu', { feishu: { appId: 'cli_1', appSecret: 's' } }, 'Unbind Feishu bot', 'unbindFeishuApp'],
  ] as const)('confirms before unbinding on the %s tab', async (tab, config, buttonName, action) => {
    const unbind = vi.fn(async () => {})
    renderAdapterSettings(config as AdapterFileConfig, { [action]: unbind })

    fireEvent.click(screen.getByRole('tab', { name: tab }))
    fireEvent.click(screen.getByRole('button', { name: buttonName }))

    expect(unbind).not.toHaveBeenCalled()
    const dialog = screen.getByRole('dialog', { name: buttonName })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(unbind).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: buttonName }))
    fireEvent.click(
      within(screen.getByRole('dialog', { name: buttonName })).getByRole('button', { name: buttonName }),
    )

    await waitFor(() => {
      expect(unbind).toHaveBeenCalledTimes(1)
    })
  })
})

describe('AdapterSettings scan resilience', () => {
  // A poll travels through the local server out to the vendor, so a 5xx or a
  // timeout is ordinary. Tearing the code down on the first one makes the user
  // rescan for a blip — the two older loops in this page ride it out.
  it('keeps the QR on screen and retries after a transient poll failure', async () => {
    let polls = 0
    const pollQqLogin = vi.fn(async () => {
      polls += 1
      if (polls === 1) throw new Error('gateway timeout')
      return { connected: false, status: 'waiting', message: 'still waiting' }
    })
    renderAdapterSettings({}, { pollQqLogin })

    fireEvent.click(screen.getByRole('tab', { name: 'QQ' }))
    fireEvent.click(screen.getByRole('button', { name: 'Scan to Bind' }))

    await waitFor(() => {
      expect(screen.getByText('gateway timeout')).toBeInTheDocument()
    })
    expect(screen.getByAltText('QQ authorization QR code')).toBeInTheDocument()

    await waitFor(() => {
      expect(screen.getByText('still waiting')).toBeInTheDocument()
    })
    expect(screen.getByAltText('QQ authorization QR code')).toBeInTheDocument()
  })

  it('gives up once the failures stop looking transient', async () => {
    const pollQqLogin = vi.fn(async () => {
      throw new Error('vendor down')
    })
    renderAdapterSettings({}, { pollQqLogin })

    fireEvent.click(screen.getByRole('tab', { name: 'QQ' }))
    fireEvent.click(screen.getByRole('button', { name: 'Scan to Bind' }))

    // Wait for the code to actually appear first — asserting its absence
    // straight away would pass before the scan even started.
    await waitFor(() => {
      expect(screen.getByAltText('QQ authorization QR code')).toBeInTheDocument()
    })

    await waitFor(() => {
      expect(screen.getByText('vendor down')).toBeInTheDocument()
    })
    await waitFor(() => {
      expect(screen.queryByAltText('QQ authorization QR code')).not.toBeInTheDocument()
    })
    expect(pollQqLogin.mock.calls.length).toBe(3)

    const settled = pollQqLogin.mock.calls.length
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(pollQqLogin.mock.calls.length).toBe(settled)
  })

  // The QR image is drawn server-side and that can fail silently. Without the
  // URL the panel shows no image, no link, and a permanently disabled button.
  it('falls back to the scannable URL when the server sent no image', async () => {
    const startQqLogin = vi.fn(async () => ({
      sessionKey: 'qq-session',
      verificationUrl: 'https://qq.example/scan?token=1',
      pollIntervalMs: 20,
      message: 'scan me',
    }))
    renderAdapterSettings({}, { startQqLogin })

    fireEvent.click(screen.getByRole('tab', { name: 'QQ' }))
    fireEvent.click(screen.getByRole('button', { name: 'Scan to Bind' }))

    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'https://qq.example/scan?token=1' }))
        .toHaveAttribute('href', 'https://qq.example/scan?token=1')
    })
    expect(screen.queryByAltText('QQ authorization QR code')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Scan to Bind' })).toBeEnabled()
  })

  it('reports a failed Slack unbind instead of closing the dialog silently', async () => {
    const unbindSlackApp = vi.fn(async () => {
      throw new Error('server said no')
    })
    renderAdapterSettings({ slack: { botToken: 'xoxb-1' } }, { unbindSlackApp })

    fireEvent.click(screen.getByRole('tab', { name: 'Slack' }))
    fireEvent.click(screen.getByRole('button', { name: 'Unbind Slack app' }))
    fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Unbind Slack app' }))
        .getByRole('button', { name: 'Unbind Slack app' }),
    )

    await waitFor(() => {
      expect(screen.getByText('server said no')).toBeInTheDocument()
    })
  })
})

describe('AdapterSettings unbind dialog busy state', () => {
  // `loading` is not cosmetic: it is what stops the user dismissing and
  // re-firing an unbind that is still in flight. Pairing a row with another
  // platform's flag would leave the dialog dismissable mid-request.
  it.each([
    ['WeCom', { wecom: { botId: 'bot-1' } }, 'Unbind bot account', 'unbindWecomBot'],
    ['QQ', { qq: { appId: 'app-1' } }, 'Unbind bot account', 'unbindQqBot'],
    ['Feishu', { feishu: { appId: 'cli_1', appSecret: 's' } }, 'Unbind Feishu bot', 'unbindFeishuApp'],
    ['Slack', { slack: { botToken: 'xoxb-1' } }, 'Unbind Slack app', 'unbindSlackApp'],
  ] as const)('keeps the %s dialog busy until its own request settles', async (tab, config, buttonName, action) => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const unbind = vi.fn(() => pending)
    renderAdapterSettings(config as AdapterFileConfig, { [action]: unbind })

    fireEvent.click(screen.getByRole('tab', { name: tab }))
    fireEvent.click(screen.getByRole('button', { name: buttonName }))
    const dialog = screen.getByRole('dialog', { name: buttonName })
    fireEvent.click(within(dialog).getByRole('button', { name: buttonName }))

    await waitFor(() => {
      expect(unbind).toHaveBeenCalledTimes(1)
    })
    // Still in flight: cancelling must not dismiss it, and confirming again
    // must not fire a second request.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('dialog', { name: buttonName })).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: buttonName }))
    expect(unbind).toHaveBeenCalledTimes(1)

    release()
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: buttonName })).not.toBeInTheDocument()
    })
  })
})
