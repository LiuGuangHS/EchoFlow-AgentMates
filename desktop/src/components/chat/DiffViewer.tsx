import { useMemo } from 'react'
import ReactDiffViewer, { DiffMethod } from 'react-diff-viewer-continued'
import { Highlight } from 'prism-react-renderer'
import { codePrismTheme } from '@/theme/codePrismTheme'
import { FileCode } from 'lucide-react'
import { DetailCopyButton } from '@/components/chat/ChatDetailActions'
import { useTranslation } from '../../i18n'
import { useUIStore } from '../../stores/uiStore'
import { countDiffLines, type DiffLineCounts } from './toolCallPresentation'
import { MAX_HIGHLIGHT_LINE_LENGTH, MAX_PREVIEW_CHARS } from './toolTextPreview'

export type DiffViewerProps = {
  filePath: string
  oldString: string
  newString: string
  counts?: DiffLineCounts | null
}

function inferLanguage(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase()
  const langMap: Record<string, string> = {
    ts: 'typescript', tsx: 'tsx', js: 'javascript', jsx: 'jsx',
    cjs: 'javascript', mjs: 'javascript',
    py: 'python', rs: 'rust', go: 'go', rb: 'ruby',
    json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml',
    md: 'markdown', css: 'css', html: 'markup', xml: 'markup',
    sql: 'sql', sh: 'bash', bash: 'bash', zsh: 'bash',
  }
  return langMap[ext ?? ''] || 'text'
}

function highlightSyntax(str: string, language: string) {
  if (str.length > MAX_HIGHLIGHT_LINE_LENGTH) return <>{str}</>
  return (
    <Highlight theme={codePrismTheme} code={str} language={language}>
      {({ tokens, getTokenProps }) => (
        <>
          {tokens.map((line, i) => (
            <span key={i}>
              {line.map((token, key) => (
                <span key={key} {...getTokenProps({ token })} />
              ))}
            </span>
          ))}
        </>
      )}
    </Highlight>
  )
}

/**
 * Every colour is a theme token, so one palette serves both the library's light
 * and dark modes; leaving `dark` unset dropped ink themes onto its defaults.
 */
const diffPalette = {
  diffViewerBackground: 'var(--color-surface-container-lowest)',
  diffViewerColor: 'var(--color-code-fg)',
  addedBackground: 'var(--color-diff-added-bg)',
  addedColor: 'var(--color-code-fg)',
  removedBackground: 'var(--color-diff-removed-bg)',
  removedColor: 'var(--color-code-fg)',
  wordAddedBackground: 'var(--color-diff-added-word)',
  wordRemovedBackground: 'var(--color-diff-removed-word)',
  addedGutterBackground: 'var(--color-diff-added-bg)',
  removedGutterBackground: 'var(--color-diff-removed-bg)',
  gutterBackground: 'var(--color-surface-container-lowest)',
  gutterBackgroundDark: 'var(--color-surface-container-lowest)',
  highlightBackground: 'var(--color-diff-highlight-bg)',
  highlightGutterBackground: 'var(--color-diff-highlight-gutter)',
  codeFoldGutterBackground: 'var(--color-surface-container)',
  codeFoldBackground: 'var(--color-surface-container)',
  emptyLineBackground: 'var(--color-surface-container-lowest)',
  gutterColor: 'var(--color-text-secondary)',
  addedGutterColor: 'var(--color-diff-added-text)',
  removedGutterColor: 'var(--color-diff-removed-text)',
  codeFoldContentColor: 'var(--color-text-tertiary)',
  diffViewerTitleBackground: 'var(--color-diff-title-bg)',
  diffViewerTitleColor: 'var(--color-diff-title-color)',
  diffViewerTitleBorderColor: 'var(--color-diff-title-border)',
}

const diffStyles = {
  variables: {
    light: diffPalette,
    dark: diffPalette,
  },
  // The library pins the table to 1000px so long lines scroll sideways. In a
  // conversation that turned every diff into a horizontal scroller; lines wrap
  // at the column instead, which the content cell already supports.
  diffContainer: {
    minWidth: 'unset',
    borderRadius: '0',
    fontSize: '12px',
    lineHeight: '20px',
    fontFamily: 'var(--font-mono)',
    fontVariantLigatures: 'none',
  },
  line: {
    padding: '0',
  },
  gutter: {
    padding: '0 8px',
    minWidth: '36px',
    fontSize: '12px',
    fontVariantNumeric: 'tabular-nums',
    // The renderer otherwise halves line number opacity until mouse hover.
    pre: { opacity: 1 },
  },
  marker: {
    padding: '0 6px',
  },
  wordDiff: {
    padding: '1px 0',
    borderRadius: 'var(--radius-xs)',
  },
}

export function DiffCounts({ counts, additionsOnly }: { counts: DiffLineCounts | null; additionsOnly?: boolean }) {
  const t = useTranslation()
  if (!counts) {
    return <span className="shrink-0 text-xs text-[var(--color-text-secondary)]">{t('chat.diffCountUnavailable')}</span>
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[12px] tabular-nums">
      <span className="text-[var(--color-diff-added-text)]">+{counts.additions}</span>
      {additionsOnly ? null : <span className="text-[var(--color-diff-removed-text)]">−{counts.deletions}</span>}
    </span>
  )
}

/**
 * A file change as a block: a 32px head (path, `+N −N`, copy path) over a
 * unified diff with old/new line numbers.
 */
export function DiffViewer({ filePath, oldString, newString, counts }: DiffViewerProps) {
  const t = useTranslation()
  const theme = useUIStore((state) => state.theme)
  const language = inferLanguage(filePath)
  const plain = oldString.length + newString.length > MAX_PREVIEW_CHARS
  const totals = useMemo(
    () => counts === undefined ? countDiffLines(oldString, newString) : counts,
    [counts, oldString, newString],
  )
  // Give the file name the full path column before truncating it.
  const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  const directory = slash >= 0 ? filePath.slice(0, slash + 1) : ''
  const fileName = slash >= 0 ? filePath.slice(slash + 1) : filePath

  return (
    <div
      data-diff-block=""
      className="overflow-hidden rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)]"
    >
      <div className="flex min-h-8 items-center gap-2 border-b border-[var(--color-border)] bg-[var(--color-surface-container)] pl-2.5 pr-1.5 text-[12px] [[data-touch-h5]_&>button]:min-h-11 [[data-touch-h5]_&>button]:min-w-11">
        <FileCode size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />
        <span className="flex min-w-0 font-mono text-[12px]" title={filePath}>
          {directory ? <span className="min-w-0 truncate text-[var(--color-text-tertiary)]">{directory}</span> : null}
          <span className="max-w-full shrink-0 truncate text-[var(--color-text-primary)]">{fileName}</span>
        </span>
        <DiffCounts counts={totals} />
        <span className="flex-1" />
        <DetailCopyButton text={filePath} label={t('chat.copyPath')} />
      </div>

      <div className="max-h-[340px] overflow-auto">
        <ReactDiffViewer
          oldValue={oldString}
          newValue={newString}
          splitView={false}
          compareMethod={DiffMethod.WORDS}
          renderContent={plain ? undefined : (str) => highlightSyntax(str, language)}
          hideLineNumbers={false}
          hideSummary
          styles={diffStyles}
          useDarkTheme={theme === 'dark'}
        />
      </div>
    </div>
  )
}
