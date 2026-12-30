import { useEffect, useRef, useState } from 'react'
import { SettingsGroup, SettingsRow, SettingsSection } from '@/components/settings/SettingsSection'
import { Button } from '@/components/ui/Button'
import { CopyButton } from '@/components/ui/CopyButton'
import { Input } from '@/components/ui/Input'
import { useTranslation } from '@/i18n'
import type { RemoteConnection, RemoteHostsBridge, RemoteHostResult } from '@/lib/desktopHost/remoteHosts'
import type { RemoteLoginProvider } from '../../../../src/server/services/remoteHostProtocol'

const accounts = { claude: 'Claude', openai: 'ChatGPT', grok: 'Grok', deepseek: 'DeepSeek' }
type Props = { bridge: RemoteHostsBridge; connection: RemoteConnection }
type Phase = 'idle' | 'waiting' | 'paste' | 'sending' | 'done' | 'failed' | 'unknown'

function LoginRow({ bridge, connection, provider }: Props & { provider: RemoteLoginProvider }) {
  const t = useTranslation()
  const [value, setValue] = useState('')
  const attempt = useRef<string>()
  const [phase, setPhase] = useState<Phase>('idle')
  const [link, setLink] = useState<RemoteHostResult['loginLink']>()
  const [invalid, setInvalid] = useState(false)
  const { activeId: id, generation } = connection
  const target = { id, generation, provider }

  useEffect(() => () => {
    if (attempt.current) {
      attempt.current = undefined
      void bridge.request({ action: 'cancelLogin', id, generation, provider }).catch(() => {})
    }
  }, [bridge, generation, id, provider])

  const start = async (manual: boolean) => {
    if (attempt.current) return
    const current = crypto.randomUUID()
    attempt.current = current
    setPhase('waiting')
    setInvalid(false)
    try {
      let reply = await bridge.request(manual
        ? { action: 'manualLogin', ...target, attempt: current }
        : { action: 'login', ...target })
      if (attempt.current !== current) return
      if (reply.loginLink) {
        setLink(reply.loginLink)
        setPhase('paste')
        reply = await bridge.request({ action: 'waitLogin', ...target, attempt: current })
      }
      if (attempt.current !== current) return
      if (reply.error === 'loginUnknown') setPhase('unknown')
      else if (reply.error) setPhase('failed')
      else setPhase(reply.cancelled ? 'idle' : 'done')
    } catch {
      if (attempt.current === current) {
        void bridge.request({ action: 'cancelLogin', ...target }).catch(() => {})
        setPhase('failed')
      }
    } finally {
      if (attempt.current === current) {
        attempt.current = undefined
        setLink(undefined)
        setValue('')
      }
    }
  }

  const submit = async () => {
    const current = attempt.current
    if (!current) return
    const callback = value.trim()
    setValue('')
    setInvalid(false)
    setPhase('sending')
    const result = await bridge.request({ action: 'submitLogin', ...target, attempt: current, callback }).catch(() => undefined)
    if (attempt.current === current && (!result || result.error)) {
      setPhase('paste')
      setInvalid(true)
    }
  }

  return (
    <SettingsRow title={accounts[provider]} layout={link ? 'stack' : 'responsive'}>
      {phase === 'waiting' && <span role="status">{t('remoteHost.loginWaiting')}</span>}
      {phase === 'done' && <span role="status">{t('settings.runtime.antigravity.signedIn')}</span>}
      {phase === 'failed' && <span role="alert">{t('publicAccess.genericError')}</span>}
      {phase === 'unknown' && <span role="alert">{t('echoflowApiOfficialLogin.signInUnknown')}</span>}
      {link && phase === 'paste' && (
        <div className="grid w-full min-w-0 gap-2 text-sm">
          <CopyButton text={link.authorizeUrl} label={t('settings.chatgptOfficialLogin.copyAuthorizeUrl')}
            copiedLabel={t('common.copied')} failedLabel={t('common.copyFailed')} className="justify-self-start underline focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]" />
          <Input label={t('remoteHost.pasteCallback')} type="password" autoComplete="off" maxLength={16384}
            value={value} onChange={event => setValue(event.target.value)}
            error={invalid ? t('remoteHost.invalidCallback') : undefined}
            onKeyDown={event => { if (event.key === 'Enter') void submit() }} />
          <p className="break-words text-xs text-[var(--color-text-secondary)]">{t('remoteHost.loginSsh', { port: link.port })}</p>
          <Button className="justify-self-start" onClick={() => void submit()}>{t('settings.runtime.antigravity.submit')}</Button>
        </div>
      )}
      {phase === 'sending' ? <span role="status">{t('common.loading')}</span> : phase === 'waiting' || phase === 'paste' ? (
        <Button variant="secondary" onClick={() => void bridge.request({ action: 'cancelLogin', ...target }).catch(() => {})}>
          {t('common.cancel')}
        </Button>
      ) : (
        <>
          <Button variant="secondary" onClick={() => void start(false)}>{t(phase === 'failed' ? 'common.retry' : 'remoteHost.login')}</Button>
          <Button variant="ghost" onClick={() => void start(true)}>{t('remoteHost.manualLogin')}</Button>
        </>
      )}
    </SettingsRow>
  )
}

export function RemoteProviderLogins({ bridge, connection }: Props) {
  const t = useTranslation()
  if (!connection.hello?.capabilities.login) return <p role="alert">{t('remoteHost.loginGrant')}</p>
  return (
    <SettingsSection title={t('remoteHost.login')}>
      <SettingsGroup>
        {(Object.keys(accounts) as RemoteLoginProvider[]).map(provider => (
          <LoginRow key={provider} provider={provider} bridge={bridge} connection={connection} />
        ))}
      </SettingsGroup>
    </SettingsSection>
  )
}
