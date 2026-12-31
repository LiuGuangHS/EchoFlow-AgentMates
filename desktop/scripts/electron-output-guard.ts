import { execFileSync } from 'node:child_process'
import { readdirSync, readlinkSync } from 'node:fs'
import path from 'node:path'

export type ProcessSnapshot = {
  pid: number
  command: string
}

function normalizePath(value: string): string {
  return value.replaceAll('\\', '/')
}

function outputLocation(outputDir: string) {
  const root = path.win32.isAbsolute(outputDir) ? outputDir : path.resolve(outputDir)
  const windows = /^[a-z]:[\\/]|^[\\/]{2}/i.test(root)
  const directory = windows ? path.win32.resolve(root) : path.posix.resolve(root)
  const prefix = normalizePath(directory) + '/'
  return { directory, prefix, windows }
}

export function findRunningElectronOutputProcesses(
  outputDir: string,
  processes: readonly ProcessSnapshot[],
): ProcessSnapshot[] {
  const { directory, prefix, windows } = outputLocation(outputDir)
  return processes.filter(({ command }) => {
    const image = normalizePath(command)
    if (image.includes(prefix) && image.includes('.app/Contents/')) return true
    if (windows) {
      const relative = path.win32.relative(directory, command)
      return /^win(-arm64|-x64)?-unpacked\\/i.test(relative)
    }
    return image.startsWith(prefix) && /^linux(-arm64|-x64)?-unpacked\//.test(image.slice(prefix.length))
  })
}

export function parseProcessSnapshots(output: string): ProcessSnapshot[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\s*(\d+)\s+(.+)$/)
    if (!match) return []
    return [{ pid: Number(match[1]), command: match[2] }]
  })
}

export function readProcessSnapshots(
  platform: NodeJS.Platform = process.platform,
): ProcessSnapshot[] {
  if (platform === 'linux') {
    // argv[0] may be relative or rewritten by Electron. Inspect only the image.
    const processes: ProcessSnapshot[] = []
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue
      try {
        processes.push({ pid: Number(pid), command: readlinkSync('/proc/' + pid + '/exe') })
      } catch (error) {
        // Processes can exit between reads, and other users' images may be private.
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ESRCH' && code !== 'EACCES' && code !== 'EPERM') throw error
      }
    }
    return processes
  }
  if (platform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
    const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const script = [
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      'Get-CimInstance Win32_Process -Property ProcessId,ExecutablePath -ErrorAction Stop |',
      "  Where-Object { $_.ExecutablePath } | ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.ExecutablePath }",
    ].join('\n')
    const output = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', windowsHide: true, timeout: 10_000,
    })
    return parseProcessSnapshots(output)
  }

  const output = execFileSync('ps', ['-axo', 'pid=,command='], {
    encoding: 'utf8',
  })
  return parseProcessSnapshots(output)
}

export function assertElectronOutputIdle(
  outputDir: string,
  processes: readonly ProcessSnapshot[] = readProcessSnapshots(),
): void {
  const running = findRunningElectronOutputProcesses(outputDir, processes)
  if (running.length === 0) return

  const { directory, prefix, windows } = outputLocation(outputDir)
  const processDetails = running
    .slice(0, 3)
    .map(({ pid, command }) => {
      const image = normalizePath(command)
      const relativeCommand = windows
        ? normalizePath(path.win32.relative(directory, command))
        : image.slice(image.indexOf(prefix) + prefix.length)
      const executable = relativeCommand.split(' --')[0]
      return `PID ${pid}: ${executable}`
    })
    .join('\n')
  const remaining = running.length > 3
    ? `\n... and ${running.length - 3} more process(es) from this app bundle`
    : ''
  throw new Error([
    'Quit the packaged app before rebuilding it.',
    'Replacing a running package mixes old and new Electron resources and can break startup.',
    `Electron output: ${directory}`,
    `${processDetails}${remaining}`,
  ].join('\n'))
}
