import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { legacyEnvName } from '../../src/shared/brandCompatibility'
import { createSandboxedTestEnvironment } from './test-environment'

// Use the installed toolset offline. Newer electron-builder caches include a
// hash of the download URL, so two mirrors can have distinct compiler paths.
export function resolveNsisCompiler(env: NodeJS.ProcessEnv = process.env): string {
  const overrideName = legacyEnvName('TEST_MAKENSIS')
  const override = env[overrideName]
  if (override) return override
  const cache = env.ELECTRON_BUILDER_CACHE || path.join(env.LOCALAPPDATA ?? '', 'electron-builder', 'Cache')
  const release = 'nsis-3.0.4.1'
  const directory = path.join(cache, release)
  if (existsSync(directory)) {
    const compilers = readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith(release + '-'))
      .map(entry => path.join(directory, entry.name, 'Bin', 'makensis.exe'))
      .filter(file => existsSync(file))
    if (compilers.length === 1) return compilers[0]
    if (compilers.length > 1) throw new Error('Multiple NSIS compilers found, set ' + overrideName)
  }
  const legacy = path.join(cache, 'nsis', release + '-' + release, 'Bin', 'makensis.exe')
  if (existsSync(legacy)) return legacy
  throw new Error('Missing cached NSIS compiler in ' + cache + ', set ' + overrideName)
}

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
