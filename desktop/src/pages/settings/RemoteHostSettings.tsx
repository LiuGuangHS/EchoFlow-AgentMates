import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { api } from '@/api/client'
import { publicAccessApi } from '@/api/publicAccess'
import { SettingsGroup, SettingsPageHeader, SettingsRow, SettingsSection, SettingsSwitchRow } from '@/components/settings/SettingsSection'
import { Button } from '@/components/ui/Button'
import { Checkbox } from '@/components/ui/Checkbox'
import { Input } from '@/components/ui/Input'
import { LoadingState } from '@/components/ui/LoadingState'
import { useTranslation } from '@/i18n'
import { getDesktopHost, type DesktopPublicAccessStatus } from '@/lib/desktopHost'
import {
  readRemotePairLink, validRemoteName, type RemoteConnection, type RemoteHostsBridge,
  type RemoteHostRequest, type RemoteImRequest, type RemoteImStatus, type RemoteMcpChoice, type RemoteSkillChoice, type RemoteSyncChoice,
} from '@/lib/desktopHost/remoteHosts'
import { remoteErrors, useRemoteHosts } from '@/lib/desktopHost/useRemoteHosts'
import { SYNC_BATCH_LIMIT, type RemoteHostGrant, type RemoteImPlatform, type RemoteWorkspaceItem } from '../../../../src/server/services/remoteHostProtocol'
import { RemoteProviderLogins } from '@/components/remote/RemoteProviderLogins'
import { PublicAccessSettings } from './PublicAccessSettings'
import { RemoteSkillSync } from '@/components/remote/RemoteSkillSync'
import { RemoteMcpSync } from '@/components/remote/RemoteMcpSync'

type Grant = { id: string; grants: RemoteHostGrant[] }
type ImRefresh = { platform: RemoteImPlatform; attempt: number }
const permissions = { im: 'remoteHost.restartIm', login: 'remoteHost.login', extensions: 'remoteHost.extensions' } as const
const diagnosticKeys = {
  'proxy-auth': 'remoteHost.proxyAuth', 'connect-failed': 'remoteHost.connectFailed', 'edge-connected': 'remoteHost.edgeConnected',
  'edge-tls': 'remoteHost.edgeTls', registered: 'remoteHost.registered',
} as const

function LocalGrants() {
  const t = useTranslation()
  const [devices, setDevices] = useState<Array<Grant & { name: string }>>([])
  const [tunnel, setTunnel] = useState<DesktopPublicAccessStatus>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const path = '/api/remote-host/grants'
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        const [status, paired, grants] = await Promise.all([
          getDesktopHost().publicAccess.getStatus(), publicAccessApi.get(), api.get<{ devices: Grant[] }>(path),
        ])
        if (!active) return
        setTunnel(status)
        setDevices(grants.devices.flatMap(grant => {
          const device = paired.devices.find(it => it.id === grant.id)
          return device ? [{ ...grant, name: device.name }] : []
        }))
        setFailed(false)
      } catch { if (active) setFailed(true) }
      if (active) timer = setTimeout(refresh, 5000)
    }
    if (!busy) void refresh()
    return () => { active = false; clearTimeout(timer) }
  }, [busy, revision])
  const change = async (deviceId: string, grant: RemoteHostGrant, enabled: boolean) => {
    setBusy(true)
    try {
      await api.put(path, { deviceId, grant, enabled })
      setRevision(previous => previous + 1)
    } catch { setFailed(true) } finally { setBusy(false) }
  }
  return (
    <SettingsSection title={t('remoteHost.grants')} description={t('remoteHost.grantHint')}>
      {failed && <p role="alert" className="text-sm text-[var(--color-error)]">{t('publicAccess.genericError')}</p>}
      {tunnel?.diagnostic && tunnel.state !== 'disabled' && (
        <SettingsGroup><SettingsRow title={t('publicAccess.title')} description={t(diagnosticKeys[tunnel.diagnostic])} /></SettingsGroup>
      )}
      {!devices.length && <p className="text-xs text-[var(--color-text-tertiary)]">{t('publicAccess.pairSetupHint')}</p>}
      {devices.map(device => (
        <SettingsGroup key={device.id}>
          <SettingsRow title={device.name} description={device.id.slice(0, 8)} />
          {(['login', 'im', 'extensions'] as const).map(grant => (
            <SettingsSwitchRow key={grant} disabled={busy} title={t(permissions[grant])} checked={device.grants.includes(grant)}
              onChange={value => void change(device.id, grant, value)} />
          ))}
        </SettingsGroup>
      ))}
    </SettingsSection>
  )
}

