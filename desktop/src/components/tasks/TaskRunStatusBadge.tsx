import { CircleAlert, CircleCheck, CircleMinus, TimerOff } from 'lucide-react'
import type { TaskRun } from '@/types/task'
import { Badge } from '@/components/ui/Badge'
import { Spinner } from '@/components/ui/Spinner'
import { useTranslation } from '@/i18n'

const runIconProps = { size: 12, strokeWidth: 1.75, 'aria-hidden': true } as const

export function TaskRunStatusBadge({ status, review }: { status: string; review?: TaskRun['review'] }) {
  const t = useTranslation()
  if (review?.outcome === 'skipped') {
    return <Badge wrap icon={<CircleMinus {...runIconProps} />}>{t('tasks.reviewSkipped')}</Badge>
  }
  if (review?.outcome === 'uncertain' || review?.outcome === 'diverged') {
    return <Badge tone="warning" icon={<CircleAlert {...runIconProps} />}>{t('tasks.reviewBlocked')}</Badge>
  }
  switch (status) {
    case 'running':
      return <Badge tone="info" icon={<Spinner size={12} />}>{t('tasks.runStatus.running')}</Badge>
    case 'completed':
      return <Badge tone="success" icon={<CircleCheck {...runIconProps} />}>{t('tasks.runStatus.completed')}</Badge>
    case 'failed':
      return <Badge tone="danger" icon={<CircleAlert {...runIconProps} />}>{t('tasks.runStatus.failed')}</Badge>
    case 'timeout':
      return <Badge tone="danger" icon={<TimerOff {...runIconProps} />}>{t('tasks.runStatus.timeout')}</Badge>
    default:
      return <Badge>{t('session.activity.status.unknown')}</Badge>
  }
}
