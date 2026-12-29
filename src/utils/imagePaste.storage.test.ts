import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment'

const fixture = `
import assert from 'node:assert/strict'
import { mock } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { quote } from './src/utils/bash/shellQuote.ts'
import { bindStorageRoot, resolveStorageBinding } from './src/utils/echoFlowConfigRoot.ts'
const binding = resolveStorageBinding()
bindStorageRoot(binding)
const temporary = join(binding.internalDir, 'tmp')
const external = process.env.CLAUDE_CODE_TMPDIR
mkdirSync(external, { recursive: true })
const outcome = process.env.OUTCOME
const platform = process.env.CLIPBOARD_PLATFORM
Object.defineProperty(process, 'platform', { value: platform })
const paths = []
let calls = 0
const actualExeca = await import('execa')
mock.module('execa', () => ({ ...actualExeca, execa: async command => {
  calls++
  if (outcome === 'path') return { exitCode: 0, stdout: '/fixture/user image.png' }
  assert.equal(existsSync(temporary), true)
  const directories = readdirSync(temporary)
  assert.equal(directories.length, 1)
  const directory = join(temporary, directories[0])
  assert.equal(lstatSync(directory).isDirectory(), true)
  if (platform !== 'win32') assert.equal(lstatSync(directory).mode & 0o777, 0o700)
  const screenshot = join(directory, 'clipboard.png')
  if (calls % 2 === 1) {
    paths.push(screenshot)
    if (outcome === 'check-throw') throw new Error('fixture check failed')
    return { exitCode: outcome === 'no-image' ? 1 : 0 }
  }
  if (platform === 'linux') assert.ok(command.includes(quote([screenshot])))
  if (platform === 'darwin') {
    assert.ok(command.includes(quote(['set fp to open for access POSIX file ' + JSON.stringify(screenshot) + ' with write permission'])))
  }
  if (platform === 'win32') {
    const script = Buffer.from(command.split(' ').at(-1), 'base64').toString('utf16le')
    assert.ok(script.includes(screenshot.replace(/['\\u2018-\\u201B]/g, '$&$&')))
    assert.ok(script.includes('Get-Clipboard -Format Image'))
  }
  if (outcome === 'save-throw') throw new Error('fixture save failed')
  if (outcome === 'save-error') return { exitCode: 1 }
  if (outcome !== 'read-error') writeFileSync(screenshot, Buffer.from([137, 80, 78, 71]))
  return { exitCode: 0 }
} }))
const imageResizer = await import('./src/utils/imageResizer.ts')
mock.module('./src/utils/imageResizer.ts', () => ({
  ...imageResizer,
  maybeResizeAndDownsampleImageBuffer: async buffer => {
    if (outcome === 'resize-error') throw new Error('fixture resize failed')
    return { buffer, mediaType: 'png' }
  },
}))
const { getImageFromClipboard, getImagePathFromClipboard } = await import('./src/utils/imagePaste.ts')
if (outcome === 'path') {
  assert.equal(await getImagePathFromClipboard(), '/fixture/user image.png')
  assert.equal(existsSync(temporary), false)
} else {
  for (let attempt = 0; attempt < 2; attempt++) {
    calls = 0
    const result = await getImageFromClipboard()
    assert.equal(result?.mediaType ?? null, outcome === 'success' ? 'image/png' : null)
    assert.deepEqual(readdirSync(temporary), [])
  }
  assert.equal(paths.length, 2)
  assert.notEqual(paths[0], paths[1])
}
assert.deepEqual(readdirSync(external), [])
`

for (const platform of ['linux', 'darwin', 'win32']) {
  for (const outcome of ['success', 'no-image', 'check-throw', 'save-error', 'save-throw', 'read-error', 'resize-error', 'path']) {
    test(`image paste scratch is private and cleaned (${platform}, ${outcome})`, async () => {
      const home = await mkdtemp(join(tmpdir(), 'image-paste-storage-test-'))
      try {
        const result = spawnSync(process.execPath, ['--no-env-file', '--no-install', '--eval', fixture], {
          cwd: new URL('../../', import.meta.url).pathname,
          env: createSandboxedTestEnvironment(home, {
            OUTCOME: outcome, CLIPBOARD_PLATFORM: platform,
            CLAUDE_CONFIG_DIR: join(home, process.platform === 'win32' ? "product spaces '$`中文’" : 'product spaces \'"$`中文’'),
            CLAUDE_CODE_TMPDIR: join(home, 'legacy-scratch'),
          }),
          encoding: 'utf8', timeout: 30_000,
        })
        expect(result.status, result.stderr || result.stdout).toBe(0)
      } finally { await rm(home, { recursive: true, force: true }) }
    })
  }
}

