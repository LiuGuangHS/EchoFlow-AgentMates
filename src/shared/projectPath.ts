const WINDOWS_DRIVE_PATH_PATTERN = /^[a-zA-Z]:(?:\/|$)/
const WINDOWS_UNC_PATH_PATTERN = /^\/\/[^/]/

/**
 * Windows 盘符路径（`C:\` / `D:/`）或 UNC 路径（`\\server\share`）。
 * 这两类路径在文件系统上大小写不敏感，比较时需要折叠大小写。
 */
export function isWindowsPathLike(pathLike: string): boolean {
  const withSlashes = pathLike.replace(/\\/g, '/')
  return WINDOWS_DRIVE_PATH_PATTERN.test(withSlashes) || WINDOWS_UNC_PATH_PATTERN.test(withSlashes)
}

/**
 * 路径比较 key。统一分隔符、去尾斜杠；Windows 盘符与 UNC 路径折叠大小写，
 * POSIX 路径保持大小写敏感（`/Foo` 与 `/foo` 是不同目录）。需要保留显示
 * 大小写时仍用 `normalizePathForCompare`。
 */
export function normalizePathKey(pathLike: string): string {
  const withSlashes = pathLike.replace(/\\/g, '/')
  const isUnc = WINDOWS_UNC_PATH_PATTERN.test(withSlashes)
  if (!isUnc && !WINDOWS_DRIVE_PATH_PATTERN.test(withSlashes)) {
    const normalized = withSlashes.replace(/\/+$/, '')
    // POSIX 根 `/` 与仅由斜杠组成的路径保留为 `/`。
    return normalized || (withSlashes ? '/' : '')
  }
  let normalized: string
  if (isUnc) {
    // 保留 UNC 前导 `//`，只折叠其后的重复分隔符。
    normalized = `//${withSlashes.slice(2).replace(/\/{2,}/g, '/')}`
  } else {
    normalized = withSlashes.replace(/\/{2,}/g, '/')
  }
  normalized = normalized.replace(/\/+$/, '')
  if (/^[a-zA-Z]:$/.test(normalized)) normalized = `${normalized}/`
  return normalized.toLowerCase()
}
