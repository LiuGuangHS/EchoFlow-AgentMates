import { Upload } from 'lucide-react'

type ComposerDropOverlayProps = {
  title: string
  description: string
  testId: string
}

export function ComposerDropOverlay({ title, description, testId }: ComposerDropOverlayProps) {
  return (
    <div
      data-testid={testId}
      className="glass-panel composer-drop-overlay pointer-events-none absolute inset-0 z-[var(--z-scrim)] flex items-center justify-center rounded-[inherit] p-4"
      aria-hidden="true"
    >
      <div className="composer-drop-hint flex max-w-[280px] items-center gap-3 rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] px-4 py-3 text-left shadow-[var(--shadow-dropdown)]">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-[var(--color-surface-container)] text-[var(--color-text-secondary)]">
          <Upload size={16} strokeWidth={1.75} />
        </span>
        <span className="min-w-0">
          <span className="block text-[13px] font-medium leading-5 text-[var(--color-text-primary)]">{title}</span>
          <span className="block text-xs leading-5 text-[var(--color-text-tertiary)]">{description}</span>
        </span>
      </div>
    </div>
  )
}
