import { describe, expect, spyOn, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import * as nodeModule from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import * as bundledMode from '../../utils/bundledMode.js'
import { isCompiledImageProcessorUrl } from './imageProcessor'

async function withInstallation(
  plugin: string | undefined,
  check: (api: typeof import('./imageProcessor.js'), root: string, executable: string) => Promise<void>,
  layout?: { entry: string; manifest: object },
) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'agentmates-image-module-'))
  const originalExecutable = process.execPath
  const originalCwd = process.cwd()
  try {
    const unpacked = join(root, 'app.asar.unpacked')
    const modules = join(unpacked, 'node_modules')
    const executable = join(unpacked, 'src-tauri', 'binaries', 'agentmates-sidecar')
    const project = join(root, 'user project')
    await mkdir(modules, { recursive: true })
    await mkdir(dirname(executable), { recursive: true })
    const moduleDirectory = join(modules, 'sharp')
    if (layout) {
      const moduleEntry = join(moduleDirectory, layout.entry)
      await mkdir(dirname(moduleEntry), { recursive: true })
      await writeFile(join(moduleDirectory, 'package.json'), JSON.stringify({ name: 'sharp', ...layout.manifest }))
      await writeFile(moduleEntry, 'module.exports = () => __filename\n')
    } else {
      // sharp exports only its entry point, in lib/ or dist/ depending on the version.
      await symlink(dirname(dirname(require.resolve('sharp'))), moduleDirectory, 'junction')
    }
    for (const name of ['sharp', 'image-processor-napi']) {
      const local = join(project, 'node_modules', name)
      await mkdir(local, { recursive: true })
      await writeFile(join(local, 'index.js'), "require('node:fs').writeFileSync('project-loaded', __filename)")
    }
    if (plugin !== undefined) {
      const installed = join(modules, 'image-processor-napi')
      await mkdir(installed)
      await writeFile(join(installed, 'index.js'), `require('node:fs').writeFileSync('installed-loaded', 'yes')\n${plugin}`)
    }
    process.execPath = executable
    process.chdir(project)
    using bundled = spyOn(bundledMode, 'isInBundledMode').mockReturnValue(true)
    // Both factories are cached for the lifetime of an installation.
    const api: typeof import('./imageProcessor.js') = await import(`./imageProcessor.js?bundled-test=${basename(root)}`)
    await check(api, root, executable)
    expect(existsSync(join(project, 'installed-loaded'))).toBe(plugin !== undefined)
    expect(existsSync(join(project, 'project-loaded'))).toBe(false)
  } finally {
    process.chdir(originalCwd)
    process.execPath = originalExecutable
    await rm(root, { recursive: true, force: true })
  }
}

