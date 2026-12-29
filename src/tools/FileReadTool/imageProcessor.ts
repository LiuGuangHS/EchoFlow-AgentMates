import { createRequire } from 'node:module'
import type { Create, JpegOptions, PngOptions, ResizeOptions, WebpOptions } from 'sharp'
import { isInBundledMode } from '../../utils/bundledMode.js'

type ImageMetadata = { width: number; height: number; format: string; orientation?: number }

export type SharpInstance = {
  metadata(): Promise<ImageMetadata>
  autoOrient?(): SharpInstance
  resize(
    width: number,
    height: number,
    options?: Pick<ResizeOptions, 'fit' | 'withoutEnlargement'>,
  ): SharpInstance
  jpeg(options?: Pick<JpegOptions, 'quality'>): SharpInstance
  png(options?: Pick<PngOptions, 'compressionLevel' | 'palette' | 'colors'>): SharpInstance
  webp(options?: Pick<WebpOptions, 'quality' | 'lossless'>): SharpInstance
  toBuffer(): Promise<Buffer>
}

export type SharpFunction = (input: Buffer) => SharpInstance

type SharpCreator = (options: { create: Create }) => SharpInstance
type SharpModule = typeof import('sharp').default

let imageProcessor: SharpFunction | undefined
let imageCreator: SharpCreator | undefined

function isPackaged() {
  return isInBundledMode() || isCompiledImageProcessorUrl(import.meta.url)
}

// The native package is optional and may expose processing and clipboard
// support independently. Resolve it from the installation, never the caller's cwd.
export function loadNativeImageModule(): unknown {
  const requireImage = createRequire(isPackaged() ? process.execPath : import.meta.url)
  return requireImage('image-processor-napi')
}

function nativeFactory(plugin: unknown): (input: Buffer) => unknown {
  let factory = plugin
  if (plugin && (typeof plugin === 'object' || typeof plugin === 'function')) {
    if ('sharp' in plugin && typeof plugin.sharp === 'function') factory = plugin.sharp
    else if ('default' in plugin && typeof plugin.default === 'function') factory = plugin.default
  }
  if (typeof factory !== 'function') throw new Error('Native image processor has no image factory')
  return input => factory(input)
}

export async function getImageProcessor(
  options: { requireAutoOrient?: boolean } = {},
): Promise<SharpFunction> {
  // Request-level re-encoding must preserve EXIF display orientation. The
  // optional native processor has no orientation contract; use shipped sharp
  // through the same executable-relative loader as other bundled fallbacks.
  if (options.requireAutoOrient) return loadSharp()
  if (imageProcessor) return imageProcessor

  if (isPackaged()) {
    try {
      const factory = nativeFactory(loadNativeImageModule())
      imageProcessor = input => nativePipeline(input, factory)
      return imageProcessor
    } catch (error) {
      warnNativeFallback(error)
    }
  }

  imageProcessor = await loadSharp()
  return imageProcessor
}

/**
 * Get image creator for generating new images from scratch.
 * Note: image-processor-napi doesn't support image creation,
 * so this always uses sharp directly.
 */
export async function getImageCreator(): Promise<SharpCreator> {
  imageCreator ??= await loadSharp()
  return imageCreator
}

async function loadSharp(): Promise<SharpModule> {
  // External imports in a compiled Bun executable otherwise resolve from the
  // caller's project. The desktop ships sharp beside the executable's ancestors
  // in app.asar.unpacked/node_modules, outside Electron's virtual ASAR filesystem.
  if (isPackaged()) {
    const installed: SharpModule | { default: SharpModule } = createRequire(process.execPath)('sharp')
    const sharp = typeof installed === 'function' ? installed : installed.default
    if (typeof sharp !== 'function') throw new Error('Missing installed sharp factory')
    return sharp
  }
  return (await import('sharp')).default
}

