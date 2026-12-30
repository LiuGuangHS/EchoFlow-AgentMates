import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { parseExpertiseSelection, type ExpertiseId, type ExpertiseSelection } from '../../../../src/shared/expertise'
import { normalizePathKey } from '../../../../src/shared/projectPath'
import { desktopUiPreferencesApi } from '@/api/desktopUiPreferences'
import { sessionsApi } from '@/api/sessions'
import { Button } from '@/components/ui/Button'
import { useTranslation } from '@/i18n'
import {
  connectExpertise,
  newSessionExpertise,
  updateExpertisePreferences,
  useExpertiseStore,
} from '@/stores/expertiseStore'
import { useSessionCliRuntimeStore, usesBundledCli } from '@/stores/sessionCliRuntimeStore'
import { useChatStore } from '@/stores/chatStore'
import { useUIStore } from '@/stores/uiStore'
import { ExpertiseSelector } from './ExpertiseSelector'

type Props = {
  enabled: boolean
  project?: string
  projectPending?: boolean
  sessionId?: string
  draftRevision?: number
  compact: boolean
  disabled: boolean
}

type SessionValue = {
  key: string
  selection?: ExpertiseSelection
  saving?: boolean
  failed?: boolean
}

// A composer may unmount and reopen before its last click has reached disk.
// Only retain in-flight writes. Reopening a session loads its authoritative value.
const writes = new Map<string, Promise<ExpertiseSelection>>()

async function readSessionSelection(sessionId: string) {
  try {
    return parseExpertiseSelection((await sessionsApi.getExpertise(sessionId)).expertise)
  } catch {
    return undefined
  }
}

function saveSession(key: string, id: string, previous: ExpertiseSelection, next: ExpertiseSelection) {
  const scope = useExpertiseStore.getState().scope
  const pending = writes.get(key)
  const request = (async () => {
    const confirmed = pending ? await pending : previous
    if (scope !== useExpertiseStore.getState().scope) throw new Error('Desktop connection changed')
    const saved = parseExpertiseSelection((await sessionsApi.updateExpertise(id, next, confirmed)).expertise)
    if (!saved) throw new Error('Invalid session expertise')
    return saved
  })()
  writes.set(key, request)
  const finish = () => {
    if (writes.get(key) === request) writes.delete(key)
  }
  void request.then(finish, finish)
  return request
}

