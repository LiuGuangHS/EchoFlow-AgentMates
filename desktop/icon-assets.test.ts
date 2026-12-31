import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

/**
 * Guards on the icon assets, because nothing else does.
 *
 * `scripts/quality-gate/package-smoke/` makes no icon assertions, so a build
 * that ships a stale or half-replaced icon set goes green on every pipeline.
 * The rules below were each learned by breaking them.
 */
const desktopRoot = __dirname
const icons = path.join(desktopRoot, 'resources', 'icons')
const brandSvg = path.resolve(desktopRoot, '..', 'brand', 'echoflow-logo.svg')

const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

describe('icon assets', () => {
  it.each([
    { file: 'installerHeader.bmp', width: 150, height: 57, size: 39, left: 101, top: 9 },
    { file: 'installerSidebar.bmp', width: 164, height: 314, size: 80, left: 42, top: 117 },
  ])('keeps $file white with only a faint canonical mark', async ({ file, width, height, size, left, top }) => {
    const bmp = readFileSync(path.join(desktopRoot, 'build', file))
    const stride = Math.ceil(width * 3 / 4) * 4
    expect(bmp.toString('ascii', 0, 2)).toBe('BM')
    expect(bmp.readUInt32LE(2)).toBe(bmp.length)
    expect(bmp.readUInt32LE(10)).toBe(54)
    expect(bmp.readInt32LE(18)).toBe(width)
    expect(bmp.readInt32LE(22)).toBe(height)
    expect(bmp.readUInt16LE(28)).toBe(24)
    expect(bmp.readUInt32LE(30)).toBe(0)
    expect(bmp.length).toBe(54 + stride * height)

    const mark = await sharp(brandSvg).resize(size, size).ensureAlpha().raw().toBuffer()
    let backgroundPixelsWithColor = 0
    let maxError = 0
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const pixel = 54 + (height - 1 - y) * stride + x * 3
        if (x < left || x >= left + size || y < top || y >= top + size) {
          if (bmp.readUIntLE(pixel, 3) !== 0xffffff) backgroundPixelsWithColor++
          continue
        }
        const source = ((y - top) * size + x - left) * 4
        const opacity = mark[source + 3]! / 255 * 0.05
        for (let channel = 0; channel < 3; channel++) {
          const expected = 255 - (255 - mark[source + channel]!) * opacity
          maxError = Math.max(maxError, Math.abs(bmp[pixel + 2 - channel]! - expected))
        }
      }
    }
    expect(backgroundPixelsWithColor).toBe(0)
    expect(maxError).toBeLessThanOrEqual(1)
  })

  it('keeps the desktop and native vector marks generated from the canonical SVG', () => {
    const source = readFileSync(brandSvg)
    for (const file of [
      'public/app-icon.svg',
      'resources/app-icon.svg',
      'resources/app-icon-macos.svg',
      'resources/icons/tray/tray.svg',
    ]) {
      expect(readFileSync(path.join(desktopRoot, file))).toEqual(source)
    }
  })

  it('renders the desktop application icon from the canonical SVG source', async () => {
    const expected = await sharp(brandSvg).resize(1024, 1024, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer()
    expect(readFileSync(path.join(desktopRoot, 'public/app-icon.png'))).toEqual(expected)
  })

  it('keeps resources/app-icon.png byte-identical to public/app-icon.png', () => {
    // resources/app-icon.png is the canonical 1024 RGBA source the platform
    // icon set gets regenerated from — a directive that lived only in a commit
    // body, which is exactly why a later rebrand replaced everything except
    // this file and left a stale source primed to overwrite the new set.
    const source = path.join(desktopRoot, 'resources', 'app-icon.png')
    const runtime = path.join(desktopRoot, 'public', 'app-icon.png')
    expect(sha(source)).toBe(sha(runtime))
  })

  it('ships the sizes Linux actually looks for', () => {
    // electron-builder points `linux.icon` at the whole icons/ directory and
    // keeps only files named NxN. `icon.png` (512) has no dimensions in its
    // name and `128x128@2x.png` (256) collides with `128x128.png`, so both are
    // dropped — which once left the largest Linux icon at 310px, from a
    // Windows Store asset, and blurry on HiDPI.
    const present = new Set(readdirSync(icons))
    for (const size of [32, 64, 128, 256, 512]) {
      expect(present.has(`${size}x${size}.png`)).toBe(true)
    }
  })

  it('carries a packaged icon for every desktop platform', () => {
    // mac.icon / win.icon in package.json name these two directly; a missing
    // file makes electron-builder silently fall back to the Electron logo.
    for (const file of ['icon.icns', 'icon.ico', 'icon.png']) {
      const full = path.join(icons, file)
      expect(existsSync(full)).toBe(true)
      expect(readFileSync(full).byteLength).toBeGreaterThan(1024)
    }
  })

  it('serves a favicon to the H5 client', () => {
    // The same index.html the Electron window loads is what a phone browser
    // gets over H5 remote access, where a missing icon means a blank tab.
    const html = readFileSync(path.join(desktopRoot, 'index.html'), 'utf8')
    expect(html).toMatch(/<link\s+rel="icon"/)
  })
})
