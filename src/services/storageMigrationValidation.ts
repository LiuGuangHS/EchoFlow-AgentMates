import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { assertUnlinkedDirectoryPath, type StorageMigrationHooks } from './storageMigration.js'
import { assertMigrationQuiescent } from '../server/migrationInventory.js'
import { upgradePersistentStorageValue } from '../server/services/persistentStorageMigrations.js'
import { createStorageMigrationCredentialHooks, systemMigrationCredentialStore } from './storageMigrationCredentials.js'
import { preflightWindowsMigrationPermissions, preserveWindowsMigrationPermissions, restrictWindowsMigrationStaging } from './storageMigrationPermissions.js'
import type { StorageBinding } from '../utils/echoFlowConfigRoot.js'

/** Never let a validator or consumer create SHM or checkpoint the frozen input. */
export async function validateStorageSQLite(database: string, consume?: (copy: string) => void): Promise<void> {
  await assertUnlinkedDirectoryPath(path.dirname(database))
  const temporary = await fs.mkdtemp(path.join(path.dirname(database), '.sqlite-validation-'))
  try {
    const copy = path.join(temporary, path.basename(database))
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const source = database + suffix
      let stat
      try { stat = await fs.lstat(source) } catch (error) {
        if (suffix && (error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('SQLite validation requires independent regular files')
      await fs.copyFile(source, copy + suffix)
    }
    const db = new DatabaseSync(copy, { readOnly: true })
    try {
      const rows = db.prepare('PRAGMA integrity_check').all()
      if (rows.length !== 1 || Object.values(rows[0]!)[0] !== 'ok') throw new Error('SQLite snapshot failed integrity_check')
      db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema').all()
    } finally { db.close() }
    consume?.(copy)
  } finally { await fs.rm(temporary, { recursive: true, force: true }) }
}

// These are the two independent NSIS registrations excluded from upgrades.
// Match the historical installer's quoted UninstallString and existing file.
export const independentWindowsInstallProbe = String.raw`
$ErrorActionPreference = 'Stop'
$ids = '1308356a-d03c-56d4-a55d-66e6b0745a30', 'f01cf2f0-8fe7-55b9-af4b-027bcf9c2cfe'
foreach ($hive in 'CurrentUser', 'LocalMachine') {
  foreach ($view in 'Registry64', 'Registry32') {
    $base = $null
    try {
      $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
      foreach ($id in $ids) {
        $key = $null
        try {
          $key = $base.OpenSubKey("Software\Microsoft\Windows\CurrentVersion\Uninstall\$id", $false)
          if (!$key) { continue }
          $value = $key.GetValue('UninstallString', $null, 'DoNotExpandEnvironmentNames')
          if ($value -is [string] -and $value -match '^"([A-Z]:\\[^"]+\.exe)"(?:\s|$)' -and [IO.File]::Exists($Matches[1])) {
            return 'installed'
          }
        } finally { if ($key) { $key.Dispose() } }
      }
    } finally { if ($base) { $base.Dispose() } }
  }
}
return 'absent'
`

export async function hasIndependentWindowsInstall(
  run: (file: string, args: string[], options: { windowsHide: boolean; timeout: number; maxBuffer: number }) => Promise<{ stdout: string }> = promisify(execFile),
): Promise<boolean> {
  const executable = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    const { stdout } = await run(executable, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(independentWindowsInstallProbe, 'utf16le').toString('base64'),
    ], { windowsHide: true, timeout: 5000, maxBuffer: 4096 })
    const status = stdout.trim()
    if (status === 'installed') return true
    if (status === 'absent') return false
    throw new Error('Invalid installation status')
  } catch (cause) {
    throw new Error('Cannot verify Windows installation ownership before migrating shared data', { cause })
  }
}

export function createStorageMigrationHooks(binding: StorageBinding): StorageMigrationHooks {
  return {
    ...(process.platform === 'win32' ? { hasIndependentWindowsInstall } : {}),
    assertQuiescent: roots => assertMigrationQuiescent(roots, [process.pid]),
    validateSQLite: validateStorageSQLite,
    upgradeJson: upgradePersistentStorageValue,
    permissions: { restrictStaging: restrictWindowsMigrationStaging, preflight: preflightWindowsMigrationPermissions, preserve: preserveWindowsMigrationPermissions },
    ...(process.platform === 'darwin' ? createStorageMigrationCredentialHooks(binding.root, systemMigrationCredentialStore()) : {}),
  }
}
