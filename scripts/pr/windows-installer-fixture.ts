import { execFile } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { createSandboxedTestEnvironment } from './test-environment'

// Load only named functions. The script body mutates the runner's installation.
export async function runWindowsSmokeFixture(root: string, names: string[], body: string, timeout = 30_000) {
  const smoke = readFileSync('desktop/scripts/windows-installer-smoke.ps1', 'utf8')
  const functions = names.map(name => {
    const source = smoke.match(new RegExp(`^function ${name} \\{[\\s\\S]*?^\\}`, 'm'))?.[0]
    if (!source) throw new Error(`Missing smoke function ${name}`)
    return source
  })
  const file = path.join(root, 'probe.ps1')
  // A UTF-8 BOM keeps Unicode fixtures intact in Windows PowerShell 5.1.
  writeFileSync(file, ["\uFEFF$ErrorActionPreference = 'Stop'", 'Set-StrictMode -Version Latest', ...functions, body].join('\n'))
  await promisify(execFile)('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], {
    cwd: root, env: createSandboxedTestEnvironment(path.join(root, 'home')), timeout, windowsHide: true,
  })
}

export function removeWindowsInstallerFixture(root: string, remove = rmSync, retries = 60): void {
  for (let attempt = 0; ; attempt++) {
    try {
      remove(root, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt >= retries || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      Bun.sleepSync(250)
    }
  }
}