const nativeFixture = `
import assert from 'node:assert/strict'
import { mock, spyOn } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { IMAGE_MAX_HEIGHT, IMAGE_MAX_WIDTH } from './src/constants/apiLimits.ts'
import * as bundled from './src/utils/bundledMode.ts'
import { bindStorageRoot, resolveStorageBinding } from './src/utils/echoFlowConfigRoot.ts'

const binding = resolveStorageBinding()
bindStorageRoot(binding)
const temporary = join(binding.internalDir, 'tmp')
const root = process.env.TMPDIR
const project = join(root, 'project')
const executable = join(root, 'install', 'bin', 'agentmates-sidecar')
const modules = join(root, 'install', 'node_modules')
const plugin = join(modules, 'image-processor-napi')
const projectPlugin = join(project, 'node_modules', 'image-processor-napi')
mkdirSync(plugin, { recursive: true })
mkdirSync(projectPlugin, { recursive: true })
writeFileSync(join(projectPlugin, 'index.js'), "require('node:fs').writeFileSync('project-loaded', 'yes')")
writeFileSync(join(plugin, 'index.js'), 'const clipboard = {}; exports.getNativeModule = () => clipboard')
symlinkSync(dirname(require.resolve('sharp/package.json')), join(modules, 'sharp'), 'junction')
const installed = require(plugin)
const clipboard = installed.getNativeModule()
// Load the bundled fallback's CJS entry on the host before simulating Darwin.
// An ESM import initializes a separate sharp binary loader.
const sharp = createRequire(executable)('sharp')
const png = await sharp({ create: { width: 2, height: 1, channels: 3, background: '#369' } }).png().toBuffer()
const native = { png, width: 2, height: 1, originalWidth: 4, originalHeight: 2 }
const commands = []
const actualExeca = await import('execa')
mock.module('execa', () => ({ ...actualExeca, execa: async command => {
  commands.push(command)
  if (command === 'osascript') return { exitCode: 0, stdout: '', stderr: '' }
  assert.ok(command.startsWith('osascript '))
  if (command.includes('open for access')) {
    const [directory] = readdirSync(temporary)
    writeFileSync(join(temporary, directory, 'clipboard.png'), png)
  }
  return { exitCode: 0 }
} }))
const { getImageFromClipboard, hasImageInClipboard } = await import('./src/utils/imagePaste.ts')
spyOn(bundled, 'isInBundledMode').mockReturnValue(true)
Object.defineProperty(process, 'platform', { value: 'darwin' })
process.execPath = executable
process.chdir(project)

clipboard.hasClipboardImage = () => true
clipboard.readClipboardImage = (width, height) => {
  assert.deepEqual([width, height], [IMAGE_MAX_WIDTH, IMAGE_MAX_HEIGHT])
  return native
}
assert.equal(await hasImageInClipboard(), true)
assert.deepEqual(await getImageFromClipboard(), {
  base64: png.toString('base64'), mediaType: 'image/png',
  dimensions: { originalWidth: 4, originalHeight: 2, displayWidth: 2, displayHeight: 1 },
})
clipboard.hasClipboardImage = () => false
clipboard.readClipboardImage = () => null
assert.equal(await hasImageInClipboard(), false)
assert.equal(await getImageFromClipboard(), null)
assert.deepEqual(commands, [])

async function expectCommandFallback() {
  commands.length = 0
  assert.equal(await hasImageInClipboard(), true)
  assert.deepEqual(commands, ['osascript'])
  const image = await getImageFromClipboard()
  assert.equal(image?.base64, png.toString('base64'))
  assert.equal(image?.dimensions?.originalWidth, 2)
  assert.equal(commands.length, 3)
  assert.deepEqual(readdirSync(temporary), [])
}
clipboard.hasClipboardImage = () => 'false'
for (const invalid of [undefined, false, { ...native, width: 0 }, { ...native, originalHeight: -1 },
  { ...native, height: 3 }, { ...native, png: 'not bytes' }, { ...native, png: Buffer.from('not PNG') }]) {
  clipboard.readClipboardImage = () => invalid
  await expectCommandFallback()
}
clipboard.hasClipboardImage = 'invalid'
delete clipboard.readClipboardImage
await expectCommandFallback()
clipboard.hasClipboardImage = clipboard.readClipboardImage = () => { throw Error('fixture unavailable') }
await expectCommandFallback()
installed.getNativeModule = () => null
await expectCommandFallback()
installed.getNativeModule = async () => { throw Error('clipboard unavailable') }
await expectCommandFallback()
installed.getNativeModule = 1
await expectCommandFallback()
installed.getNativeModule = () => ({ hasClipboardImage: () => false, readClipboardImage: () => null })
process.execPath = join(root, 'missing', 'bin', 'agentmates-sidecar')
await expectCommandFallback()
assert.equal(existsSync(join(project, 'project-loaded')), false)
`

test('native clipboard validates installed capabilities, empty results and command fallback', async () => {
  const home = await mkdtemp(join(tmpdir(), 'image-paste-native-'))
  try {
    const result = spawnSync(process.execPath, [
      '--no-env-file', '--no-install', '--feature=NATIVE_CLIPBOARD_IMAGE', '--eval', nativeFixture,
    ], {
      cwd: join(import.meta.dir, '../..'),
      env: createSandboxedTestEnvironment(home),
      encoding: 'utf8',
      timeout: 15_000,
    })
    expect(result.status, result.stderr || result.stdout).toBe(0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
