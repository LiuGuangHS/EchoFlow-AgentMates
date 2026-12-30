import { afterEach, expect, test } from 'bun:test'
import type { ExportedConfig } from 'expo/config-plugins'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import app from '../app.json'
import { withLocalRuntime } from '../app.config'
import localRuntimePlugin, { installLocalRuntime } from './withLocalRuntime'
import { androidBunSha256 } from './localRuntimeArtifact'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture(arch = 183) {
  const dir = mkdtempSync(join(tmpdir(), 'mobile-build-'))
  roots.push(dir)
  const android = join(dir, 'android')
  const filename = 'libagentmates-sidecar.so'
  const dest = join(android, 'app/src/main/jniLibs/arm64-v8a', filename)
  const binary = Buffer.alloc(512)
  binary.set([0x7f, 0x45, 0x4c, 0x46, 2, 1])
  binary.writeUInt16LE(3, 16)
  binary.writeUInt16LE(arch, 18)
  binary.writeBigUInt64LE(256n, 24)
  binary.write('/system/bin/linker64\0', 128)
  const sha256 = createHash('sha256').update(binary).digest('hex')
  const manifest = {
    protocol: 1, target: 'bun-linux-arm64-android', bun: '1.4.3',
    inputSha256: androidBunSha256, sha256, size: binary.length,
  }
  writeFileSync(join(dir, filename), binary)
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
  return { dir, android, dest, binary, filename }
}

function desktopEntry(mode: string) {
  return readFileSync(join(import.meta.dir, '../../desktop/index.html'), 'utf8')
    .replaceAll('%MODE%', mode)
    .replace('src="/src/main.tsx"', 'crossorigin src="./assets/index-1.js"')
}

function desktopFixture() {
  const runtime = fixture()
  const desktop = join(runtime.dir, 'desktop')
  const assets = join(runtime.android, 'app/src/main/assets')
  const installed = join(assets, 'desktop')
  mkdirSync(join(desktop, 'assets'), { recursive: true })
  mkdirSync(join(desktop, 'fonts'))
  writeFileSync(join(desktop, 'index.html'), desktopEntry('phone-workspace'))
  writeFileSync(join(desktop, 'assets/index-1.js'), 'import "./lazy.js"')
  writeFileSync(join(desktop, 'assets/lazy.js'), 'export default 1')
  writeFileSync(join(desktop, 'assets/theme.css'), '@font-face { src: url(./inter-1.woff2) }')
  writeFileSync(join(desktop, 'assets/inter-1.woff2'), Buffer.from([0, 255, 1]))
  writeFileSync(join(desktop, 'fonts/inter.woff2'), Buffer.from([1, 0, 255]))
  return { ...runtime, desktop, assets, installed }
}

// Run the registered Android mod against a fixture, without generating a native project.
async function prebuild(android: string, runtime?: string, desktop?: string, legacyWorkspace?: string) {
  const previous = process.env
  try {
    process.env = { ...previous }
    delete process.env.ECHOFLOW_MOBILE_RUNTIME_DIR
    delete process.env.ECHOFLOW_MOBILE_DESKTOP_DIR
    delete process.env.ECHOFLOW_MOBILE_WORKSPACE_DIR
    if (runtime) process.env.ECHOFLOW_MOBILE_RUNTIME_DIR = runtime
    if (desktop) process.env.ECHOFLOW_MOBILE_DESKTOP_DIR = desktop
    if (legacyWorkspace) process.env.ECHOFLOW_MOBILE_WORKSPACE_DIR = legacyWorkspace
    const config = withLocalRuntime(app.expo as never, { ECHOFLOW_MOBILE_RUNTIME_DIR: runtime })
    const registered: ExportedConfig = localRuntimePlugin(config)
    const mod = registered.mods?.android?.dangerous
    if (!mod) throw new Error('Missing Android local runtime mod')
    await mod({
      ...registered,
      modRequest: {
        projectRoot: dirname(android), platformProjectRoot: android,
        platform: 'android', modName: 'dangerous', introspect: false,
      },
      modRawConfig: registered,
      modResults: {},
    })
  } finally {
    process.env = previous
  }
}

test('standalone prebuild installs the runtime without a desktop build and ignores legacy workspace input', async () => {
  const { android, dir, dest, binary } = fixture()
  await prebuild(android, dir)
  expect(readFileSync(dest)).toEqual(binary)
  const legacy = join(dir, 'workspace')
  mkdirSync(join(legacy, 'assets'), { recursive: true })
  writeFileSync(join(legacy, 'index.html'), '<head><script src="./assets/entry.js"></script></head>')
  writeFileSync(join(legacy, 'assets/entry.js'), 'export default 1')
  await prebuild(android, dir, undefined, legacy)
  expect(readFileSync(dest)).toEqual(binary)
  expect(existsSync(join(android, 'app/src/main/assets/workspace'))).toBe(false)
  expect(existsSync(join(android, 'app/src/main/assets/desktop'))).toBe(false)
})

