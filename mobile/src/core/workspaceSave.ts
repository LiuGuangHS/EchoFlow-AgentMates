import { Directory, type File } from 'expo-file-system'
import type { FocusedRequest } from './focusedRequests'
import type { downloadWorkspaceFile } from './workspaceDownload'

export function copyName(name: string, entries: { name: string }[]) {
  const taken = new Set(entries.map((entry) => entry.name.toLowerCase()))
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const extension = dot > 0 ? name.slice(dot) : ''
  let candidate = name
  for (let index = 1; taken.has(candidate.toLowerCase()); index++) {
    candidate = `${stem} (${index})${extension}`
  }
  return candidate
}

export async function saveFocusedWorkspaceFile(
  request: FocusedRequest,
  download: (signal: AbortSignal) => ReturnType<typeof downloadWorkspaceFile>
) {
  let directory: Directory
  try {
    directory = await Directory.pickDirectoryAsync()
  } catch (error) {
    // Android can wrap PickerCancelledException in a function error without the picker code.
    if (error && typeof error === 'object') {
      if ('code' in error && error.code === 'ERR_PICKER_CANCELLED') return
      if ('message' in error && typeof error.message === 'string' &&
          error.message.includes('The file picker was cancelled by the user')) return
    }
    throw new Error('无法打开文件夹选择器，请检查系统文件管理器后重试。')
  }
  if (!request.isCurrent()) return
  const { name, mimeType, bytes } = await download(request.signal)
  if (!request.isCurrent()) return

  let target: File
  let candidate: string
  let entries: (Directory | File)[]
  try {
    entries = directory.list()
    candidate = copyName(name, entries)
    target = directory.createFile(candidate, mimeType)
  } catch {
    throw new Error('无法在此文件夹新建文件，请选择其他文件夹。')
  }
  // 即使提供方复用文档或目录列表已过时，也不要写入或删除已有文件。
  if (entries.some((entry) => entry.uri === target.uri) || target.size > 0)
    throw new Error('目标文件已存在，请选择其他文件夹。')
  try {
    await target.write(bytes)
  } catch {
    try {
      target.delete()
    } catch {
      throw new Error('写入失败，所选文件夹中可能留有不完整的文件，请检查后重试。')
    }
    throw new Error('文件写入失败，请检查存储空间或选择其他文件夹。')
  }
  // 有些提供方的 URI 只有文档编号，不能当作文件名展示。
  return target.name === candidate ? `已保存到所选文件夹：${candidate}` : '已保存到所选文件夹'
}
