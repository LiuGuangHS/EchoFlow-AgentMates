import { useEffect, useRef, useState } from 'react'
import { MonitorUp } from 'lucide-react'
import { api, ApiError } from '@/api/client'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { Input } from '@/components/ui/Input'
import { MobileBottomSheet } from '@/components/ui/MobileBottomSheet'
import { SelectField } from '@/components/ui/SelectField'
import { useTranslation, type TranslationKey } from '@/i18n'
import { getPhoneWorkspace, type PhoneWorkspace } from '@/lib/phoneWorkspace'
import { useChatStore } from '@/stores/chatStore'
import { useWorkspaceContentStore } from '@/stores/workspaceContentStore'
import { isPhoneWorkspaceSession } from '../../../../src/shared/phoneWorkspace'
import {
  handoffFileVersion, handoffLineCount, handoffRoute, isHandoffTarget, isHandoffTicket, type HandoffTarget, type HandoffTicket,
} from '../../../../src/shared/workspaceHandoff'

type Props = {
  phone: PhoneWorkspace
  sessionId: string
  file?: { path: string; line: number }
  review?: boolean
}

function recentMessages(sessionId: string) {
  const messages = useChatStore.getState().sessions[sessionId]?.messages ?? []
  const clock = new Intl.DateTimeFormat(document.documentElement.lang || 'en', {
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
  const options: { value: string; role: TranslationKey; label: string }[] = []
  for (let i = messages.length - 1; i >= 0 && options.length < 12; i--) {
    const message = messages[i]!
    if (message.type !== 'user_text' && message.type !== 'assistant_text') continue
    const value = message.transcriptMessageId
    if (!isPhoneWorkspaceSession(value) || options.some(option => option.value === value)) continue
    const preview = message.content.slice(0, 100).replace(/\s+/g, ' ').trim()
    if (!preview) continue
    const role = message.type === 'user_text' ? 'trajectory.kind.user' : 'trajectory.kind.assistant'
    const date = new Date(message.timestamp)
    const label = Number.isFinite(date.getTime()) ? clock.format(date) + ' · ' + preview : preview
    options.push({ value, role, label })
  }
  return options
}

export function PhoneHandoff(props: Props) {
  const { phone, sessionId, file, review } = props
  const t = useTranslation()
  const [open, setOpen] = useState(false)
  if (!phone.handoff || !phone.connected || phone.projectRoot || !isPhoneWorkspaceSession(sessionId)) return null
  return (
    <>
      <IconButton label={t('workspace.handoff.send')} size="2xl" tone="secondary"
        icon={<MonitorUp size={20} strokeWidth={1.75} aria-hidden="true" />} onClick={() => setOpen(true)} />
      {open && <HandoffSheet key={JSON.stringify([sessionId, file?.path, review])} {...props} close={() => setOpen(false)} />}
    </>
  )
}

function HandoffSheet({ phone, sessionId, file, review = false, close }: Props & { close(): void }) {
  const t = useTranslation()
  const [messages] = useState(() => file || review ? [] : recentMessages(sessionId))
  const [messageId, setMessageId] = useState('')
  const current = useWorkspaceContentStore(state => file && state.getFile(sessionId, file.path))
  const [preview] = useState(current)
  const [lineLimit] = useState(() => handoffLineCount(preview?.content ?? ''))
  const [version, setVersion] = useState<string>()
  const [line, setLine] = useState(String(file?.line ?? 1))
  const [ticket, setTicket] = useState<HandoffTicket>()
  const [status, setStatus] = useState<TranslationKey>()
  const [sending, setSending] = useState(false)
  const request = useRef<AbortController | null>(null)
  const consumed = useRef(false)

  useEffect(() => {
    const controller = new AbortController()
    request.current = controller
    void Promise.all([
      api.post<unknown>(handoffRoute + '/prepare', { sessionId, review }, {
        signal: controller.signal, timeout: 15_000,
      }),
      preview?.size !== undefined && typeof preview.content === 'string'
        ? handoffFileVersion(preview.content, preview.size, preview.version) : undefined,
    ]).then(([result, digest]) => {
      if (controller.signal.aborted) return
      if (!isHandoffTicket(result) || result.sessionId !== sessionId || !!result.snapshot !== review) {
        setStatus('workspace.handoff.unavailable')
        return
      }
      setVersion(digest)
      setTicket(result)
    }).catch(error => {
      if (!controller.signal.aborted) setStatus(error instanceof ApiError && error.status === 409
        ? 'workspace.handoff.stale' : 'workspace.handoff.unavailable')
    })
    return () => controller.abort()
  }, [sessionId, review, preview])

  const target: HandoffTarget = file ? { kind: 'file', path: file.path, line: Number(line), ...(version !== undefined && { version }) }
    : review ? { kind: 'review', snapshot: ticket?.snapshot ?? '' }
    : messageId ? { kind: 'message', messageId } : { kind: 'session' }
  const stale = file && (current !== preview || preview?.watchPath !== file.path || !lineLimit)
  const notice = status ?? (stale && !sending ? 'workspace.handoff.stale' : undefined)
  const available = !!ticket && !notice && isHandoffTarget(sessionId, target) &&
    (target.kind !== 'file' || target.line <= lineLimit)

  async function send() {
    const signal = request.current?.signal
    if (!signal || signal.aborted || !available || consumed.current || !ticket || phone !== getPhoneWorkspace()) return
    if (ticket.expiresAt <= Date.now() || (file && preview !== useWorkspaceContentStore.getState().getFile(sessionId, file.path))) {
      return setStatus('workspace.handoff.stale')
    }
    consumed.current = true
    setSending(true)
    try {
      const { hostId, id } = ticket
      const result = await api.post<{ sent: boolean }>(handoffRoute, { hostId, id, sessionId, target }, { signal, timeout: 15_000 })
      if (!signal.aborted) setStatus(result?.sent === true ? 'workspace.handoff.sent' : 'workspace.handoff.uncertain')
    } catch (error) {
      if (!signal.aborted) setStatus(error instanceof ApiError && error.status === 409
        ? 'workspace.handoff.stale' : 'workspace.handoff.uncertain')
    } finally {
      if (!signal.aborted) setSending(false)
    }
  }

  const title = t('workspace.handoff.to', { device: phone.name })
  // Keep the newest option first, but number the snapshot in conversation order.
  const messageOptions = messages.map(({ value, role, label }, index) => ({
    value,
    label: `${messages.length - index}. ${t(role)} · ${label}`,
  }))
  return (
    <MobileBottomSheet open title={title} ariaLabel={title} onClose={close} closeLabel={t('common.close')}
      panelClassName="[&>div:first-child_button]:min-h-11 [&>div:first-child_button]:min-w-11"
      contentClassName="flex flex-col gap-3 px-4 pb-4 text-sm text-[var(--color-text-primary)]">
      {notice ? (
        <p role={notice === 'workspace.handoff.sent' ? 'status' : 'alert'}>{t(notice)}</p>
      ) : (
        <>
          <p className="text-[var(--color-text-secondary)]">{t('workspace.handoff.hint')}</p>
          {file ? (
            <>
              <p className="break-all">{file.path}</p>
              <Input label={t('workspace.handoff.line')} type="number" size="xl" inputMode="numeric" min={1}
                max={lineLimit} value={line} disabled={sending} onChange={event => setLine(event.currentTarget.value)} />
            </>
          ) : messages.length ? (
            <SelectField label={t('workspace.handoff.recent')} size="xl" value={messageId} onChange={setMessageId}
              disabled={sending} options={[{ value: '', label: t('workspace.handoff.session') }, ...messageOptions]} />
          ) : <p>{t(review ? 'workspace.handoff.review' : 'workspace.handoff.session')}</p>}
          <Button className="min-h-11" loading={sending || !ticket} disabled={!available} onClick={() => void send()}>
            {t('common.send')}
          </Button>
        </>
      )}
    </MobileBottomSheet>
  )
}
