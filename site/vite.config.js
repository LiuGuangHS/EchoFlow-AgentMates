import { defineConfig } from 'vite'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import { generateDocsManifest, paths } from './scripts/generate-docs-manifest.mjs'

const imageMimeTypes = {
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
}

function docsManifestPlugin() {
  return {
    name: 'agentmates-docs-manifest',
    async buildStart() {
      await generateDocsManifest()
    },
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
        const extension = path.extname(pathname).toLowerCase()
        if (!imageMimeTypes[extension]) {
          next()
          return
        }

        const sourcePath = path.resolve(paths.docsDir, pathname.replace(/^\/+/, ''))
        if (!sourcePath.startsWith(`${paths.docsDir}${path.sep}`)) {
          next()
          return
        }

        try {
          response.statusCode = 200
          response.setHeader('Content-Type', imageMimeTypes[extension])
          // Keep the public URL while serving the canonical product icon.
          response.end(await fs.readFile(pathname === '/images/app-icon.png'
            ? path.join(paths.repoDir, 'desktop/public/app-icon.png')
            : sourcePath))
        } catch {
          next()
        }
      })

      const releaseDir = path.join(paths.repoDir, 'release-notes')
      const desktopPackage = path.join(paths.repoDir, 'desktop/package.json')
      server.watcher.add([paths.docsDir, releaseDir, desktopPackage])
      server.watcher.on('all', async (event, changedPath) => {
        if (!['add', 'change', 'unlink'].includes(event)) return
        const file = path.resolve(changedPath)
        const markdown = file.endsWith('.md') && (file.startsWith(paths.docsDir + path.sep) || path.dirname(file) === releaseDir)
        if (!markdown && file !== desktopPackage) return

        try {
          await generateDocsManifest()
        } catch (error) {
          server.config.logger.error(error.message)
        }
      })
    }
  }
}

export default defineConfig({
  resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
  // GitHub Pages serves this repo under /<repo>/, so the asset base has to be
  // injected at build time. Defaults to '/' for local dev and custom domains.
  base: process.env.DOCS_BASE || '/',
  plugins: [docsManifestPlugin()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true
  },
  server: {
    port: 5173
  },
  preview: {
    port: 4173
  }
})
