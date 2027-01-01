import { describe, expect, spyOn, test } from 'bun:test'
import * as os from 'node:os'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PRODUCT_IDENTITY } from './productIdentity.generated'
import { LEGACY_INTERNAL_DIRNAMES } from '../shared/brandCompatibility'
import { buildEchoFlowOwnershipMarker, desktopStorageProfileNames, ensureEchoFlowConfigRoot, getDefaultEchoFlowConfigDir, getEchoFlowConfigDir, getEchoFlowInternalDir, retainedWindowsBrowserProfile, retainedWindowsProfile } from './echoFlowConfigRoot'

describe('central product storage identity', () => {
  test('limits Windows host retention to verified Local, intact desktop state and disposable files', () => {
    const homeDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'windows-host-')))
    const env = { LOCALAPPDATA: path.join(homeDir, 'Local'), APPDATA: path.join(homeDir, 'Roaming') }
    const local = path.join(env.LOCALAPPDATA, PRODUCT_IDENTITY.storageName)
    const shared = path.join(homeDir, '.claude')
    const db = path.join(shared, LEGACY_INTERNAL_DIRNAMES[0], 'db')
    const state = path.join(shared, 'window-state.json')
    const previous = JSON.stringify({ owner: PRODUCT_IDENTITY.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1 })
    const retained = () => retainedWindowsProfile(local, { platform: 'win32', env, homeDir })
    try {
      mkdirSync(local, { recursive: true })
      mkdirSync(db, { recursive: true })
      writeFileSync(state, '{"x":1,"y":2,"width":1200,"height":800,"maximized":false}')
      expect(retained()).toBeUndefined()
      writeFileSync(path.join(local, 'app.json'), previous)
      expect(retained()?.sharedHost).toBe(shared)
      for (const [name, value] of [
        ['appearance-state.json', { isDark: true, followSystem: false, background: '#0a0a0a', lightBackground: '#FAFAFA' }],
        ['terminal-config.json', { bash_path: null }],
      ] as const) {
        const file = path.join(shared, name)
        writeFileSync(file, JSON.stringify(value))
        expect(retained()?.sharedHost).toBe(shared)
        writeFileSync(file, '{}')
        expect(retained()?.sharedHost).toBeUndefined()
        unlinkSync(file)
      }
      const index = path.join(db, 'index-v1.sqlite')
      writeFileSync(index + '-wal', 'orphan')
      expect(retained()?.sharedHost).toBeUndefined()
      writeFileSync(index, 'index')
      expect(retained()?.sharedHost).toBe(shared)
      const alias = path.join(homeDir, 'alias')
      for (const file of [index, state]) {
        linkSync(file, alias)
        expect(retained()?.sharedHost).toBeUndefined()
        unlinkSync(alias)
      }
      const projects = path.join(shared, 'projects')
      symlinkSync(local, projects, 'junction')
      expect(retained()?.sharedHost).toBeUndefined()
      unlinkSync(projects)
      for (const value of ['{}', '{"x":1,"y":2,"width":1200,"height":800,"maximized":true,"version":2}']) {
        writeFileSync(state, value)
        expect(retained()?.sharedHost).toBeUndefined()
      }
      for (const [name, bytes] of [
        ['window-state.json', '{'], ['window-state.json', '{"x":-80,"ma'],
        ['appearance-state.json', ''], ['appearance-state.json', '{"isDark":tru'],
        ['appearance-state.json', '{"lightBackground":"#ff'],
      ] as const) {
        const file = path.join(shared, name)
        writeFileSync(file, bytes)
        expect(retained()?.sharedHost).toBe(shared)
        expect(readFileSync(file, 'utf8')).toBe(bytes)
      }
      const terminal = path.join(shared, 'terminal-config.json')
      writeFileSync(terminal, '{')
      expect(retained).toThrow(SyntaxError)
      unlinkSync(terminal)
      unlinkSync(path.join(shared, 'appearance-state.json'))
      unlinkSync(state)
      const sibling = path.join(shared, PRODUCT_IDENTITY.configDir)
      mkdirSync(sibling)
      writeFileSync(path.join(sibling, 'unknown'), 'other namespace')
      expect(retained()?.sharedHost).toBeUndefined()
      rmSync(sibling, { recursive: true })
      const roaming = path.join(env.APPDATA, PRODUCT_IDENTITY.storageName)
      mkdirSync(roaming, { recursive: true })
      for (const name of ['Local State', 'Preferences']) writeFileSync(path.join(roaming, name), '{}')
      expect(retained()?.roaming).toBeUndefined()
      writeFileSync(path.join(roaming, 'app.json'), previous)
      expect(retained()?.roaming).toBe(roaming)
      mkdirSync(path.join(env.LOCALAPPDATA, PRODUCT_IDENTITY.name))
      expect(retained()).toBeUndefined()
    } finally { rmSync(homeDir, { recursive: true, force: true }) }
  })

  test('Windows discovery checks both current names for competing profiles', () => {
    const names = desktopStorageProfileNames('win32')
    expect(names).toContain(PRODUCT_IDENTITY.name)
    expect(names).toContain(PRODUCT_IDENTITY.slug)
    expect(new Set(names).size).toBe(names.length)
  })

  test('limits Windows cache-only retention to verified Local and unlinked Chromium files', () => {
    const homeDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'windows-cache-')))
    const env = { LOCALAPPDATA: path.join(homeDir, 'Local'), APPDATA: path.join(homeDir, 'Roaming') }
    const local = path.join(env.LOCALAPPDATA, PRODUCT_IDENTITY.name)
    const roaming = path.join(env.APPDATA, 'echoflow-code')
    const cache = path.join(roaming, 'Cache')
    const marker = path.join(local, 'app.json')
    const retained = () => retainedWindowsProfile(local, { platform: 'win32', env, homeDir })?.roaming
    try {
      mkdirSync(local, { recursive: true })
      mkdirSync(cache, { recursive: true })
      writeFileSync(path.join(cache, 'data_0'), 'cache')
      expect(retained()).toBeUndefined()
      writeFileSync(marker, JSON.stringify({ ...buildEchoFlowOwnershipMarker(), schemaVersion: 2 }))
      expect(retained()).toBeUndefined()
      writeFileSync(marker, JSON.stringify(buildEchoFlowOwnershipMarker()))
      expect(retained()).toBe(roaming)
      const sameParent = { ...env, APPDATA: env.LOCALAPPDATA }
      mkdirSync(path.join(env.LOCALAPPDATA, 'echoflow-code', 'Cache'), { recursive: true })
      writeFileSync(path.join(env.LOCALAPPDATA, 'echoflow-code', 'Cache/data_0'), 'local')
      expect(retainedWindowsProfile(local, { platform: 'win32', env: sameParent, homeDir })?.roaming).toBeUndefined()
      for (const name of ['unknown', 'settings.json', 'app-mode.json', 'data-migration-v1.json', 'Cache/session.jsonl', 'Cache/index.sqlite-wal']) {
        const file = path.join(roaming, name)
        writeFileSync(file, '{}')
        expect(retained()).toBeUndefined()
        unlinkSync(file)
      }
      const owner = path.join(roaming, 'app.json')
      writeFileSync(owner, 'null')
      expect(retained()).toBeUndefined()
      for (const schemaVersion of [1, 2]) {
        writeFileSync(owner, JSON.stringify({ ...buildEchoFlowOwnershipMarker(), schemaVersion }))
        expect(retained()).toBeUndefined()
      }
      unlinkSync(owner)
      linkSync(path.join(cache, 'data_0'), path.join(homeDir, 'alias'))
      expect(retained()).toBeUndefined()
      unlinkSync(path.join(homeDir, 'alias'))
      symlinkSync(cache, path.join(roaming, 'GPUCache'), 'junction')
      expect(retained()).toBeUndefined()
    } finally { rmSync(homeDir, { recursive: true, force: true }) }
  })

  test('leaves only recognized empty Windows cache directories beside a verified 0.7.7 Local root', () => {
    const homeDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'windows-empty-cache-')))
    const env = { LOCALAPPDATA: path.join(homeDir, 'Local'), APPDATA: path.join(homeDir, 'Roaming') }
    const local = path.join(env.LOCALAPPDATA, PRODUCT_IDENTITY.storageName)
    const roaming = path.join(env.APPDATA, PRODUCT_IDENTITY.legacyDesktopPackageNames[0])
    const retained = () => retainedWindowsProfile(local, { platform: 'win32', env, homeDir })?.roaming
    try {
      mkdirSync(local, { recursive: true })
      const empty = ['Cache/Cache_Data', 'Code Cache/js', 'Code Cache/wasm', 'Crashpad', 'logs']
      for (const name of empty) mkdirSync(path.join(roaming, name), { recursive: true })
      expect(retained()).toBeUndefined()
      writeFileSync(path.join(local, 'app.json'), JSON.stringify({
        owner: PRODUCT_IDENTITY.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1,
      }))
      expect(retained()).toBe(roaming)
      for (const name of empty) {
        const file = path.join(roaming, name, 'data_0')
        writeFileSync(file, 'saved')
        expect(retained()).toBeUndefined()
        unlinkSync(file)
      }
      const block = path.join(roaming, 'Cache', 'data_0')
      writeFileSync(block, 'nonempty mixed layout')
      expect(retained()).toBeUndefined()
      unlinkSync(block)
      const js = path.join(roaming, 'Code Cache', 'js')
      rmSync(js, { recursive: true })
      const external = path.join(homeDir, 'external')
      mkdirSync(external)
      symlinkSync(external, js, 'junction')
      expect(retained()).toBeUndefined()
      unlinkSync(js)
      mkdirSync(path.join(roaming, 'Code Cache', 'unknown'))
      expect(retained()).toBeUndefined()
    } finally { rmSync(homeDir, { recursive: true, force: true }) }
  })

  test('requires verified Windows Local and a known, separate Chromium-only Roaming profile', () => {
    const homeDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'windows-browser-profile-')))
    const env = { LOCALAPPDATA: path.join(homeDir, 'Local'), APPDATA: path.join(homeDir, 'Roaming') }
    const local = path.join(env.LOCALAPPDATA, PRODUCT_IDENTITY.storageName)
    const browser = path.join(env.APPDATA, PRODUCT_IDENTITY.legacyDesktopPackageNames[0])
    const retained = () => retainedWindowsBrowserProfile(local, { platform: 'win32', env })
    try {
      mkdirSync(local, { recursive: true })
      mkdirSync(path.join(browser, 'Local Storage'), { recursive: true })
      mkdirSync(path.join(browser, 'Partitions'))
      for (const name of ['Preferences', '.updaterId', 'Local State']) writeFileSync(path.join(browser, name), '{}')
      const marker = path.join(local, 'app.json')
      expect(retained()).toBeUndefined()
      writeFileSync(marker, JSON.stringify({ ...buildEchoFlowOwnershipMarker(), schemaVersion: 2 }))
      expect(retained()).toBeUndefined()
      writeFileSync(marker, JSON.stringify(buildEchoFlowOwnershipMarker()))
      expect(retained()).toBe(browser)
      expect(retainedWindowsBrowserProfile(local, { platform: 'linux', env })).toBeUndefined()
      expect(retainedWindowsBrowserProfile(homeDir, { platform: 'win32', env })).toBeUndefined()
      const prefs = path.join(browser, 'Preferences')
      linkSync(prefs, path.join(homeDir, 'linked'))
      expect(retained()).toBeUndefined()
      unlinkSync(prefs)
      expect(retained()).toBeUndefined()
      mkdirSync(prefs)
      expect(retained()).toBeUndefined()
      rmSync(prefs, { recursive: true })
      writeFileSync(prefs, '{}')
      unlinkSync(path.join(browser, '.updaterId'))
      rmSync(path.join(browser, 'Partitions'), { recursive: true })
      mkdirSync(path.join(browser, 'IndexedDB'))
      expect(retained()).toBe(browser)
      const unknown = path.join(browser, 'other-app.json')
      writeFileSync(unknown, '{}')
      expect(retained()).toBeUndefined()
      unlinkSync(unknown)
      expect(retained()).toBe(browser)
      mkdirSync(path.join(env.LOCALAPPDATA, PRODUCT_IDENTITY.name))
      expect(retained()).toBeUndefined()
    } finally { rmSync(homeDir, { recursive: true, force: true }) }
  })

  test.each(['linux', 'darwin'] as const)('keeps a verified 0.7.7 %s root and its extra fields across relaunch', async platform => {
    const homeDir = mkdtempSync(path.join(tmpdir(), 'unix-previous-'))
    const home = spyOn(os, 'homedir').mockReturnValue(homeDir)
    const original = process.env.XDG_DATA_HOME
    const env = { XDG_DATA_HOME: path.join(homeDir, 'data') }
    process.env.XDG_DATA_HOME = env.XDG_DATA_HOME
    const directory = platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Application Support', PRODUCT_IDENTITY.storageName)
      : path.join(env.XDG_DATA_HOME, PRODUCT_IDENTITY.configDir)
    const marker = path.join(directory, 'app.json')
    const previous = { owner: PRODUCT_IDENTITY.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1, custom: { keep: 1 } }
    const root = () => getDefaultEchoFlowConfigDir({ homeDir, env, platform })
    try {
      mkdirSync(directory, { recursive: true })
      for (const value of [{ ...previous, owner: PRODUCT_IDENTITY.name }, { ...previous, schemaVersion: 2 }, { ...previous, appId: 'other' }]) {
        writeFileSync(marker, JSON.stringify(value))
        await expect(ensureEchoFlowConfigRoot(directory)).rejects.toThrow('foreign')
        expect(readFileSync(marker, 'utf8')).toBe(JSON.stringify(value))
      }
      writeFileSync(marker, JSON.stringify(previous))
      expect(root()).toBe(directory)
      expect(readFileSync(marker, 'utf8')).toBe(JSON.stringify(previous))
      await ensureEchoFlowConfigRoot(directory)
      expect(root()).toBe(directory)
      expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual({ ...buildEchoFlowOwnershipMarker(), custom: previous.custom })
      if (platform === 'darwin') {
        const chromium = path.join(path.dirname(directory), PRODUCT_IDENTITY.name)
        mkdirSync(chromium)
        expect(root()).toBe(directory)
        writeFileSync(path.join(chromium, 'Preferences'), '{}')
        expect(root()).toBe(chromium)
        rmSync(chromium, { recursive: true })
        const empty = path.join(homeDir, 'empty')
        mkdirSync(empty)
        symlinkSync(empty, chromium, process.platform === 'win32' ? 'junction' : 'dir')
        expect(root()).toBe(chromium)
      }
      writeFileSync(path.join(homeDir, 'app.json'), JSON.stringify(previous))
      await expect(ensureEchoFlowConfigRoot(homeDir)).rejects.toThrow('foreign')
    } finally {
      home.mockRestore()
      if (original === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = original
      rmSync(homeDir, { recursive: true, force: true })
    }
  })

  test('selects only the verified v0.7.7 Windows Local root without writing during discovery', async () => {
    const homeDir = mkdtempSync(path.join(tmpdir(), 'windows-previous-root-'))
    const env = { LOCALAPPDATA: path.join(homeDir, 'Local') }
    const resolveRoot = () => getEchoFlowConfigDir({ platform: 'win32', env, homeDir })
    const current = path.join(env.LOCALAPPDATA, PRODUCT_IDENTITY.name)
    const previous = path.join(env.LOCALAPPDATA, PRODUCT_IDENTITY.storageName)
    const marker = path.join(previous, 'app.json')
    const historical = { owner: PRODUCT_IDENTITY.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1 }
    const saved = process.env.LOCALAPPDATA
    process.env.LOCALAPPDATA = env.LOCALAPPDATA
    try {
      mkdirSync(previous, { recursive: true })
      expect(resolveRoot()).toBe(current)
      for (const record of [historical, buildEchoFlowOwnershipMarker()]) {
        const bytes = JSON.stringify(record)
        writeFileSync(marker, bytes)
        expect(resolveRoot()).toBe(previous)
        expect(readFileSync(marker, 'utf8')).toBe(bytes)
      }
      for (const record of [{ ...historical, schemaVersion: 2 }, { ...historical, owner: PRODUCT_IDENTITY.name }, { ...historical, appId: 'other' }]) {
        writeFileSync(marker, JSON.stringify(record))
        expect(resolveRoot()).toBe(current)
        await expect(ensureEchoFlowConfigRoot(previous)).rejects.toThrow('foreign')
      }
      writeFileSync(marker, JSON.stringify({ ...historical, unknown: { retain: true } }))
      const alias = path.join(homeDir, 'aliased-root')
      symlinkSync(previous, alias, process.platform === 'win32' ? 'junction' : 'dir')
      await expect(ensureEchoFlowConfigRoot(alias)).rejects.toThrow('foreign')
      unlinkSync(alias)
      await Promise.all([ensureEchoFlowConfigRoot(previous), ensureEchoFlowConfigRoot(previous)])
      expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual({ ...buildEchoFlowOwnershipMarker(), unknown: { retain: true } })
      const upgraded = readFileSync(marker, 'utf8')
      await ensureEchoFlowConfigRoot(previous)
      expect(readFileSync(marker, 'utf8')).toBe(upgraded)
      writeFileSync(marker, JSON.stringify(historical))
      linkSync(marker, path.join(homeDir, 'linked-marker'))
      expect(resolveRoot).toThrow(/Linked/)
      await expect(ensureEchoFlowConfigRoot(previous)).rejects.toThrow(/Linked/)
      expect(readFileSync(path.join(homeDir, 'linked-marker'), 'utf8')).toBe(JSON.stringify(historical))
      unlinkSync(marker)
      unlinkSync(path.join(homeDir, 'linked-marker'))
      rmSync(previous, { recursive: true })
      symlinkSync(homeDir, previous, process.platform === 'win32' ? 'junction' : 'dir')
      expect(resolveRoot).toThrow(/Linked/)
      unlinkSync(previous)
      mkdirSync(previous)
      writeFileSync(marker, JSON.stringify(historical))
      mkdirSync(current)
      writeFileSync(path.join(current, 'app.json'), JSON.stringify(historical))
      expect(resolveRoot()).toBe(current)
      await expect(ensureEchoFlowConfigRoot(current)).rejects.toThrow('foreign')
    } finally {
      if (saved === undefined) delete process.env.LOCALAPPDATA
      else process.env.LOCALAPPDATA = saved
      rmSync(homeDir, { recursive: true, force: true })
    }
  })

  test('derives default platform roots without changing external overrides', () => {
    const homeDir = path.resolve('fixture-home')
    const env = { LOCALAPPDATA: path.join(homeDir, 'Local'), XDG_DATA_HOME: path.join(homeDir, 'data') }
    expect(getDefaultEchoFlowConfigDir({ env, homeDir, platform: 'win32' })).toBe(path.join(env.LOCALAPPDATA, PRODUCT_IDENTITY.name))
    expect(getDefaultEchoFlowConfigDir({ env, homeDir, platform: 'darwin' })).toBe(path.join(homeDir, 'Library', 'Application Support', PRODUCT_IDENTITY.name))
    expect(getDefaultEchoFlowConfigDir({ env, homeDir, platform: 'linux' })).toBe(path.join(env.XDG_DATA_HOME, PRODUCT_IDENTITY.configDir))
    const explicitRoot = path.join(homeDir, 'explicit-root')
    expect(getEchoFlowConfigDir({ env: { CLAUDE_CONFIG_DIR: explicitRoot } })).toBe(explicitRoot)
    const decomposedRoot = path.join(homeDir, 'é-profile')
    expect(getEchoFlowConfigDir({ env: { CLAUDE_CONFIG_DIR: decomposedRoot } })).toBe(decomposedRoot)
    expect(() => getEchoFlowConfigDir({ env: { CLAUDE_CONFIG_DIR: 'relative-root' } })).toThrow('absolute directory')
    expect(getEchoFlowInternalDir('fixture-root')).toBe(path.join('fixture-root', PRODUCT_IDENTITY.configDir))
  })

  test('preserves the existing ownership marker schema and central identity', () => {
    expect(buildEchoFlowOwnershipMarker()).toEqual({
      owner: PRODUCT_IDENTITY.name,
      appId: PRODUCT_IDENTITY.appId,
      schemaVersion: 1,
    })
  })
})
