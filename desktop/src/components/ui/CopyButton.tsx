import { useLayoutEffect, useRef, useState, type PointerEventHandler, type ReactNode } from 'react'
import { copyTextToClipboard } from '@/lib/clipboard'

type Props = {
  text: string
  label?: string
  copiedLabel?: string
  failedLabel?: string
  displayLabel?: ReactNode
  displayCopiedLabel?: ReactNode
  displayFailedLabel?: ReactNode
  className?: string
  onPointerUp?: PointerEventHandler<HTMLButtonElement>
}

export function CopyButton({
  text,
  label = 'Copy',
  copiedLabel = 'Copied',
  failedLabel = 'Copy failed.',
  displayLabel,
  displayCopiedLabel,
  displayFailedLabel,
  className = '',
  onPointerUp,
}: Props) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const attempt = useRef(0)
  const timer = useRef<number | undefined>(undefined)

  useLayoutEffect(() => {
    setStatus('idle')
    return () => {
      attempt.current++
      window.clearTimeout(timer.current)
    }
  }, [text])

  const handleCopy = async () => {
    const current = ++attempt.current
    const copied = await copyTextToClipboard(text).catch(() => false)
    if (attempt.current !== current) return
    window.clearTimeout(timer.current)
    setStatus(copied ? 'copied' : 'failed')
    timer.current = window.setTimeout(() => setStatus('idle'), 1500)
  }

  const currentLabel = status === 'copied' ? copiedLabel : label
  const failure = status === 'failed' ? failedLabel : undefined
  const buttonText = {
    idle: displayLabel ?? label,
    copied: displayCopiedLabel ?? copiedLabel,
    failed: displayFailedLabel ?? failedLabel,
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      onPointerUp={onPointerUp}
      className={className}
      aria-label={currentLabel}
      aria-description={failure}
      title={failure ?? currentLabel}
    >
      {buttonText[status]}
    </button>
  )
}
