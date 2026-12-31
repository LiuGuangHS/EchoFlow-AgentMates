import { useEffect, useRef, useState } from 'react'
import { readStoredH5Connection, saveAndVerifyH5Connection } from '../../lib/desktopRuntime'
import { isFormComposing, pickerInputHandlers } from '../../lib/ime'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Input } from '@/components/ui/Input'
import { BrandSeal } from '@/components/composite/BrandSeal'
import { useTranslation } from '../../i18n'

type H5ConnectionViewProps = {
  initialServerUrl?: string | null
  error?: string | null
  onConnected: () => void
}

export function H5ConnectionView({
  initialServerUrl,
  error: initialError,
  onConnected,
}: H5ConnectionViewProps) {
  const t = useTranslation()
  const [serverUrl, setServerUrl] = useState(initialServerUrl ?? '')
  const [token, setToken] = useState('')
  const [error, setError] = useState(initialError ?? '')
  const [submitting, setSubmitting] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const remembered = readStoredH5Connection()
  const retryToken = remembered.serverUrl === serverUrl.trim().replace(/\/$/, '') ? remembered.token : null

  useEffect(() => () => {
    pending.current?.abort()
    pending.current = null
  }, [])

  const cancelPending = () => {
    pending.current?.abort()
    pending.current = null
    setSubmitting(false)
  }

  const connect = async (form: HTMLFormElement | null, credential: string) => {
    if (pending.current || isFormComposing(form)) return
    const request = new AbortController()
    pending.current = request
    setSubmitting(true)
    setError('')

    try {
      await saveAndVerifyH5Connection(serverUrl, credential, request)
      if (!request.signal.aborted) onConnected()
    } catch (submitError) {
      if (request.signal.aborted) return
      setError(
        submitError instanceof Error ? submitError.message : t('h5Connect.failed'),
      )
    } finally {
      if (pending.current === request) {
        pending.current = null
        setSubmitting(false)
      }
    }
  }

  return (
    <div className="animate-screen-pop h-screen flex items-center justify-center bg-[var(--color-surface)] px-6">
      <Card
        as="section"
        radius="xl"
        surface="lowest"
        padding="lg"
        shadow="card"
        className="w-full max-w-md"
      >
        <div className="mb-5 flex flex-col items-center gap-3 text-center">
          <BrandSeal size="lg" />
          <h1 className="mt-1 text-[22px] font-semibold tracking-tight text-[var(--color-text-primary)]">
            {t('h5Connect.title')}
          </h1>
          <p className="text-[13px] leading-6 text-[var(--color-text-tertiary)]">
            {t('h5Connect.subtitle')}
          </p>
        </div>

        <form className="space-y-4" onSubmit={event => {
          event.preventDefault()
          void connect(event.currentTarget, token)
        }}>
          <Input
            label={t('h5Connect.serverUrl')}
            placeholder="https://chat.example.com"
            value={serverUrl}
            {...pickerInputHandlers({})}
            onChange={event => {
              cancelPending()
              setServerUrl(event.target.value)
              setToken('')
            }}
            autoComplete="url"
            required
          />
          <Input
            label={t('h5Connect.token')}
            type="password"
            placeholder="h5_..."
            value={token}
            {...pickerInputHandlers({})}
            onChange={event => {
              cancelPending()
              setToken(event.target.value)
            }}
            autoComplete="current-password"
            required
          />

          {error ? (
            <div
              role="alert"
              className="rounded-[var(--radius-md)] bg-[var(--color-error-container)] px-3 py-2 text-[13px] text-[var(--color-on-error-container)]"
            >
              {error}
            </div>
          ) : null}

          <Button type="submit" size="lg" className="w-full" loading={submitting}>
            {t('h5Connect.submit')}
          </Button>
          {retryToken && (
            <Button
              type="button"
              variant="secondary"
              className="w-full"
              disabled={submitting}
              onClick={event => void connect(event.currentTarget.form, retryToken)}
            >
              {t('common.retry')}
            </Button>
          )}
        </form>
      </Card>
    </div>
  )
}
