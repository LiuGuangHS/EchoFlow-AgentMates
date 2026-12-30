import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'path'
import { pdfjsAssets } from './scripts/vite-pdfjs-assets.ts'

const host = process.env.ECHOFLOW_BROWSER_RENDERER_HOST?.trim()

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss(), pdfjsAssets()],
  build: {
    // The H5 entry also serves Safari 15 and older embedded WebKit clients.
    target: ['es2021', 'safari15'],
    chunkSizeWarningLimit: 2200,
    rollupOptions: {
      // The workspace and tab chunks import the entry's Zustand factory during
      // module evaluation. Preserve dependency order across split chunks.
      output: { strictExecutionOrder: true },
      onwarn(warning, warn) {
        if (warning.code === 'INEFFECTIVE_DYNAMIC_IMPORT') return
        warn(warning)
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
    },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: 'ws', host, port: 1421 } : undefined,
    watch: {
      ignored: ['**/resources/binaries/**', '**/resources/preview-agent.js*', '**/src-tauri/**'],
    },
  },
})
