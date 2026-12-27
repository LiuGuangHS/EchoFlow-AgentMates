import { afterEach, expect, test } from 'bun:test'
import type { ExportedConfig } from 'expo/config-plugins'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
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

const desktopIndex = '<head><script type="module" src="./assets/entry.js"></script></head>'

function desktopFixture() {
  const runtime = fixture()
  const workspace = join(runtime.dir, 'workspace')
  const assets = join(runtime.android, 'app/src/main/assets')
  const installed = join(assets, 'workspace')
  mkdirSync(join(workspace, 'assets'), { recursive: true })
  mkdirSync(join(workspace, 'fonts'))
  writeFileSync(join(workspace, 'index.html'), desktopIndex)
  writeFileSync(join(workspace, 'assets/entry.js'), 'import "./lazy.js"')
  writeFileSync(join(workspace, 'assets/lazy.js'), 'export default 42')
  writeFileSync(join(workspace, 'fonts/ui.woff2'), Buffer.from([0, 255, 1]))
  return { ...runtime, workspace, assets, installed }
}

// Run the registered Android mod against a fixture, without generating a native project.
async function prebuild(android: string, runtime?: string, workspace?: string) {
  const previous = process.env
  try {
    process.env = { ...previous }
    delete process.env.ECHOFLOW_MOBILE_RUNTIME_DIR
    delete process.env.ECHOFLOW_MOBILE_WORKSPACE_DIR
    if (runtime) process.env.ECHOFLOW_MOBILE_RUNTIME_DIR = runtime
    if (workspace) process.env.ECHOFLOW_MOBILE_WORKSPACE_DIR = workspace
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

test('standalone prebuild replaces the whole desktop output and ordinary prebuild cleans only local assets', async () => {
  const { android, dir, workspace, assets, installed, dest, binary } = desktopFixture()
  await prebuild(android)
  expect(existsSync(assets)).toBe(false)
  await prebuild(android, dir, workspace)
  expect(readFileSync(dest)).toEqual(binary)
  for (const path of ['index.html', 'assets/entry.js', 'assets/lazy.js', 'fonts/ui.woff2']) {
    expect(readFileSync(join(installed, path))).toEqual(readFileSync(join(workspace, path)))
  }
  writeFileSync(join(assets, 'other.txt'), 'preserve')
  rmSync(join(workspace, 'assets/lazy.js'))
  writeFileSync(join(workspace, 'assets/entry.js'), 'export default 7')
  await prebuild(android, dir, workspace)
  expect(existsSync(join(installed, 'assets/lazy.js'))).toBe(false)
  expect(readFileSync(join(installed, 'assets/entry.js'), 'utf8')).toBe('export default 7')
  await prebuild(android)
  expect(existsSync(dest)).toBe(false)
  expect(existsSync(installed)).toBe(false)
  expect(readFileSync(join(assets, 'other.txt'), 'utf8')).toBe('preserve')
})

test('standalone prebuild requires a built workspace and rejects links outside the output', async () => {
  const { android, dir, workspace, installed, dest, filename } = desktopFixture()
  await expect(prebuild(android, dir)).rejects.toThrow('WORKSPACE_DIR')
  await expect(prebuild(android, dir, 'workspace')).rejects.toThrow('WORKSPACE_DIR')
  const link = join(workspace, 'assets/linked.js')
  symlinkSync(join(dir, filename), link)
  await expect(prebuild(android, dir, workspace)).rejects.toThrow('linked.js')
  rmSync(link)
  writeFileSync(join(workspace, 'index.html'), '<script src="./assets/entry.js"></script>')
  await expect(prebuild(android, dir, workspace)).rejects.toThrow('index.html')
  writeFileSync(join(workspace, 'index.html'), desktopIndex)
  rmSync(join(workspace, 'assets/entry.js'))
  await expect(prebuild(android, dir, workspace)).rejects.toThrow('entry script')
  rmSync(join(workspace, 'assets'), { recursive: true })
  await expect(prebuild(android, dir, workspace)).rejects.toThrow('assets')
  expect(existsSync(dest)).toBe(false)
  expect(existsSync(installed)).toBe(false)
})

test('a failed runtime replacement restores the previously packaged desktop workspace', async () => {
  const { android, dir, workspace, installed, dest } = desktopFixture()
  await prebuild(android, dir, workspace)
  const entry = 'assets/entry.js'
  const original = readFileSync(join(installed, entry))
  writeFileSync(join(workspace, entry), 'export default 9')
  // Block the final binary rename after the updated workspace has been staged.
  rmSync(dest)
  mkdirSync(dest)
  await expect(prebuild(android, dir, workspace)).rejects.toThrow()
  expect(readFileSync(join(installed, entry))).toEqual(original)
})

test('prebuild validates the ARM64 binary, including the embedded application', () => {
  const { dir, android, dest, binary, filename } = fixture()
  installLocalRuntime(android, dir)
  installLocalRuntime(android, dir)
  expect(readFileSync(dest)).toEqual(binary)
  binary[binary.length - 1] = 1
  writeFileSync(join(dir, filename), binary)
  expect(() => installLocalRuntime(android, dir)).toThrow('SHA-256')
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
  expect(ordinary.android?.package).toBe(app.expo.android.package)
  expect(ordinary.plugins).toContain('./plugins/withLocalRuntime')
  expect(() => withLocalRuntime(config, { ...enabled, EAS_BUILD: 'true' })).toThrow()
  const testConfig = withLocalRuntime(config, enabled)
  expect(withLocalRuntime(testConfig, enabled)).toEqual(testConfig)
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
