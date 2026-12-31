import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { mergeConfig } from 'vite'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveHostTriple } from '../electron/services/sidecarManager'
import {
  createElectronDevEnv,
  createElectronDevLaunch,
  DEFAULT_RENDERER_URL,
  mergeNoProxy,
  resolveElectronExecutable,
} from './electron-dev'

const fixtureRoots: string[] = []
const sidecarName = `agentmates-sidecar-${resolveHostTriple()}${process.platform === 'win32' ? '.exe' : ''}`

afterEach(() => {
  for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

// resolveElectronExecutable 依赖 node_modules/electron/dist 真实存在,
// 但 bun 默认不执行 electron 的 postinstall 下载,dist 在本机/CI 经常缺席。
// 测试用自带夹具 desktopRoot,不依赖环境安装状态。
function createDesktopRootFixture(withExecutables = true) {
  const root = mkdtempSync(path.join(tmpdir(), 'agentmates-dev-launcher-'))
  fixtureRoots.push(root)
  if (!withExecutables) return root
  const dist = path.join(root, 'node_modules', 'electron', 'dist')
  mkdirSync(path.join(dist, 'Electron.app', 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(path.join(dist, 'electron.exe'), '')
  writeFileSync(path.join(dist, 'electron'), '')
  writeFileSync(path.join(dist, 'Electron.app', 'Contents', 'MacOS', 'Electron'), '')
  const binaries = path.join(root, 'resources', 'binaries')
  mkdirSync(binaries, { recursive: true })
  writeFileSync(path.join(binaries, sidecarName), 'fixture')
  return root
}

describe('desktop dev launcher environment', () => {
  it('uses localhost and bypasses proxies for local renderer startup', () => {
    const env = createElectronDevEnv({
      HTTPS_PROXY: 'http://proxy.example',
      NO_PROXY: 'example.com',
    })

    expect(env.ELECTRON_RENDERER_URL).toBe(DEFAULT_RENDERER_URL)
    expect(env.ECHOFLOW_TRUSTED_RENDERER_ORIGIN).toBe(DEFAULT_RENDERER_URL)
    expect(env.NO_PROXY).toBe('example.com,localhost,127.0.0.1,::1')
    expect(env.no_proxy).toBe(env.NO_PROXY)
  })

  it('preserves explicit renderer URL while adding missing local no_proxy entries', () => {
    const env = createElectronDevEnv({
      ELECTRON_RENDERER_URL: 'http://localhost:1777',
      no_proxy: 'localhost',
    })

    expect(env.ELECTRON_RENDERER_URL).toBe('http://localhost:1777')
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1')
    expect(env.no_proxy).toBe(env.NO_PROXY)
  })

  it('derives the exact trusted origin from the validated renderer URL', () => {
    const env = createElectronDevEnv({
      ELECTRON_RENDERER_URL: ' http://localhost:1777/app?dev=1 ',
      ECHOFLOW_TRUSTED_RENDERER_ORIGIN: 'https://untrusted.example',
    })
    expect(env.ECHOFLOW_TRUSTED_RENDERER_ORIGIN).toBe('http://localhost:1777')
    expect(() => createElectronDevEnv({ ELECTRON_RENDERER_URL: 'https://untrusted.example' })).toThrow('Refusing non-local')
  })

  it('keeps the browser host and HMR port out of the Electron Vite server and child', async () => {
    const browserHost = '192.0.2.31'
    const previous = process.env.ECHOFLOW_BROWSER_RENDERER_HOST
    process.env.ECHOFLOW_BROWSER_RENDERER_HOST = browserHost
    try {
      const { default: browser } = await import('../vite.config')
      const env = { ECHOFLOW_BROWSER_RENDERER_HOST: browserHost }
      const { childEnv, viteConfig } = createElectronDevLaunch(createDesktopRootFixture(), env)
      const merged = mergeConfig(browser, viteConfig)

      expect(merged.server).toMatchObject({
        host: 'localhost', port: 1420, strictPort: true,
        ws: { host: 'localhost', port: 1420, protocol: 'ws' },
        hmr: { host: 'localhost', port: 1420, protocol: 'ws' },
      })
      expect(childEnv.ELECTRON_RENDERER_URL).toBe(DEFAULT_RENDERER_URL)
      expect(childEnv).not.toHaveProperty('ECHOFLOW_BROWSER_RENDERER_HOST')
      expect(env.ECHOFLOW_BROWSER_RENDERER_HOST).toBe(browserHost)
      expect(browser.server).toMatchObject({ host: browserHost, hmr: { host: browserHost, port: 1421 } })
    } finally {
      if (previous === undefined) delete process.env.ECHOFLOW_BROWSER_RENDERER_HOST
      else process.env.ECHOFLOW_BROWSER_RENDERER_HOST = previous
    }
  })

  it.each([
    ['http://127.0.0.1:1420/app?dev=1', '127.0.0.1', '127.0.0.1'],
    ['http://[::1]:1420/', '::1', '[::1]'],
    ['http://localhost:1777/app?dev=1', 'localhost', 'localhost'],
  ])('preserves %s and leaves separately served ports available', (url, host, wsHost) => {
    const { childEnv, viteConfig } = createElectronDevLaunch(createDesktopRootFixture(), {
      ELECTRON_RENDERER_URL: url,
      ECHOFLOW_BROWSER_RENDERER_HOST: '192.0.2.31',
    })
    expect(childEnv.ELECTRON_RENDERER_URL).toBe(url)
    expect(childEnv.ECHOFLOW_TRUSTED_RENDERER_ORIGIN).toBe(new URL(url).origin)
    expect(viteConfig.server).toMatchObject({ host, port: 1420, ws: { host: wsHost, port: 1420 } })
  })

  it('gives preparation commands before starting Vite when only a previous checkout cache exists', () => {
    const root = createDesktopRootFixture(false)
    const old = path.join(root, 'src-tauri', 'binaries')
    mkdirSync(old, { recursive: true })
    writeFileSync(path.join(old, sidecarName), 'stale')

    const launch = () => createElectronDevLaunch(root, {})
    expect(launch).toThrow(path.join(root, 'resources', 'binaries', sidecarName))
    expect(launch).toThrow(/bun run prepare:cloudflared.*bun run prepare:ripgrep.*bun run build:sidecars/)
    mkdirSync(path.join(root, 'resources', 'binaries'), { recursive: true })
    writeFileSync(path.join(root, 'resources', 'binaries', sidecarName), '')
    expect(launch).toThrow('bun run build:sidecars')
  })

  it('deduplicates no_proxy entries', () => {
    expect(mergeNoProxy('localhost,127.0.0.1')).toBe('localhost,127.0.0.1,::1')
  })

  it.each([
    ['win32', /electron\.exe$/],
    ['darwin', /Electron\.app[\\/]Contents[\\/]MacOS[\\/]Electron$/],
    ['linux', /dist[\\/]electron$/],
  ] as const)('resolves the %s Electron executable directly instead of shelling through bunx', (platform, pattern) => {
    expect(resolveElectronExecutable(createDesktopRootFixture(), platform)).toMatch(pattern)
  })

  it('throws an actionable error when the Electron executable is missing', () => {
    expect(() => resolveElectronExecutable(createDesktopRootFixture(false), 'linux')).toThrow(/Electron executable not found/)
  })
})