test('standalone prebuild replaces the full Vite output, including lazy chunks and both font paths', async () => {
  const { android, dir, desktop, assets, installed, dest, binary } = desktopFixture()
  mkdirSync(join(assets, 'workspace'), { recursive: true })
  await prebuild(android, dir, desktop)
  expect(readFileSync(dest)).toEqual(binary)
  expect(existsSync(join(assets, 'workspace'))).toBe(false)
  for (const file of ['index.html', 'assets/index-1.js', 'assets/lazy.js', 'assets/theme.css', 'assets/inter-1.woff2', 'fonts/inter.woff2']) {
    expect(readFileSync(join(installed, file))).toEqual(readFileSync(join(desktop, file)))
  }
  rmSync(join(desktop, 'assets/lazy.js'))
  writeFileSync(join(desktop, 'assets/index-1.js'), 'export default 2')
  await prebuild(android, dir, desktop)
  expect(existsSync(join(installed, 'assets/lazy.js'))).toBe(false)
  expect(readFileSync(join(installed, 'assets/index-1.js'), 'utf8')).toBe('export default 2')
})

test('an invalid desktop or failed core replacement preserves the previously installed pair', async () => {
  const { android, dir, desktop, installed, dest, binary } = desktopFixture()
  await prebuild(android, dir, desktop)
  const entry = 'assets/index-1.js'
  const link = join(desktop, 'assets/linked.js')
  await expect(prebuild(android, dir, 'desktop')).rejects.toThrow('DESKTOP_DIR')
  symlinkSync(dest, link)
  await expect(prebuild(android, dir, desktop)).rejects.toThrow('linked.js')
  rmSync(link)
  const index = join(desktop, 'index.html')
  const html = readFileSync(index, 'utf8')
  writeFileSync(index, desktopEntry('production'))
  await expect(prebuild(android, dir, desktop)).rejects.toThrow('phone-workspace')
  writeFileSync(index, html.replace('<head>', ''))
  await expect(prebuild(android, dir, desktop)).rejects.toThrow('index.html')
  writeFileSync(index, html.replace(
    '<script type="module" crossorigin src="./assets/index-1.js"></script>',
    '<link rel="modulepreload" href="./assets/lazy.js">',
  ))
  await expect(prebuild(android, dir, desktop)).rejects.toThrow('entry script')
  writeFileSync(index, html)
  rmSync(join(desktop, entry))
  await expect(prebuild(android, dir, desktop)).rejects.toThrow('entry script')
  writeFileSync(join(desktop, entry), '')
  await expect(prebuild(android, dir, desktop)).rejects.toThrow('entry script')
  expect(readFileSync(dest)).toEqual(binary)
  expect(readFileSync(join(installed, 'index.html'), 'utf8')).toBe(html)
  // Block the final rename after the new desktop has been staged.
  writeFileSync(join(desktop, entry), 'export default 2')
  rmSync(dest)
  mkdirSync(dest)
  await expect(prebuild(android, dir, desktop)).rejects.toThrow()
  expect(readFileSync(join(installed, entry), 'utf8')).toBe('import "./lazy.js"')
})

test('a fresh paired prebuild installs the full desktop without native libraries', async () => {
  const { android, desktop, installed } = desktopFixture()
  await prebuild(android, undefined, desktop)
  expect(existsSync(join(android, 'app/src/main/jniLibs'))).toBe(false)
  for (const file of ['index.html', 'assets/index-1.js', 'assets/lazy.js', 'fonts/inter.woff2']) {
    expect(readFileSync(join(installed, file))).toEqual(readFileSync(join(desktop, file)))
  }
})

test('switching to a paired build replaces the desktop and retires the sidecar and legacy workspace', async () => {
  const { android, dir, desktop, assets, installed, dest, binary } = desktopFixture()
  await prebuild(android, dir, desktop)
  const workspace = join(assets, 'workspace')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'index.html'), 'legacy')
  writeFileSync(join(assets, 'other.txt'), 'preserve')
  await expect(prebuild(android, undefined, 'desktop')).rejects.toThrow('DESKTOP_DIR')
  writeFileSync(join(desktop, 'index.html'), desktopEntry('production'))
  await expect(prebuild(android, undefined, desktop)).rejects.toThrow('phone-workspace')
  expect(readFileSync(dest)).toEqual(binary)
  expect(readFileSync(join(workspace, 'index.html'), 'utf8')).toBe('legacy')
  expect(readFileSync(join(installed, 'index.html'), 'utf8')).toBe(desktopEntry('phone-workspace'))

  writeFileSync(join(desktop, 'index.html'), desktopEntry('phone-workspace'))
  writeFileSync(join(desktop, 'assets/index-1.js'), 'export default 2')
  rmSync(join(desktop, 'assets/lazy.js'))
  await prebuild(android, undefined, desktop)
  expect(existsSync(dest)).toBe(false)
  expect(existsSync(workspace)).toBe(false)
  expect(existsSync(join(installed, 'assets/lazy.js'))).toBe(false)
  expect(readFileSync(join(installed, 'assets/index-1.js'), 'utf8')).toBe('export default 2')
  expect(readFileSync(join(assets, 'other.txt'), 'utf8')).toBe('preserve')

  await prebuild(android)
  expect(existsSync(installed)).toBe(false)
  await prebuild(android, undefined, desktop)
  expect(existsSync(dest)).toBe(false)
  expect(existsSync(join(installed, 'index.html'))).toBe(true)
})

