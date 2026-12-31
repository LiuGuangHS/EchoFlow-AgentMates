import { phoneProjectDirectory } from '../../../../src/shared/phoneWorkspace'
import { matchPromptCommand } from '../../../../src/shared/promptCommand'
import { phoneId } from '../../core/localRuntime'
import { newTaskDraftKey } from '../../core/newTask'
import type { Drafts } from '../../state/storage'
import type { Creation } from '../../state/nativeTaskDrafts'
import { clearParkedComposer, composerLifetime, parkedComposer, saveComposerDraft, saveNewTaskDraft } from '../chat/queue'

// 只记住本机最近编辑的入口，正文和材料仍只保存在各自的原生草稿中。
const phoneSelection = phoneId + ':active:new'

/** 未选目录时续写最近的本机稿，旧本机稿按随稿保存的项目名匹配。 */
export function findTaskDraft(drafts: Pick<Drafts, 'get'> & Partial<Pick<Drafts, 'native'>>, host: string, dir?: string, root?: string) {
  const native = drafts.native?.(host)
  const hasDraft = (key: string) => drafts.get(key) || parkedComposer(key) || native?.get(key) || native?.created(key)
  const legacy = newTaskDraftKey(host)
  const latest = host === phoneId ? drafts.get(phoneSelection) ?? native?.active ?? legacy : legacy
  const key = dir ? newTaskDraftKey(host, dir) : latest
  if (hasDraft(key)) return { key, dir }
  if (host !== phoneId || !dir || !hasDraft(legacy)) return
  const name = parkedComposer(legacy)?.project ?? ''
  if (root && phoneProjectDirectory(root, name) === dir) return { key: legacy, dir }
  if (latest === legacy) return { key: legacy, dir: undefined }
}

export function taskDraftStore(drafts: Drafts, hostId: string) {
  const owner = composerLifetime(hostId)
  const native = drafts.native?.(hostId)

  // 无私有工作区存储的旧版仍在同一进程内找回。
  const requestKey = (key: string) => `${hostId}:creating:${key}`
  const requestId = (key: string) => native?.get(key)?.creation?.requestId ?? drafts.get(requestKey(key))
  function setRequestId(key: string, id?: string, creation?: Creation) {
    if (owner.aborted) return
    native?.setCreation(key, creation)
    if (id) drafts.set(requestKey(key), id)
    else drafts.delete(requestKey(key))
  }

  function read(key: string) {
    const parked = parkedComposer(key)
    const draft = drafts.get(key) ?? ''
    const selectedCommand = matchPromptCommand(draft, parked?.selectedCommand)
    return {
      key, parked, draft, selectedCommand,
      commandTarget: selectedCommand ? parked?.commandTarget : undefined,
      project: parked?.project ?? '',
      attachments: parked?.attachments ?? [],
      references: parked?.references ?? [],
      team: parked?.team ?? false,
    }
  }
  type Draft = ReturnType<typeof read>

  function current(value: Draft) {
    return !owner.aborted && parkedComposer(value.key) === value.parked &&
      (drafts.get(value.key) ?? '') === value.draft
  }

  function clear(key: string) {
    if (owner.aborted) return
    native?.clear(key, native.get(key))
    setRequestId(key)
    drafts.delete(key)
    clearParkedComposer(key)
    if (hostId === phoneId) selectPhone(key, false)
  }

  function save<T extends Draft & { path?: string }>(value: T) {
    const { key } = value
    if (owner.aborted || (native && !native.ready)) return value
    const parked = saveNewTaskDraft(key, value, drafts)
    if (parked || native?.get(key)?.creation) native?.save(key, value)
    else native?.clear(key, native.get(key))
    if (hostId === phoneId) selectPhone(key, !!parked)
    return { ...value, parked }
  }

  function selectPhone(key: string, hasDraft: boolean) {
    if (hasDraft) drafts.set(phoneSelection, key)
    else if (drafts.get(phoneSelection) === key) drafts.delete(phoneSelection)
  }

  // 从面板选项目决定草稿归属。编辑器里主动改名只修改执行目标，不搬动或覆盖另一稿。
  function load(path: string, root?: string, resume = false) {
    const saved = findTaskDraft(drafts, hostId, path, root)
    // An explicit native launch can resume an unlisted project. Never divert a generic workspace route.
    const latest = !path && !saved && resume ? native?.active ?? native?.created()?.origin : undefined
    // 明确从项目进入时不能携带另一个目录的旧稿。
    const key = latest ?? (saved && (!path || saved.dir === path) ? saved.key : newTaskDraftKey(hostId, path))
    const selected = { ...read(key), path: path || native?.get(key)?.path || native?.created(key)?.path || '' }
    if (hostId !== phoneId || !root || !path) return selected
    const project = path.startsWith(root + '/') ? path.slice(root.length + 1) : ''
    return { ...selected, project }
  }

  function openPhone(path: string, root: string) {
    const value = load(path, root)
    if (value.project !== (value.parked?.project ?? '')) return save(value)
    selectPhone(value.key, !!(value.draft || value.parked))
    return value
  }

  async function transfer(value: Draft, sessionId: string, workDir: string | undefined, team: boolean) {
    if (!native || !current(value)) return
    const next = native.transfer(value.key, sessionId, workDir, team)
    if (!next) return 'occupied' as const
    clear(value.key)
    const target = hostId + ':' + sessionId
    saveComposerDraft(target, {
      draft: value.draft, attachments: value.attachments, references: value.references, team, firstDraft: next,
    }, drafts)
    const parked = parkedComposer(target)
    const committed = await native.flush(target)
    if (owner.aborted || native.get(target) !== next || native.get(value.key) ||
        parkedComposer(target) !== parked || (drafts.get(target) ?? '') !== value.draft) return
    return committed ? 'stored' as const : 'failed' as const
  }

  return { owner, native, current, clear, save, load, read, openPhone, requestId, setRequestId, transfer }
}
