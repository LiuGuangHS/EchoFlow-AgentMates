import { ArrowLeft } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { ErrorState } from '@/components/ui/ErrorState'
import { LoadingState } from '@/components/ui/LoadingState'
import { useTranslation } from '@/i18n'

type Props =
  | { error: string; retry?: () => void }
  | { backLabel: string; onBack: () => void }

export function ExtensionListFeedback(props: Props) {
  const t = useTranslation()
  if ('error' in props) {
    return (
      <ErrorState
        title={props.error}
        className={props.retry ? '[overflow-wrap:anywhere] [&_button]:min-h-11' : undefined}
        onRetry={props.retry}
        retryLabel={t('common.retry')}
      />
    )
  }
  return (
    <>
      <Button variant="ghost" className="min-h-11" onClick={props.onBack}
        icon={<ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />}>
        {props.backLabel}
      </Button>
      <LoadingState label={t('common.loading')} />
    </>
  )
}
