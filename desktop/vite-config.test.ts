import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFilter } from 'vite'
import { describe, expect, it, vi } from 'vitest'
import { configDefaults } from 'vitest/config'
import vitestConfig from './vitest.config'

const desktopRoot = dirname(fileURLToPath(import.meta.url))

describe('desktop build compatibility', () => {
  it('bounds test worker contention without changing timeouts or narrowing the suite', () => {
    expect(vitestConfig.test?.maxWorkers).toBe(4)
    expect(vitestConfig.test).not.toHaveProperty('testTimeout')
    expect(vitestConfig.test).not.toHaveProperty('hookTimeout')
    expect(vitestConfig.test).not.toHaveProperty('include')
  })

  it('discovers desktop suites while ignoring generated copies and tooling files', () => {
    const isTest = createFilter(configDefaults.include, vitestConfig.test?.exclude, { resolve: false })
    const suites = [
      'vite-config.test.ts',
      'electron/services/updaterLifecycle.test.ts',
      'scripts/feature.spec.mjs',
      'sidecars/launcherRouting.test.ts',
      'src/preview-agent/index.test.ts',
      'src/components/chat/ToolCallGroup.test.tsx',
    ]
    const ignored = [
      'dist/m/copy.test.js',
      'electron-dist/copy.test.cjs',
      'build-artifacts/electron/src/copy.test.ts',
      'artifacts/copy.test.ts',
      'coverage/copy.test.js',
      'src-tauri/binaries/harness/copy.test.js',
      'src-tauri/gen/copy.test.ts',
      'src-tauri/target/debug/copy.test.ts',
      'resources/binaries/harness/copy.test.js',
      'resources/deepseek-harness/copy.test.js',
      'src/cypress/example.spec.ts',
      'src/.cache/copy.test.tsx',
      '.output/copy.test.ts',
      'vite.config.test.ts',
      'sidecars/installerStorageRecovery.test.ts',
    ]

    expect([...suites, ...ignored].filter(isTest)).toEqual(suites)
  })

  it('includes unimported renderer sources in coverage and excludes test support', () => {
    const coverage = vitestConfig.test?.coverage
    expect(coverage?.include).toContain('src/**/*.{ts,tsx}')
    const isCovered = createFilter(coverage?.include, coverage?.exclude, { resolve: false })
    const sources = ['src/main.tsx', 'src/stores/tabStore.ts', 'src/components/chat/ToolCallGroup.tsx']
    const ignored = ['src/stores/tabStore.test.ts', 'src/test/webStorage.ts', 'src/vite-env.d.ts', 'dist/main.ts']

    expect([...sources, ...ignored].filter(isCovered)).toEqual(sources)
  })

  it('resolves the renderer alias from both config files', async () => {
    const { default: viteConfig } = await import('./vite.config')
    const alias = { '@': join(desktopRoot, 'src') }

    expect(vitestConfig.resolve?.alias).toMatchObject(alias)
    expect(viteConfig.resolve?.alias).toMatchObject(alias)
  })

  it('uses the browser development host for Vite and HMR', async () => {
    vi.stubEnv('ECHOFLOW_BROWSER_RENDERER_HOST', '127.0.0.1')
    vi.resetModules()
    try {
      const { default: config } = await import('./vite.config')
      expect(config.server).toMatchObject({
        host: '127.0.0.1', port: 1420, strictPort: true,
        hmr: { host: '127.0.0.1', port: 1421, protocol: 'ws' },
      })
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  it('keeps production bundles loadable in Safari 15', () => {
    const config = readFileSync(join(desktopRoot, 'vite.config.ts'), 'utf8')

    expect(config).toContain("target: ['es2021', 'safari15']")
  })

  it('preserves store initialization order across split production chunks', async () => {
    const { default: config } = await import('./vite.config')

    // tabStore can execute before the entry chunk initializes Zustand's create.
    expect(config.build?.rollupOptions?.output).toMatchObject({ strictExecutionOrder: true })
  })

  it('ships the data pdf.js reads at run time, without which a Chinese PDF is drawn as blanks', async () => {
    // Not a text search: what matters is that the plugin is in the config that is actually used.
    const { default: config } = await import('./vite.config')

    const plugins: unknown[] = config.plugins ?? []

    expect(plugins.flat(Infinity)).toContainEqual(expect.objectContaining({ name: 'agentmates:pdfjs-assets' }))
  })

  it('does not rely on CSS color-mix for startup-critical shell chrome', () => {
    const css = readFileSync(join(desktopRoot, 'src', 'theme', 'globals.css'), 'utf8')

    expect(css).not.toContain('color-mix(')
    expect(css).toContain('--color-text-secondary-a72')
    expect(css).toContain('--color-outline-a92')
  })

  it('loads xterm base styles before app globals in the desktop entry', () => {
    const main = readFileSync(join(desktopRoot, 'src', 'main.tsx'), 'utf8')

    const xtermImport = main.indexOf("import '@xterm/xterm/css/xterm.css'")
    const globalsImport = main.indexOf("import './theme/globals.css'")

    expect(xtermImport).toBeGreaterThanOrEqual(0)
    expect(globalsImport).toBeGreaterThanOrEqual(0)
    expect(xtermImport).toBeLessThan(globalsImport)
  })
})
