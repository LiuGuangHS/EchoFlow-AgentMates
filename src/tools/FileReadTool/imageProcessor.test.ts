import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isCompiledImageProcessorUrl } from './imageProcessor'

const originalExecutable = process.execPath
const originalEmbeddedFiles = Bun.embeddedFiles
const directories: string[] = []

afterEach(async () => {
  Object.defineProperty(process, 'execPath', { value: originalExecutable })
  Bun.embeddedFiles = originalEmbeddedFiles
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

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
    const sourceModule = './imageProcessor.js?source-test'
    const { getImageCreator, getImageProcessor } = await import(sourceModule)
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
    expect(await requestProcessor(buffer).autoOrient!().metadata()).toMatchObject({ width: 4, height: 3 })
  })

  test.each([
    ['lib/index.js', { main: 'lib/index.js' }],
    ['dist/index.cjs', { type: 'module', exports: { '.': { require: './dist/index.cjs' } } }],
  ] as const)('loads bundled image APIs from the executable installation via %s', async (entry, manifest) => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'agentmates-image-module-'))
    directories.push(root)
    const moduleDirectory = join(root, 'app.asar.unpacked', 'node_modules', 'sharp')
    const executable = join(root, 'app.asar.unpacked', 'src-tauri', 'binaries', 'agentmates-sidecar')
    const moduleEntry = join(moduleDirectory, entry)
    await mkdir(dirname(moduleEntry), { recursive: true })
    await mkdir(dirname(executable), { recursive: true })
    await writeFile(join(moduleDirectory, 'package.json'), JSON.stringify({ name: 'sharp', ...manifest }))
    await writeFile(moduleEntry, 'module.exports = () => __filename\n')
    Object.defineProperty(process, 'execPath', { value: executable })
    Bun.embeddedFiles = [new Blob(['compiled fixture'])] as typeof Bun.embeddedFiles

    const bundledModule = `./imageProcessor.js?bundled-test=${encodeURIComponent(entry)}`
    const { getImageCreator, getImageProcessor } = await import(bundledModule)
    const processor = await getImageProcessor()
    const creator = await getImageCreator()
    expect(processor(Buffer.alloc(0))).toBe(moduleEntry)
    const requestProcessor = await getImageProcessor({ requireAutoOrient: true })
    expect(requestProcessor(Buffer.alloc(0))).toBe(moduleEntry)
    expect(creator({ create: {
      width: 1, height: 1, channels: 3, background: { r: 0, g: 0, b: 0 },
    } })).toBe(moduleEntry)
  })
})