test('a failed sidecar removal rolls back the paired renderer switch', async () => {
  const { android, dir, desktop, assets, installed, dest } = desktopFixture()
  await prebuild(android, dir, desktop)
  mkdirSync(join(assets, 'workspace'))
  writeFileSync(join(desktop, 'assets/index-1.js'), 'export default 2')
  rmSync(dest)
  mkdirSync(dest)
  await expect(prebuild(android, undefined, desktop)).rejects.toThrow()
  expect(readFileSync(join(installed, 'assets/index-1.js'), 'utf8')).toBe('import "./lazy.js"')
  expect(existsSync(join(assets, 'workspace'))).toBe(true)
})

test('prebuilds without a desktop input remove both stale renderers and preserve other assets', async () => {
  const { android, dir, desktop, assets, installed, dest, binary } = desktopFixture()
  const workspace = join(assets, 'workspace')
  mkdirSync(assets, { recursive: true })
  writeFileSync(join(assets, 'other.txt'), 'preserve')
  for (const runtime of [dir, undefined]) {
    await prebuild(android, dir, desktop)
    mkdirSync(join(workspace, 'assets'), { recursive: true })
    writeFileSync(join(workspace, 'index.html'), '<head></head>')
    writeFileSync(join(workspace, 'assets/stale.js'), 'stale')
    await prebuild(android, runtime)
    expect(existsSync(workspace)).toBe(false)
    expect(existsSync(installed)).toBe(false)
    expect(readFileSync(join(assets, 'other.txt'), 'utf8')).toBe('preserve')
    if (runtime) expect(readFileSync(dest)).toEqual(binary)
    else expect(existsSync(dest)).toBe(false)
  }
})

test('prebuild validates the ARM64 binary, including the embedded application', () => {
  const { dir, android, dest, binary, filename } = fixture()
  installLocalRuntime(android, dir)
  installLocalRuntime(android, dir)
  expect(readFileSync(dest)).toEqual(binary)
  const corrupted = Buffer.from(binary)
  corrupted[corrupted.length - 1] = 1
  writeFileSync(join(dir, filename), corrupted)
  expect(() => installLocalRuntime(android, dir)).toThrow('SHA-256')
  expect(readFileSync(dest)).toEqual(binary)
  installLocalRuntime(android, undefined)
  expect(existsSync(dest)).toBe(false)
})

test('prebuild rejects missing inputs, the host binary and a mismatched manifest', () => {
  const { dir, android, dest } = fixture(62)
  mkdirSync(android)
  expect(() => installLocalRuntime(android, android)).toThrow()
  expect(() => installLocalRuntime(android, dir)).toThrow('ARM64')
  const valid = fixture()
  const path = join(valid.dir, 'manifest.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...manifest, inputSha256: 'different' }))
  expect(() => installLocalRuntime(android, valid.dir)).toThrow('manifest')
  expect(existsSync(dest)).toBe(false)
})

test('only the isolated local build opts into native executable packaging', () => {
  const config = app.expo as never
  const enabled = { ECHOFLOW_MOBILE_RUNTIME_DIR: join(tmpdir(), 'input') }
  const ordinary = withLocalRuntime(config, {})
  expect(ordinary.name).toBe('EchoFlow AgentMates')
  expect(ordinary.android?.package).toBe(app.expo.android.package)
  expect(ordinary.plugins).toContain('./plugins/withLocalRuntime')
  expect(() => withLocalRuntime(config, { ...enabled, EAS_BUILD: 'true' })).toThrow()
  const testConfig = withLocalRuntime(config, enabled)
  expect(withLocalRuntime(testConfig, enabled)).toEqual(testConfig)
  expect(testConfig.name).toBe('EchoFlow AgentMates 本机版')
  expect(testConfig.android?.package).toBe(app.expo.android.package + '.standalone')
  expect(testConfig.plugins).toContainEqual(['expo-build-properties', expect.objectContaining({
    android: expect.objectContaining({
      usesCleartextTraffic: true,
      buildArchs: ['arm64-v8a'],
      useLegacyPackaging: true,
      packagingOptions: { doNotStrip: ['**/libagentmates-sidecar.so'] },
    }),
  })])
})
