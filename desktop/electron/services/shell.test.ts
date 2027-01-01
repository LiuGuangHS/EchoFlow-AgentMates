import { describe, expect, it } from 'vitest'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { expandTildePath, normalizeExternalUrl, normalizeOpenPath, normalizeSystemSettingsUrl, openBrowserUrl } from './shell'

describe.skipIf(process.platform !== 'linux')('Linux desktop browser handoff', () => {
  const target = 'https://example.test/authorize?scope=profile+email&state=fixture'

  function launcherFixture() {
    const dir = mkdtempSync(join(tmpdir(), 'desktop-browser-'))
    const calls = join(dir, 'calls')
    const previous = { PATH: process.env.PATH, BROWSER: process.env.BROWSER }
    process.env.PATH = dir
    delete process.env.BROWSER
    return {
      command(name: string, status = 0) {
        const bin = join(dir, name)
        writeFileSync(bin, `#!/bin/sh
printf '%s\\n' "${name}" "$#" "$@" >> "${calls}"
exit ${status}
`, { mode: 0o700 })
        return bin
      },
      calls: () => readFileSync(calls, 'utf8').trimEnd().split('\n'),
      dispose() {
        for (const [name, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[name]
          else process.env[name] = value
        }
        rmSync(dir, { recursive: true, force: true })
      },
    }
  }

  it.each(['working', 'missing', 'failed'])('opens one URL with a %s xdg-open', async state => {
    const fixture = launcherFixture()
    try {
      if (state !== 'missing') fixture.command('xdg-open', state === 'failed' ? 4 : 0)
      fixture.command('gio')
      await openBrowserUrl(target)
      expect(fixture.calls()).toEqual([
        ...(state === 'missing' ? [] : ['xdg-open', '1', target]),
        ...(state === 'working' ? [] : ['gio', '2', 'open', target]),
      ])
    } finally {
      fixture.dispose()
    }
  })

  it('uses the configured executable when the desktop has no URL handler', async () => {
    const fixture = launcherFixture()
    try {
      fixture.command('gio', 2)
      process.env.BROWSER = fixture.command('local browser')
      await openBrowserUrl(target)
      expect(fixture.calls()).toEqual(['gio', '2', 'open', target, 'local browser', '1', target])
    } finally {
      fixture.dispose()
    }
  })

  it('stops a pending handoff on cancellation before trying a different launcher', async () => {
    const fixture = launcherFixture()
    try {
      fixture.command('xdg-open', 4)
      fixture.command('gio')
      const controller = new AbortController()
      const opened = openBrowserUrl(target, controller.signal)
      controller.abort()
      await expect(opened).rejects.toMatchObject({ name: 'AbortError' })
      expect(fixture.calls()).toEqual(['xdg-open', '1', target])
    } finally {
      fixture.dispose()
    }
  })

  it('reports a missing launcher without exposing authorization parameters', async () => {
    const fixture = launcherFixture()
    try {
      await expect(openBrowserUrl(target)).rejects.toThrow(/^Cannot open the system browser$/)
      await expect(openBrowserUrl('file:///bad')).rejects.toThrow('Unsupported external URL scheme')
    } finally {
      fixture.dispose()
    }
  })
})

describe('Electron shell service', () => {
  it('allows only explicit external URL schemes', () => {
    expect(normalizeExternalUrl('https://example.com/path')).toBe('https://example.com/path')
    expect(normalizeExternalUrl('mailto:support@example.com')).toBe('mailto:support@example.com')
    expect(() => normalizeExternalUrl('file:///tmp/report.md')).toThrow('Unsupported external URL scheme')
    expect(() => normalizeExternalUrl('/tmp/report.md')).toThrow('absolute URLs')
  })

  it('allows only existing non-executable file-system paths for openPath', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'electron-shell-'))
    const reportPath = join(rootDir, 'report.md')
    const folderPath = join(rootDir, 'folder')
    const scriptPath = join(rootDir, 'run.sh')
    const appPath = join(rootDir, 'Tool.app')
    try {
      writeFileSync(reportPath, 'ok')
      mkdirSync(folderPath)
      writeFileSync(scriptPath, '#!/bin/sh\n')
      chmodSync(scriptPath, 0o755)
      mkdirSync(appPath)

      expect(normalizeOpenPath(reportPath)).toBe(realpathSync(reportPath))
      expect(normalizeOpenPath(new URL(`file://${reportPath}`).toString())).toBe(realpathSync(reportPath))
      expect(normalizeOpenPath(folderPath)).toBe(realpathSync(folderPath))
      expect(() => normalizeOpenPath(scriptPath)).toThrow('executable')
      expect(() => normalizeOpenPath(appPath)).toThrow('executable')
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
    expect(() => normalizeOpenPath('relative/report.md')).toThrow('absolute')
  })

  it('expands tilde paths per platform', () => {
    expect(expandTildePath('~', 'darwin')).toBe(homedir())
    expect(expandTildePath('~/reports/a.html', 'linux')).toBe(`${homedir()}/reports/a.html`)
    expect(expandTildePath('~\\reports\\a.html', 'win32')).toBe(`${homedir()}\\reports\\a.html`)
    // On POSIX "~\..." is a regular file name; "~user" expansion is unsupported.
    expect(expandTildePath('~\\reports\\a.html', 'darwin')).toBe('~\\reports\\a.html')
    expect(expandTildePath('~user/file.md', 'linux')).toBe('~user/file.md')
    expect(expandTildePath('a/~/b.md', 'linux')).toBe('a/~/b.md')
  })

  it('expands tilde paths before the absolute-path check in openPath', () => {
    expect(normalizeOpenPath('~')).toBe(realpathSync(homedir()))
  })

  it('allows only explicit system settings URLs', () => {
    expect(normalizeSystemSettingsUrl('ms-settings:notifications')).toBe('ms-settings:notifications')
    expect(normalizeSystemSettingsUrl('x-apple.systempreferences:com.apple.preference.notifications')).toBe(
      'x-apple.systempreferences:com.apple.preference.notifications',
    )
    expect(() => normalizeSystemSettingsUrl('ms-settings:privacy')).toThrow('Unsupported system settings URL')
  })
})
