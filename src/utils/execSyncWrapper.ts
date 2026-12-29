import { type ExecFileSyncOptions, execFileSync } from 'child_process'
import { execaSync } from 'execa'
import { slowLogging } from './slowOperations.js'

type ExecOptions = Omit<ExecFileSyncOptions, 'shell'>
type StdioWithStdout<Mode> = Mode | [unknown, Mode, ...unknown[]]
type CapturedOptions = ExecOptions & {
  stdio?: StdioWithStdout<'pipe' | 'overlapped'>
}

/**
 * @deprecated Use async alternatives when possible. Sync exec calls block the event loop.
 */
export function execSync_DEPRECATED(
  file: string,
  args: readonly string[],
  options: ExecOptions & { stdio: StdioWithStdout<'inherit' | 'ignore'> },
): null
export function execSync_DEPRECATED(
  file: string,
  args: readonly string[],
  options: CapturedOptions & { encoding: BufferEncoding },
): string
export function execSync_DEPRECATED(
  file: string,
  args: readonly string[],
  options?: CapturedOptions & { encoding?: 'buffer' | null },
): Buffer
export function execSync_DEPRECATED(
  file: string,
  args: readonly string[],
  options?: ExecOptions,
): Buffer | string | null
export function execSync_DEPRECATED(
  file: string,
  args: readonly string[],
  options?: ExecOptions,
): Buffer | string | null {
  if (typeof file !== 'string' || !file.trim() || file.includes('\0')) {
    throw new TypeError('Expected a non-empty executable without null bytes')
  }
  if (
    !Array.isArray(args) ||
    args.some(arg => typeof arg !== 'string' || arg.includes('\0'))
  ) {
    throw new TypeError('Expected an array of string arguments without null bytes')
  }
  using operation = slowLogging`execSync: ${file.slice(0, 100)}`
  if (
    process.platform === 'win32' &&
    options?.stdio === 'inherit' &&
    !/\.(?:exe|com)$/i.test(file)
  ) {
    const { encoding: _encoding, input, ...rest } = options
    const result = execaSync(file, args, {
      windowsHide: false,
      ...rest,
      extendEnv: options.env === undefined,
      input: ArrayBuffer.isView(input)
        ? Buffer.from(input.buffer, input.byteOffset, input.byteLength)
        : input,
      stdio: 'inherit',
      shell: false,
      reject: false,
    })
    if (result.failed) {
      throw Object.assign(result, { status: result.exitCode ?? null })
    }
    return null
  }
  return execFileSync(file, args, { ...options, shell: false })
}
