import { existsSync, readdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const WINDOWS_ABSOLUTE_PATH = /^(?:[a-zA-Z]:[\\/]|\\\\)/
export const TEST_FILE_PATTERN = /\.test\.[cm]?[jt]sx?$/

/** A test may print a child Bun runner's summary before the outer one. */
export function parseBunTestFileCount(output: string) {
  const match = output.match(/(?:^|\n)Ran \d+ tests? across (\d+) files?\.(?: \[[^\r\n]+\])?\s*$/)
  return match ? Number(match[1]) : null
}

/** Server shards and root LCOV must start from the same sorted, repository-relative paths. */
export function collectRootTestFiles(
  rootDir: string,
  pattern: RegExp,
  excluded: ReadonlySet<string>,
  skillsOnly = false,
) {
  const files: string[] = []
  function walk(directory: string) {
    for (const entry of readdirSync(join(rootDir, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`
      if (entry.isDirectory()) {
        walk(path)
      } else if (entry.isFile() && pattern.test(path) && !excluded.has(path)) {
        files.push(path)
      }
    }
  }

  walk(skillsOnly ? 'src/skills' : 'src')
  if (!skillsOnly && existsSync(join(rootDir, 'tests'))) walk('tests')
  return files.sort()
}

/**
 * Root explicit Bun test filters so Bun does not scan the whole repository.
 * Unrooted filters can retain enough directory descriptors on macOS to break
 * subprocess output capture: https://github.com/oven-sh/bun/issues/32067
 */
export function rootBunTestFilter(filter: string): string {
  if (
    filter.startsWith('./') ||
    filter.startsWith('../') ||
    isAbsolute(filter) ||
    WINDOWS_ABSOLUTE_PATH.test(filter)
  ) {
    return filter
  }
  return `./${filter}`
}
