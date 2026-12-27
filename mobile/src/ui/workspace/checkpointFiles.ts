import { splitPath } from '../../core/changesView'
import type { Checkpoint } from '../../core/operations'
import { relativePath } from '../chat/steps'
import type { ChangedRow } from '../files/filesModel'

// 检查点可能记录绝对路径。列表按项目展示，读取差异仍用该轮记录的原路径。
export function checkpointPath(path: string, checkpoint?: Checkpoint & { workDir?: string }) {
  return relativePath(path, checkpoint?.workDir)
}

export function checkpointRow(row: ChangedRow, checkpoint: Checkpoint) {
  const path = checkpointPath(row.path, checkpoint)
  return path === row.path ? row : { ...row, path, ...splitPath(path) }
}
