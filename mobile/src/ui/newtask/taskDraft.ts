import { phoneProjectDirectory } from '../../../../src/shared/phoneWorkspace'
import { matchPromptCommand } from '../../../../src/shared/promptCommand'
import { phoneId } from '../../core/localRuntime'
import { newTaskDraftKey } from '../../core/newTask'
import type { Drafts } from '../../state/storage'
import { clearParkedComposer, composerLifetime, parkedComposer, saveNewTaskDraft } from '../chat/queue'

// 只记住本机最近编辑的入口，正文和材料仍只保存在各自的原生草稿中。
const phoneSelection = phoneId + ':active:new'

/** 未选目录时续写最近的本机稿，旧本机稿按随稿保存的项目名匹配。 */
export function findTaskDraft(drafts: Pick<Drafts, 'get'>, host: string, dir?: string, root?: string) {
  const hasDraft = (key: string) => drafts.get(key) || parkedComposer(key)
  const legacy = newTaskDraftKey(host)
  const latest = host === phoneId ? drafts.get(phoneSelection) ?? legacy : legacy
  const key = dir ? newTaskDraftKey(host, dir) : latest
  if (hasDraft(key)) return { key, dir }
  if (host !== phoneId || !dir || !hasDraft(legacy)) return
  const name = parkedComposer(legacy)?.project ?? ''
  if (root && phoneProjectDirectory(root, name) === dir) return { key: legacy, dir }
  if (latest === legacy) return { key: legacy, dir: undefined }
}

export function taskDraftStore(drafts: Drafts, hostId: string) {
  const owner = composerLifetime(hostId)

  // 与原生稿共用内存和设备清理周期。换页保留请求号，替换草稿时一并失效。
  const requestKey = (key: string) => `${hostId}:creating:${key}`
  const requestId = (key: string) => drafts.get(requestKey(key))
  function setRequestId(key: string, id?: string) {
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
    setRequestId(key)
    drafts.delete(key)
    clearParkedComposer(key)
    if (hostId === phoneId) selectPhone(key, false)
  }

  function save<T extends Draft>(value: T) {
    const { key } = value
    const parked = saveNewTaskDraft(key, value, drafts)
    if (hostId === phoneId) selectPhone(key, !!parked)
    return { ...value, parked }
  }

  function selectPhone(key: string, hasDraft: boolean) {
    if (hasDraft) drafts.set(phoneSelection, key)
    else if (drafts.get(phoneSelection) === key) drafts.delete(phoneSelection)
  }

  // 从面板选项目决定草稿归属。编辑器里主动改名只修改执行目标，不搬动或覆盖另一稿。
  function load(path: string, root?: string) {
    const saved = findTaskDraft(drafts, hostId, path, root)
    // 明确从项目进入时不能携带另一个目录的旧稿。
    const key = saved && saved.dir === path ? saved.key : newTaskDraftKey(hostId, path)
    const selected = read(key)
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

  return { owner, current, clear, save, load, read, openPhone, requestId, setRequestId }
}