export function useComposerExpertise({ enabled, project, projectPending, sessionId, draftRevision, compact, disabled }: Props) {
  const t = useTranslation()
  const { preferences, scope, status } = useExpertiseStore()
  // A connection can change before React unmounts its menu or runs effect cleanup.
  const isCurrentConnection = useCallback(() => scope === useExpertiseStore.getState().scope, [scope])
  const bundled = useSessionCliRuntimeStore(state => usesBundledCli(state, sessionId))
  const switching = useSessionCliRuntimeStore(state => !!sessionId && state.statusBySessionId[sessionId] === 'pending')
  const available = enabled && status !== 'disabled'
  const active = available && bundled
  const projectKey = project ? normalizePathKey(project) : undefined
  const draftKey = `${scope}:draft:${draftRevision ?? 0}`
  const [draft, setDraft] = useState<{ key: string; selection: ExpertiseSelection }>()
  const defaults = useMemo(() => newSessionExpertise(preferences, projectKey), [preferences, projectKey])
  const [session, setSession] = useState<SessionValue>()
  const [retry, setRetry] = useState(0)
  const key = active && preferences && sessionId ? `${scope}:session:${sessionId}` : undefined

  const activeKey = useRef<string | undefined>(undefined)
  useEffect(() => {
    activeKey.current = key
    if (!key || !sessionId) {
      setSession(undefined)
      return
    }
    let cancelled = false
    setSession({ key })
    const load = async () => {
      await writes.get(key)?.catch(() => {})
      if (cancelled || !isCurrentConnection()) return
      const selection = await readSessionSelection(sessionId)
      if (!cancelled && isCurrentConnection()) setSession(selection ? { key, selection } : { key, failed: true })
    }
    void load()
    return () => {
      cancelled = true
      activeKey.current = undefined
    }
  }, [key, sessionId, retry, isCurrentConnection])

  const restored = useChatStore(state => sessionId ? state.sessions[sessionId]?.composerExpertise : undefined)
  const current = key && session?.key === key ? session : undefined
  const draftSelection = draft?.key === draftKey ? draft.selection : undefined
  const selection = !active ? undefined : sessionId ? restored ?? current?.selection
    : draftSelection ?? defaults

  // A branch or directory change replaces the empty session. A one-message
  // fallback can be sent without a saved selection, but cannot replace it.
  const selectionForReplacement = useCallback(async () => {
    if (!sessionId || !isCurrentConnection()) throw new Error(t('expertise.loadFailed'))
    const saved = current?.selection ?? await readSessionSelection(sessionId)
    if (!saved || !isCurrentConnection()) throw new Error(t('expertise.loadFailed'))
    return saved
  }, [current?.selection, isCurrentConnection, sessionId, t])

  function onChange(ids: ExpertiseId[]) {
    if (!isCurrentConnection()) return
    const next: ExpertiseSelection = { version: 1, ids }
    if (!sessionId) {
      setDraft({ key: draftKey, selection: next })
      return
    }
    if (restored) {
      useChatStore.getState().setComposerExpertise(sessionId, next)
      return
    }
    if (!key || !current?.selection) return
    setSession({ key, selection: next, saving: true })
    const request = saveSession(key, sessionId, current.selection, next)
    void request.then(
      confirmed => setSession(value => value?.selection === next ? { key, selection: confirmed } : value),
      error => {
        if (activeKey.current !== key || writes.has(key) || !isCurrentConnection()) return
        useUIStore.getState().addToast({
          type: 'error',
          message: t(error?.status === 409 ? 'expertise.conflict' : 'expertise.saveFailed'),
        })
        setSession(value => value?.selection === next ? { key, failed: true } : value)
        setRetry(value => value + 1)
      },
    )
  }

  // Switching from installed to bundled must also wait for the runtime receipt.
  if (!active) return { control: null, blocked: available && switching, selection: undefined }
  if (status === 'failed' || (current?.failed && !restored)) {
    // A failed desktop read also prevents loading the session's saved selection.
    // Keep retry reachable for a recovered edit, even if it already carries IDs.
    const generalOnce = restored?.ids.length === 0
    const label = `${t('expertise.loadFailed')} · ${t('common.retry')}`
    const reload = () => {
      if (!isCurrentConnection()) return
      if (status === 'failed') void connectExpertise(desktopUiPreferencesApi.getPreferences())
      else setRetry(value => value + 1)
    }
    return {
      control: (
        <>
          <Button
            variant="ghost"
            size="sm"
            icon={<RotateCcw aria-hidden="true" size={14} strokeWidth={1.75} />}
            title={label}
            aria-label={label}
            onClick={reload}
            disabled={disabled}
          >
            {t('expertise.label')}
          </Button>
          {sessionId && (
            <Button
              variant={generalOnce ? 'tonal' : 'secondary'}
              size="sm"
              disabled={disabled || generalOnce}
              aria-pressed={generalOnce}
              aria-label={t('expertise.messageTrigger', { selection: t('expertise.general') })}
              title={t('expertise.messageTrigger', { selection: t('expertise.general') })}
              onClick={() => {
                if (isCurrentConnection()) useChatStore.getState().setComposerExpertise(sessionId, { version: 1, ids: [] })
              }}
            >
              {t('expertise.general')}
            </Button>
          )}
        </>
      ),
      blocked: switching || (!!sessionId && !generalOnce),
      selectionForReplacement,
      selection: undefined,
    }
  }

  const waitingForSession = !!sessionId && status === 'ready' && !current?.selection && !current?.failed
  // Opening a workspace can create the session before the repository lookup
  // finishes. Only a draft inheriting project defaults needs that lookup.
  const waitingForProject = !!projectPending && !draftSelection && !!preferences &&
    Object.keys(preferences.projects).length > 0
  const loading = switching || status === 'loading' || waitingForSession || waitingForProject
  return {
    control: (
      <ExpertiseSelector
        key={key ?? draftKey}
        thisMessageOnly={!!restored}
        value={selection?.ids ?? []}
        onChange={onChange}
        preferences={preferences}
        onUpdate={async change => {
          if (isCurrentConnection()) await updateExpertisePreferences(change)
        }}
        projectKey={projectKey}
        compact={compact}
        disabled={disabled || loading}
      />
    ),
    blocked: loading || !!current?.saving,
    selectionForReplacement,
    selection,
  }
}