const categories = {
  settings: 'remoteHost.syncSettings', provider: 'settings.tab.providers', mcp: 'settings.tab.mcp', skill: 'settings.tab.skills',
} as const
const results = {
  added: 'echoflowApiOfficialLogin.added', failed: 'remoteHost.syncFailed',
  conflict: 'remoteHost.syncConflict', unsupported: 'remoteHost.syncUnsupported', changed: 'remoteHost.skillChanged',
  skipped: 'remoteHost.syncSkipped', unknown: 'remoteHost.syncUnknown', matched: 'remoteHost.syncMatched',
} as const

export function RemoteHostSettings() {
  const { bridge, connection, ...actions } = useRemoteHosts()
  const t = useTranslation()
  if (!bridge) return null
  if (!connection) return actions.error
    ? <p role="alert">{t(remoteErrors[actions.error])}</p>
    : <LoadingState label={t('common.loading')} />
  return <HostForm key={connection.activeId} bridge={bridge} connection={connection} {...actions} />
}

function HostForm({ bridge, connection, send, error }: {
  bridge: RemoteHostsBridge
  connection: RemoteConnection
} & Pick<ReturnType<typeof useRemoteHosts>, 'send' | 'error'>) {
  const t = useTranslation()
  const [name, setName] = useState('')
  const [link, setLink] = useState('')
  const [rename, setRename] = useState<{ id: string; name: string }>()
  const [pending, setPending] = useState<{ attempt: string; baseUrl: string }>()
  const attempt = pending?.attempt
  const pairOrigin = pending?.baseUrl ?? readRemotePairLink(link)?.baseUrl
  const [retryClaim, setRetryClaim] = useState(false)
  const [sharing, setSharing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [choices, setChoices] = useState<RemoteSyncChoice[]>()
  const [skills, setSkills] = useState<RemoteSkillChoice[]>([])
  const [servers, setServers] = useState<RemoteMcpChoice[]>([])
  const [selection, setSelection] = useState<string[]>([])
  const syncRequest = useRef<RemoteHostRequest | undefined>(undefined)
  const [applying, setApplying] = useState<string>()
  const [im, setIm] = useState<RemoteImStatus>({})
  const imErrorId = useId()
  const [refresh, setRefresh] = useState<ImRefresh>()
  const imRequest = useRef<RemoteImRequest | undefined>(undefined)
  const [reconnecting, setReconnecting] = useState<RemoteImPlatform>()
  const [platforms, setPlatforms] = useState<RemoteImPlatform[]>([])
  const { running, states, configured } = im
  const imDisabled = busy || im.imBusy
  const [workspace, setWorkspace] = useState<RemoteWorkspaceItem[]>()
  const pairing = useRef<string | undefined>(undefined)

  useEffect(() => () => {
    if (pairing.current) void bridge.request({ action: 'cancelPair', attempt: pairing.current }).catch(() => {})
  }, [bridge])
  useEffect(() => {
    if (!attempt || retryClaim) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      const result = await send({ action: 'claim', attempt })
      if (!active || pairing.current !== attempt) return
      if (result?.pairing === 'pending') timer = setTimeout(poll, 1500)
      else if (result?.pairing === 'approved' || result?.cancelled || result?.error === 'expired' ||
          result?.error === 'incompatible' || result?.error === 'failed') {
        pairing.current = undefined
        setPending(undefined)
        if (result.pairing === 'approved') setName('')
      } else setRetryClaim(true)
    }
    timer = setTimeout(poll, 1000)
    return () => { active = false; clearTimeout(timer) }
  }, [attempt, retryClaim, send])

  const { activeId, generation, profiles, hello } = connection
  const active = profiles.find(item => item.id === activeId)
  const selectable = choices?.filter(choice => choice.status === 'ready').length ?? 0
  const target = { generation, id: activeId }
  const run = async (request: RemoteHostRequest) => {
    const syncing = request.action === 'apply' || request.action === 'preview' || request.action === 'syncMcp'
    if (syncing) {
      if (syncRequest.current) return
      syncRequest.current = request
    }
    setBusy(true)
    if (request.action === 'preview') {
      setSkills([])
      setServers([])
    }
    if (request.action === 'apply' || request.action === 'preview') {
      if (request.action === 'apply') setApplying(request.selection[0])
      setChoices(previous => previous?.filter(choice => choice.status !== 'ready'))
      setSelection([])
    }
    try {
      const reply = await send(request)
      if (syncing && syncRequest.current !== request) return
      const received = reply?.choices
      if (received) setChoices(previous => request.action === 'apply' ? [...(previous ?? []), ...received] : received)
      if (reply?.skills) setSkills(reply.skills)
      if (reply?.mcpChoices) setServers(reply.mcpChoices)
      const updated = reply?.mcpChoice
      if (updated) setServers(current => current.map(item => item.id === updated.id ? updated : item))
      if (reply?.workspace) setWorkspace(reply.workspace)
      if (request.action === 'rename' && reply) setRename(undefined)
      if (request.action === 'pair' && pairing.current === request.attempt) {
        const parsed = readRemotePairLink(request.link)
        if (reply?.pairing === 'pending' && parsed) {
          setLink('')
          setPending({ attempt: request.attempt, baseUrl: parsed.baseUrl })
        } else pairing.current = undefined
      }
    } finally {
      if (syncRequest.current === request) {
        syncRequest.current = undefined
        setApplying(undefined)
        setBusy(false)
      } else if (!syncing) setBusy(false)
    }
  }
  const runIm = useCallback(async (request: RemoteImRequest, followUp?: ImRefresh) => {
    if (imRequest.current) return
    imRequest.current = request
    setBusy(true)
    setRefresh(undefined)
    const watch = request.action === 'reconnectIm' ? { platform: request.platform, attempt: 0 } : followUp
    setReconnecting(watch?.platform)
    if (!watch) setPlatforms([])
    const reply = await send(request)
    if (imRequest.current !== request) return
    imRequest.current = undefined
    setBusy(false)
    setReconnecting(undefined)
    if (!reply?.running) {
      setIm({})
      setPlatforms([])
      return
    }
    const { running, states, configured, imBusy, imUnconfirmed } = reply
    setIm(previous => ({ running, states, imBusy, imUnconfirmed, configured: configured ?? previous.configured }))
    if (configured) setPlatforms(current => current.filter(platform => configured.includes(platform)))
    if (watch && !imUnconfirmed && watch.attempt < 3) {
      const state = states?.[watch.platform]
      if (state === 'connecting' || state === 'reconnecting') setRefresh({ ...watch, attempt: watch.attempt + 1 })
    }
  }, [send])
  const capabilities = hello?.capabilities
  const diagnostic = hello?.diagnostics
  useEffect(() => {
    setWorkspace(undefined)
    setRename(undefined)
  }, [generation])
  useEffect(() => {
    setApplying(undefined)
    setChoices(undefined)
    setSkills([])
    setServers([])
    setSelection([])
    return () => {
      const request = syncRequest.current
      if (!request) return
      syncRequest.current = undefined
      setBusy(false)
      if (request.action === 'apply') {
        void bridge.request({
          action: 'cancelSync', id: request.id, generation: request.generation, candidate: request.selection[0]!,
        }).catch(() => {})
      }
    }
  }, [bridge, capabilities?.extensions, capabilities?.mcpAddRollback, capabilities?.skillVersionBinding,
    capabilities?.settings, hello?.version, generation])
  // Reset the previous IM scope before the new controls can accept a status request.
  useLayoutEffect(() => {
    if (imRequest.current) setBusy(false)
    imRequest.current = undefined
    setIm({})
    setReconnecting(undefined)
    setRefresh(undefined)
    setPlatforms([])
  }, [capabilities?.im, capabilities?.imControl, capabilities?.imSelection, capabilities?.imReconnect, generation, activeId])
  useEffect(() => {
    if (!refresh || busy || !capabilities?.imReconnect) return
    const timer = setTimeout(() => {
      void runIm({ action: 'im', id: activeId, generation }, refresh)
    }, 1000 * refresh.attempt)
    return () => clearTimeout(timer)
  }, [refresh, busy, capabilities?.imReconnect, activeId, generation, runIm])
  return (
    <div className="min-w-0">
      <SettingsPageHeader title={t('remoteHost.title')} description={<span className="break-all">{active?.baseUrl ?? t('remoteHost.local')}</span>} />
      {error && <p role="alert" className="mt-3 text-sm text-[var(--color-error)]">{t(remoteErrors[error])}</p>}
      <SettingsSection title={t('remoteHost.switch')}>
        <SettingsGroup>
          <SettingsRow title={t('remoteHost.local')}>
            {activeId === 'local' ? t('common.active') : (
              <Button variant="secondary" onClick={() => void send({ action: 'switch', id: 'local', generation })}>{t('remoteHost.switchLocal')}</Button>
            )}
          </SettingsRow>
          {profiles.map(profile => (
            <SettingsRow key={profile.id} title={profile.name} layout="responsive" description={
              <span className="break-all">{profile.baseUrl}
                {profile.sessionOnly && <span className="block break-normal">{t('remoteHost.sessionOnly')}</span>}
              </span>
            }>
              {rename?.id === profile.id ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Input aria-label={t('remoteHost.name')} value={rename.name} maxLength={80}
                    onChange={event => setRename({ ...rename, name: event.target.value })} />
                  <Button disabled={busy || !validRemoteName(rename.name)} onClick={() => void run({ action: 'rename', ...rename, generation })}>{t('common.save')}</Button>
                  <Button variant="ghost" onClick={() => setRename(undefined)}>{t('common.cancel')}</Button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="ghost" disabled={busy} onClick={() => setRename({ id: profile.id, name: profile.name })}>{t('common.rename')}</Button>
                  {profile.id !== activeId && (
                    <Button variant="ghost" disabled={busy} onClick={() => void run({ action: 'forget', generation, id: profile.id })}>{t('common.delete')}</Button>
                  )}
                  {profile.id === activeId && hello ? t('common.active') : (
                    <Button variant="secondary" disabled={busy} onClick={() => void run({ action: 'switch', generation, id: profile.id })}>{t('h5Connect.submit')}</Button>
                  )}
                </div>
              )}
            </SettingsRow>
          ))}
        </SettingsGroup>
      </SettingsSection>
      <SettingsSection title={t('publicAccess.requestPair')} description={t('remoteHost.pairHint')}>
        <SettingsGroup>
          <SettingsRow title={t('remoteHost.name')} htmlFor="remote-host-name">
            <Input id="remote-host-name" value={name} maxLength={80} disabled={!!attempt || busy} onChange={event => setName(event.target.value)} />
          </SettingsRow>
          <SettingsRow title={t('remoteHost.pairLink')} htmlFor={attempt ? undefined : 'remote-host-link'} layout="stack"
            description={pairOrigin && <span className="break-all">{pairOrigin}</span>}>
            {attempt ? (
              <div className="flex flex-wrap items-center gap-2">
                {retryClaim ? <Button onClick={() => setRetryClaim(false)}>{t('common.retry')}</Button> : <span role="status">{t('publicAccess.phonePending')}</span>}
                <Button variant="secondary" onClick={() => {
                  pairing.current = undefined
                  setRetryClaim(false)
                  setPending(undefined)
                  void send({ action: 'cancelPair', attempt })
                }}>{t('common.cancel')}</Button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <Input id="remote-host-link" type="password" autoComplete="off" spellCheck={false} value={link} maxLength={2200}
                  className="grow" disabled={busy} onChange={event => setLink(event.target.value.trim())} />
                <Button disabled={busy || !pairOrigin || !validRemoteName(name)} onClick={() => {
                  if (pairing.current) return
                  pairing.current = crypto.randomUUID()
                  void run({ action: 'pair', link, name, attempt: pairing.current })
                }}>{t('publicAccess.requestPair')}</Button>
              </div>
            )}
          </SettingsRow>
        </SettingsGroup>
      </SettingsSection>
      {activeId === 'local' && <>
        <Button variant="secondary" aria-expanded={sharing} onClick={() => setSharing(value => !value)}>
          {t('remoteHost.shareThisMachine')}
        </Button>
        {sharing && <PublicAccessSettings allowOriginSelection />}
        <LocalGrants />
      </>}
      {active && hello && diagnostic && (
        <SettingsSection title={t('remoteHost.workspace')}>
          <SettingsGroup>
            <SettingsRow title={active.name + ' · ' + hello.platform + ' · ' + hello.version}
              description={<span className="break-all">{hello.directory}</span>} />
            <SettingsRow title={t('settings.browserUse.title')} description={[
              diagnostic.headless && t('remoteHost.headless'),
              !diagnostic.systemBrowser && t('remoteHost.noBrowser'),
              diagnostic.chineseFonts === 'missing' && t('remoteHost.noFonts'),
            ].filter(Boolean).join(' · ') || t('workspace.browser.use.system')} />
            {capabilities?.im && (
              <SettingsRow title={t('remoteHost.im')} description={running && (
                <span aria-live="polite">{states
                  ? Object.entries(states).map(([platform, state]) => platform + ': ' + t(`remoteHost.im.${state}`)).join(' · ') || '—'
                  : running.join(' · ') || '—'}</span>
              )} footer={capabilities.imReconnect && !!configured?.length && (
                <div className="flex flex-wrap gap-2">
                  {configured.map(platform => (
                    <Button key={platform} variant="secondary" disabled={imDisabled}
                      loading={reconnecting === platform || refresh?.platform === platform}
                      aria-describedby={im.imUnconfirmed === platform ? imErrorId : undefined}
                      onClick={event => {
                        if (event.detail < 2) void runIm({ action: 'reconnectIm', platform, ...target })
                      }}>
                      {t('remoteHost.reconnectOne', { platform })}
                    </Button>
                  ))}
                </div>
              )}>
                <div className="flex flex-wrap gap-2">
                  <Button variant="ghost" disabled={busy} onClick={() => void runIm({ action: 'im', ...target })}>{t('trace.status')}</Button>
                  {capabilities.imControl && !capabilities.imSelection && (
                    <Button variant="secondary" disabled={imDisabled} onClick={() => void runIm({ action: 'startIm', ...target })}>{t('remoteHost.startIm')}</Button>
                  )}
                  {capabilities.imControl && (
                    <Button variant="secondary" disabled={imDisabled} onClick={() => void runIm({ action: 'stopIm', ...target })}>{t('remoteHost.stopIm')}</Button>
                  )}
                  {!capabilities.imSelection && (
                    <Button variant="secondary" disabled={imDisabled} onClick={() => void runIm({ action: 'restartIm', ...target })}>{t('remoteHost.restartIm')}</Button>
                  )}
                </div>
              </SettingsRow>
            )}
            {capabilities?.im && im.imUnconfirmed && (
              <p id={imErrorId} role="alert" className="px-4 py-2 text-sm text-[var(--color-error)]">
                {t('remoteHost.reconnectOne', { platform: im.imUnconfirmed })} · {t('session.activity.status.unknown')}
              </p>
            )}
            {capabilities?.im && capabilities.imSelection && (
              <SettingsRow title={t('remoteHost.selectIm')} layout="stack" description={!configured ? t('remoteHost.loadIm')
                : configured.length ? t('remoteHost.selectImHint') : t('remoteHost.noIm')}>
                <div className="flex flex-wrap items-center gap-2">
                  {configured?.map(platform => (
                    <Checkbox key={platform} label={platform} disabled={imDisabled} checked={platforms.includes(platform)}
                      onChange={() => setPlatforms(current => current.includes(platform)
                        ? current.filter(item => item !== platform) : [...current, platform])} />
                  ))}
                  <Button variant="secondary" disabled={imDisabled || !platforms.length}
                    onClick={() => void runIm({ action: 'selectIm', platforms, ...target })}>{t('remoteHost.selectIm')}</Button>
                </div>
              </SettingsRow>
            )}
          </SettingsGroup>
        </SettingsSection>
      )}
      {capabilities?.projects && (
        <SettingsSection title={t('sidebar.projects')}>
          <SettingsGroup>
            <SettingsRow title={active?.name} description={active?.baseUrl}>
              <Button variant="secondary" disabled={busy} onClick={() => void run({ action: 'workspace', ...target })}>{t('workspace.refresh')}</Button>
            </SettingsRow>
            {workspace?.map(item => (
              <SettingsRow key={item.sessionId} title={item.title || item.sessionId}
                description={<span className="break-all">{item.directory}</span>}>
                <div className="max-w-sm break-all text-xs text-[var(--color-text-secondary)]">
                  <p>{[item.engine, item.model].filter(Boolean).join(' · ')}</p>
                  <p>{[item.branch, item.headSha?.slice(0, 10), item.changedFiles === null ? null :
                    t('workspace.changedFiles') + ' ' + item.changedFiles].filter(Boolean).join(' · ')}</p>
                </div>
              </SettingsRow>
            ))}
          </SettingsGroup>
        </SettingsSection>
      )}
      {capabilities?.settings && (
        <SettingsSection title={t('remoteHost.sync')} description={t('remoteHost.syncHint')}>
          <SettingsGroup>
            <SettingsRow title={active?.name} description={<span className="break-all">{active?.baseUrl}</span>}
              footer={choices?.some(choice => ['unknown', 'failed', 'skipped'].includes(choice.status)) && (
                <p className="text-sm text-[var(--color-text-secondary)]">{t('remoteHost.syncReview')}</p>
              )}>
              {applying ? (
                <Button variant="secondary" onClick={() => void send({ action: 'cancelSync', candidate: applying, ...target })}>
                  {t('common.cancel')}
                </Button>
              ) : (
                <Button variant="secondary" disabled={busy} onClick={() => void run({ action: 'preview', ...target })}>{t('common.select')}</Button>
              )}
            </SettingsRow>
            {capabilities.extensions && servers.map(server => (
              <RemoteMcpSync key={server.id} choice={server} busy={busy}
                onAction={operation => run({ ...target, action: 'syncMcp', candidate: server.id, operation })} />
            ))}
            {capabilities.extensions && skills.map(skill => (
              <RemoteSkillSync key={skill.id} bridge={bridge} {...target} initial={skill} busy={busy} setBusy={setBusy} />
            ))}
            {choices?.map(choice => (
              <SettingsRow key={choice.id} title={choice.kind === 'provider'
                ? t(categories.provider) + ' · ' + t('settings.providers.apiKey')
                : t(categories[choice.kind])} description={choice.kind !== 'settings' && (
                  <span className="[overflow-wrap:anywhere]">{choice.name}</span>
                )} footer={choice.manualInstall ? (
                  <p role="status" className="text-sm [overflow-wrap:anywhere]">
                    {t('remoteHost.skillVersionManual', {
                      source: t(`market.source.${choice.manualInstall.source}`),
                      skill: choice.manualInstall.skill, version: choice.manualInstall.version,
                    })}
                  </p>
                ) : choice.status === 'unknown' && (
                  <p role="status" className="text-sm">
                    {choice.sameName && <span className="block">{t('remoteHost.syncConflict')}</span>}
                    <span>{t('remoteHost.syncUnknown')}</span>
                  </p>
                )}>
                {choice.status === 'ready' ? (
                  <Checkbox label={choice.kind === 'settings' ? t(categories.settings) : choice.name} labelHidden
                    checked={selection.includes(choice.id)}
                    disabled={busy || (selection.length >= SYNC_BATCH_LIMIT && !selection.includes(choice.id))}
                    onChange={event => setSelection(event.target.checked ? [...selection, choice.id] : selection.filter(id => id !== choice.id))} />
                ) : choice.status !== 'unknown' && !choice.manualInstall && (
                  <span role={choice.status === 'failed' ? 'alert' : 'status'}>{t(results[choice.status])}</span>
                )}
              </SettingsRow>
            ))}
            {selectable > 0 && (
              <SettingsRow title={t('remoteHost.sync')} description={selectable > SYNC_BATCH_LIMIT && (
                <span role="status">{selection.length} / {SYNC_BATCH_LIMIT}</span>
              )}>
                <Button disabled={!selection.length || busy} onClick={() => void run({ action: 'apply', selection, ...target })}>{t('remoteHost.sync')}</Button>
              </SettingsRow>
            )}
          </SettingsGroup>
        </SettingsSection>
      )}
      {capabilities?.login && <RemoteProviderLogins bridge={bridge} connection={connection} />}
    </div>
  )
}