export function isCompiledImageProcessorUrl(moduleUrl: string): boolean {
  // Windows Bun URLs encode ~BUN as %7EBUN, even without embedded assets.
  const modulePath = decodeURIComponent(new URL(moduleUrl).pathname)
  return modulePath.includes('/$bunfs/') || modulePath.includes('/~BUN/')
}

function warnNativeFallback(error: unknown) {
  const reason = error instanceof Error ? error.message : String(error)
  console.warn('Native image processor not available, falling back to sharp:', reason)
}

type NativeImage = {
  [K in Exclude<keyof SharpInstance, 'autoOrient'>]: (...args: Parameters<SharpInstance[K]>) => unknown
}

function isNativeImage(value: unknown): value is NativeImage {
  return typeof value === 'object' && value !== null &&
    ['metadata', 'resize', 'jpeg', 'png', 'webp', 'toBuffer'].every(
      method => typeof Reflect.get(value, method) === 'function',
    )
}

function isMetadata(value: unknown): value is ImageMetadata {
  return typeof value === 'object' && value !== null &&
    'width' in value && typeof value.width === 'number' && Number.isSafeInteger(value.width) && value.width > 0 &&
    'height' in value && typeof value.height === 'number' && Number.isSafeInteger(value.height) && value.height > 0 &&
    'format' in value && typeof value.format === 'string' && value.format.trim().length > 0 &&
    (!('orientation' in value) || value.orientation === undefined ||
      (typeof value.orientation === 'number' && Number.isInteger(value.orientation) &&
        value.orientation >= 1 && value.orientation <= 8))
}

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')

export function isPngBuffer(value: unknown): value is Buffer {
  return Buffer.isBuffer(value) && value.length >= 24 && value.subarray(0, 8).equals(pngSignature)
}

// A native method can fail after resize or encoding. Keep the requested steps
// so sharp can process the original input with the same options on failure.
function nativePipeline(input: Buffer, create: (input: Buffer) => unknown): SharpInstance {
  const steps: Array<(image: NativeImage) => unknown> = []
  let format: 'jpeg' | 'png' | 'webp' | undefined

  function validOutput(value: unknown, expected: typeof format): value is Buffer {
    if (!Buffer.isBuffer(value) || !value.length) return false
    if (expected === 'png') return isPngBuffer(value)
    if (expected === 'jpeg') return value[0] === 0xff && value[1] === 0xd8 && value[2] === 0xff
    if (expected === 'webp') {
      return value.toString('ascii', 0, 4) === 'RIFF' && value.toString('ascii', 8, 12) === 'WEBP'
    }
    return true
  }

  async function run<T>(
    method: 'metadata' | 'toBuffer',
    valid: (value: unknown, expected: typeof format) => value is T,
  ): Promise<T> {
    const operations = steps.slice()
    const expected = format
    async function execute(initial: unknown) {
      if (!isNativeImage(initial)) throw new Error('Incomplete image processor')
      let image = initial
      for (const step of operations) {
        const next = await step(image)
        if (!isNativeImage(next)) throw new Error('Invalid image processor chain')
        image = next
      }
      const output = await image[method]()
      if (!valid(output, expected)) throw new Error(`Invalid image processor ${method} result`)
      return output
    }
    try {
      return await execute(await create(input))
    } catch (error) {
      warnNativeFallback(error)
      const sharp = await loadSharp()
      return execute(sharp(input))
    }
  }

  return {
    resize(...args) {
      steps.push(image => image.resize(...args))
      return this
    },
    jpeg(...args) {
      format = 'jpeg'
      steps.push(image => image.jpeg(...args))
      return this
    },
    png(...args) {
      format = 'png'
      steps.push(image => image.png(...args))
      return this
    },
    webp(...args) {
      format = 'webp'
      steps.push(image => image.webp(...args))
      return this
    },
    metadata: () => run('metadata', isMetadata),
    toBuffer: () => run('toBuffer', validOutput),
  }
}