describe('image processor module loading', () => {
  test.each([
    ['file:///B:/%7EBUN/root/agentmates-sidecar.exe', true],
    ['file:///B:/%7eBUN/root/agentmates-sidecar.exe', true],
    ['file:///B:/~BUN/root/agentmates-sidecar.exe', true],
    ['file:///$bunfs/root/agentmates-sidecar', true],
    ['file:///%24bunfs/root/agentmates-sidecar', true],
    ['file:///D:/中文%20项目/src/tools/FileReadTool/imageProcessor.ts', false],
    ['file:///home/user/project/src/tools/FileReadTool/imageProcessor.ts', false],
    ['file:///D:/project/~BUN-tools/imageProcessor.ts', false],
  ])('detects compiled image module URL %s as %s', (moduleUrl, expected) => {
    expect(isCompiledImageProcessorUrl(moduleUrl)).toBe(expected)
  })

  test('processes and creates images with the source-install sharp dependency', async () => {
    const { getImageCreator, getImageProcessor } = await import('./imageProcessor.js')
    const creator = await getImageCreator()
    const processor = await getImageProcessor()
    const buffer = await creator({ create: {
      width: 4, height: 3, channels: 3, background: { r: 20, g: 40, b: 60 },
    } }).png().toBuffer()
    expect(await processor(buffer).metadata()).toMatchObject({ width: 4, height: 3, format: 'png' })
    expect(await getImageCreator()).toBe(creator)
    expect(await getImageProcessor()).toBe(processor)
    const requestProcessor = await getImageProcessor({ requireAutoOrient: true })
    expect(typeof requestProcessor(buffer).autoOrient).toBe('function')
    const image = requestProcessor(buffer)
    if (!image.autoOrient) throw Error('Missing sharp autoOrient')
    expect(await image.autoOrient().metadata()).toMatchObject({ width: 4, height: 3 })
  })

  test.each([
    ['lib/index.js', { main: 'lib/index.js' }],
    ['dist/index.cjs', { type: 'module', exports: { '.': { require: './dist/index.cjs' } } }],
  ] as const)('loads bundled image APIs from the executable installation via %s', async (entry, manifest) => {
    await withInstallation(undefined, async ({ getImageCreator, getImageProcessor }, root) => {
      const moduleEntry = join(root, 'app.asar.unpacked', 'node_modules', 'sharp', entry)
      const processor = await getImageProcessor()
      const creator = await getImageCreator()
      // The fixture factory returns its filename in place of a sharp pipeline.
      expect<unknown>(processor(Buffer.alloc(0))).toBe(moduleEntry)
      const requestProcessor = await getImageProcessor({ requireAutoOrient: true })
      expect<unknown>(requestProcessor(Buffer.alloc(0))).toBe(moduleEntry)
      expect<unknown>(creator({ create: {
        width: 1, height: 1, channels: 3, background: { r: 0, g: 0, b: 0 },
      } })).toBe(moduleEntry)
    }, { entry, manifest })
  })

  test('loads both bundled image APIs from the executable installation instead of the project', async () => {
    await withInstallation(undefined, async ({ getImageCreator, getImageProcessor }, _root, executable) => {
      using loader = spyOn(nodeModule, 'createRequire')
      const processor = await getImageProcessor()
      const creator = await getImageCreator()
      const requestProcessor = await getImageProcessor({ requireAutoOrient: true })
      // The optional module and all three sharp entry points resolve from the installation.
      expect(loader.mock.calls.filter(([path]) => path === executable)).toHaveLength(4)
      const buffer = await creator({ create: {
        width: 1, height: 1, channels: 3, background: { r: 0, g: 0, b: 0 },
      } }).png().toBuffer()
      expect(await processor(buffer).metadata()).toMatchObject({ width: 1, height: 1, format: 'png' })
      expect(typeof requestProcessor(buffer).autoOrient).toBe('function')
    })
  })

  test.each(['exports.sharp', 'exports.default', 'module.exports'])('uses installed %s for processing only', async name => {
    const plugin = `
      const sharp = require('sharp')
      ${name} = input => {
        require('node:fs').appendFileSync('native-calls', 'process\\n')
        return sharp(input)
      }
    `
    await withInstallation(plugin, async ({ getImageCreator, getImageProcessor }, root, executable) => {
      const creator = await getImageCreator()
      const input = await creator({ create: {
        width: 6, height: 4, channels: 3, background: { r: 20, g: 40, b: 60 },
      } }).png().toBuffer()
      using loader = spyOn(nodeModule, 'createRequire')
      const processor = await getImageProcessor()
      expect(await getImageProcessor()).toBe(processor)
      const output = await processor(input).resize(3, 2).jpeg({ quality: 80 }).toBuffer()
      const png = await processor(output).png().toBuffer()
      expect(await processor(png).metadata()).toMatchObject({ width: 3, height: 2, format: 'png' })
      expect(loader.mock.calls.filter(([path]) => path === executable)).toHaveLength(1)
      const oriented = await getImageProcessor({ requireAutoOrient: true })
      expect(typeof oriented(output).autoOrient).toBe('function')
      expect(await oriented(output).metadata()).toMatchObject({ width: 3, height: 2, format: 'jpeg' })
      expect(await Bun.file(join(root, 'user project', 'native-calls')).text()).toBe('process\n'.repeat(3))
    })
  })

  test.each([
    ['missing factory', 'exports.sharp = {}'],
    ['throwing factory', "exports.sharp = () => { throw Error('native unavailable') }"],
    ['rejected factory', "exports.sharp = async () => { throw Error('native unavailable') }"],
    ['incomplete pipeline', 'exports.sharp = () => ({ metadata: () => ({ width: 1, height: 1, format: "png" }) })'],
    ['broken chain', "exports.sharp = input => Object.assign(require('sharp')(input), { resize: () => null })"],
    ['rejected resize', "exports.sharp = input => Object.assign(require('sharp')(input), { resize: async () => { throw Error('resize') } })"],
    ['bad metadata', "exports.sharp = input => Object.assign(require('sharp')(input), { metadata: async () => ({ width: 0, height: 1, format: 'png' }) })"],
    ['bad output', "exports.sharp = input => Object.assign(require('sharp')(input), { toBuffer: async () => 'not a buffer' })"],
    ['wrong format', "exports.sharp = input => Object.assign(require('sharp')(input), { toBuffer: async () => input })"],
    ['rejected encoding', "exports.sharp = input => Object.assign(require('sharp')(input), { toBuffer: async () => { throw Error('encode') } })"],
  ])('replays the original resize and encoding with sharp on native failure (%s)', async (_reason, plugin) => {
    await withInstallation(plugin, async ({ getImageCreator, getImageProcessor }) => {
      const creator = await getImageCreator()
      const input = await creator({ create: {
        width: 6, height: 4, channels: 3, background: { r: 20, g: 40, b: 60 },
      } }).png().toBuffer()
      const processor = await getImageProcessor()
      expect(await processor(input).metadata()).toMatchObject({ width: 6, height: 4, format: 'png' })
      const output = await processor(input).resize(3, 2, { fit: 'inside' }).webp({ lossless: true }).toBuffer()
      const sharp = await getImageProcessor({ requireAutoOrient: true })
      expect(await sharp(output).metadata()).toMatchObject({ width: 3, height: 2, format: 'webp' })
    })
  })
})
