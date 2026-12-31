import { configDefaults, defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import path from 'path'

export default defineConfig({
  plugins: [
    react(),
    {
      // Node 22 supports node:sqlite but omits it from Vitest's builtinModules list.
      name: 'electron-node-sqlite',
      enforce: 'pre',
      resolveId(id) {
        if (id === 'node:sqlite') return { id, external: true }
      },
    },
  ],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
    },
  },
  test: {
    exclude: [
      ...configDefaults.exclude,
      '**/dist/**',
      '**/cypress/**',
      '**/.{idea,cache,output,temp}/**',
      '**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*',
      // Packaged source snapshots are generated output, not the active test suite.
      '**/build-artifacts/**',
      '**/artifacts/**',
      'electron-dist/**',
      'coverage/**',
      'src-tauri/{binaries,gen,target}/**',
      'resources/binaries/**',
      'resources/deepseek-harness/**',
      // Bun-native installer contracts run in check:persistence-upgrade.
      'sidecars/installerStorageRecovery.test.ts',
    ],
    maxWorkers: 4,
    environment: 'jsdom',
    globals: true,
    css: true,
    setupFiles: ['./src/test/webStorage.ts'],
    coverage: {
      include: ['src/**/*.{ts,tsx}'],
      exclude: [
        'src/**/*.test.{ts,tsx}',
        'src/**/*.d.ts',
        'src/types/**',
        'src/mocks/**',
        'src/test/**',
        'src/vite-env.d.ts',
      ],
    },
  },
})
