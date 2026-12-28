import { randomUUID } from 'expo-crypto'
import { getDocumentAsync } from 'expo-document-picker'
import { Directory, File, FileMode, Paths } from 'expo-file-system'
import type { ApiClient } from './client'
import { phoneId, projectDirectory } from './localRuntime'
import { projectNameFromPath } from './newTask'
import { sessionPath } from './operations'
import type { Session } from './types'
import { copyName } from './workspaceSave'

function validName(name: string) {
  return name.trim().length > 0 && name !== '.' && name !== '..' && !/[\\/\u0000-\u001f]/.test(name)
}

async function copyBytes(source: File, target: File, signal: AbortSignal) {
  const reader = source.open(FileMode.ReadOnly)
  try {
    const writer = target.open(FileMode.WriteOnly)
    try {
      while (!signal.aborted) {
        const chunk = await reader.readBytes(256 * 1024)
        if (!chunk.length) break
        await writer.writeBytes(chunk)
      }
    } finally {
      writer.close()
    }
  } finally {
    reader.close()
  }
}

export async function importWorkspaceFile(
  client: ApiClient,
  { id, phoneProject, workDir, path }: { id: string; phoneProject: string; workDir: string; path: string },
  signal: AbortSignal
) {
  if (signal.aborted) return
  if (
    client.host.id !== phoneId || !phoneProject.startsWith('/') ||
    (workDir !== phoneProject && projectDirectory(phoneProject, projectNameFromPath(workDir)) !== workDir) ||
    (path && !path.split('/').every(validName))
  )
    throw new Error('请重新打开本机项目后导入。')

  const selection = await getDocumentAsync({ copyToCacheDirectory: true, multiple: false })
    .catch(() => { throw new Error('无法读取所选文件，请检查文件和存储空间后重试。') })
  if (selection.canceled) return
  const asset = selection.assets[0]
  if (!asset) return
  const source = new File(asset.uri)
  try {
    if (signal.aborted) return
    if (!validName(asset.name)) throw new Error('文件名无效，请重命名后再导入。')
    // 选择器可能长时间停留在别的应用，写入前用原会话重新核对项目和目录。
    const session = sessionPath(id)
    const current = await client.get<Session>(session + '/summary', { signal })
    if (current.id !== id || current.workDir !== workDir || !current.workDirExists)
      throw new Error('项目已变更，请重新打开项目后导入。')
    const tree = await client.get<{ state: string; path: string }>(
      session + '/workspace/tree?path=' + encodeURIComponent(path), { signal }
    )
    if (signal.aborted) return
    if (tree.state !== 'ok' || tree.path !== path) throw new Error('当前目录不可用，请刷新后重试。')

    const directory = new Directory('file:///', workDir, path)
    const name = await saveCopy(source, directory, asset.name, asset.size ?? source.size, signal)
    return path ? path + '/' + name : name
  } finally {
    // 仅清理本次选择器生成的缓存副本，系统也可能已回收它。
    try {
      if (source.parentDirectory.uri === new Directory(Paths.cache, 'DocumentPicker').uri) source.delete()
    } catch {}
  }
}

async function saveCopy(source: File, directory: Directory, fileName: string, size: number, signal: AbortSignal) {
  const temporaryName = '.import-' + randomUUID() + '.tmp'
  let pending: File | undefined
  try {
    // Android 本机项目位于 noBackupFilesDir。通过已有目录创建临时文件，写完后在同一目录改名。
    if (directory.list().some(entry => entry.name === temporaryName)) throw new Error()
    const file = directory.createFile(temporaryName, null)
    if (file.name !== temporaryName || file.size !== 0) throw new Error()
    pending = file
    await copyBytes(source, file, signal)
    if (signal.aborted || file.size !== size) throw new Error()
    const name = copyName(fileName, directory.list())
    file.rename(name)
    return name
  } catch {
    try {
      if (pending?.name === temporaryName) pending.delete()
    } catch {
      throw new Error('导入失败，当前目录可能留有不完整的临时文件。')
    }
    throw new Error('文件写入失败，请检查存储空间和目标目录后重试。')
  }
}
