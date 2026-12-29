import '../../preload.ts'
import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { PRODUCT_NAME } from '../utils/productIdentity.generated.js'
import { checkRecordingAvailability } from './voice.js'

test('remote sessions direct the user to the local application for microphone access', async () => {
  const previous = process.env.CLAUDE_CODE_REMOTE
  process.env.CLAUDE_CODE_REMOTE = '1'
  try {
    const result = await checkRecordingAvailability()
    expect(result.available).toBe(false)
    expect(result.reason).toContain('microphone')
    expect(result.reason).toContain(`run ${PRODUCT_NAME} locally`)
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_REMOTE
    else process.env.CLAUDE_CODE_REMOTE = previous
  }
})

// Exercise the real service with an isolated module tree, executable and PATH.
// Neither installed native bindings nor host recorder commands are in the fixture.
async function runVoice(
  control: string,
  commands: Record<string, string>,
  { plugin, bundled = false }: { plugin?: string; bundled?: boolean } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'voice-control-'))
  try {
    const bin = join(root, 'bin')
    const project = join(root, 'project')
    const source = join(root, 'source')
    const installation = join(root, 'app.asar.unpacked')
    const binaries = join(installation, 'src-tauri/binaries')
    await mkdir(binaries, { recursive: true })
    await mkdir(bin)
    const projectPlugin = join(project, 'node_modules/audio-capture-napi')
    await mkdir(projectPlugin, { recursive: true })
    await writeFile(join(projectPlugin, 'index.js'), 'globalThis.events.push("project module loaded")')
    if (plugin) {
      const installed = join(bundled ? installation : source, 'node_modules/audio-capture-napi')
      await mkdir(installed, { recursive: true })
      await writeFile(join(installed, 'index.js'), plugin)
    }
    await mkdir(join(source, 'services'), { recursive: true })
    await copyFile(join(import.meta.dir, 'voice.ts'), join(source, 'services/voice.ts'))
    await symlink(join(import.meta.dir, '../utils'), join(source, 'utils'), 'junction')
    for (const [name, script] of Object.entries(commands)) {
      await writeFile(join(bin, name), '#!/bin/sh\n' + script, { mode: 0o755 })
    }
    const result = spawnSync(process.execPath, [
      '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
      '--preload', join(import.meta.dir, '../../preload.ts'), '--eval', `
        import assert from 'node:assert/strict'
        globalThis.events = []
        if (process.env.SIDECAR_FIXTURE === '1') {
          process.execPath = process.env.FIXTURE_EXECUTABLE
          Object.assign(Bun, { embeddedFiles: [new Blob(['fixture'])] })
        }
        const voice = await import('../source/services/voice.ts')
        assert.deepEqual(events, [])
        try {
          ${control}
        } finally {
          voice.stopRecording()
        }
        assert.ok(!events.includes('project module loaded'))
      `,
    ], {
      cwd: project,
      env: createSandboxedTestEnvironment(root, {
        PATH: bin,
        SIDECAR_FIXTURE: bundled ? '1' : '0',
        FIXTURE_EXECUTABLE: join(binaries, 'agentmates-sidecar'),
      }),
      encoding: 'utf8',
      timeout: 5000,
    })
    expect(result.status, result.stderr || result.error?.message).toBe(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const recordOnce = `
  const [deps, first, second] = await Promise.all([
    voice.checkVoiceDependencies(), voice.checkRecordingAvailability(), voice.checkRecordingAvailability(),
  ])
  assert.deepEqual(deps, { available: true, missing: [], installCommand: null })
  assert.deepEqual(first, { available: true, reason: null })
  assert.deepEqual(second, first)
  const chunks = []
  const done = Promise.withResolvers()
  let ends = 0
  const started = await voice.startRecording(
    chunk => chunks.push(chunk),
    () => { ends++; done.resolve() },
    { silenceDetection: false },
  )
  assert.equal(started, true)
  assert.ok(!events.includes('start'))
  await done.promise
  assert.equal(ends, 1)
`

test.skipIf(process.platform !== 'linux')('missing native capture falls back to a shared arecord probe and raw PCM', async () => {
  await runVoice(recordOnce + `
    assert.equal(Buffer.concat(chunks).toString(), 'ALSA')
    assert.equal(await Bun.file('probes').text(), 'probe')
  `, {
    arecord: `
      case "$*" in
        --version) exit 0 ;;
        "-f S16_LE -r 16000 -c 1 -t raw /dev/null") printf probe >> probes ;;
        "-f S16_LE -r 16000 -c 1 -t raw -q -") printf ALSA ;;
        *) exit 1 ;;
      esac
    `,
    rec: 'printf wrong-backend',
  })
})

const sox = `
  case "$*" in
    --version) exit 0 ;;
    "-q --buffer 1024 -t raw -r 16000 -e signed -b 16 -c 1 -") printf SOX ;;
    *) exit 1 ;;
  esac
`

const useMacBranch = `Object.defineProperty(process, 'platform', { value: 'darwin' })`
const nativeMethods = `
  isNativeAudioAvailable() { return true },
  isNativeRecordingActive() { return false },
  startNativeRecording(data, end) {
    events.push('start')
    globalThis.deliver = data
    globalThis.finish = end
    return true
  },
  stopNativeRecording() { events.push('stop') },
`

test('the sidecar loads native capture from its installation and stops push-to-talk once', async () => {
  await runVoice(useMacBranch + `
    process.env.CLAUDE_CODE_REMOTE = '1'
    assert.equal((await voice.checkRecordingAvailability()).available, false)
    assert.deepEqual(events, [])
    delete process.env.CLAUDE_CODE_REMOTE
    const [deps, availability] = await Promise.all([
      voice.checkVoiceDependencies(), voice.checkRecordingAvailability(),
    ])
    assert.equal(deps.available, true)
    assert.equal(availability.available, true)
    assert.deepEqual(events, ['installed'])
    const chunks = []
    const started = await voice.startRecording(data => chunks.push(data), () => events.push('end'), {
      silenceDetection: false,
    })
    assert.equal(started, true)
    deliver('invalid')
    deliver(Buffer.from('PCM'))
    finish()
    voice.stopRecording()
    voice.stopRecording()
    assert.deepEqual(chunks, [Buffer.from('PCM')])
    assert.deepEqual(events, ['installed', 'start', 'stop'])
  `, {}, { bundled: true, plugin: `events.push('installed'); module.exports = { ${nativeMethods} }` })
})

test('Windows reports unavailable native capture without loading a project module', async () => {
  await runVoice(`
    Object.defineProperty(process, 'platform', { value: 'win32' })
    assert.equal((await voice.checkVoiceDependencies()).available, false)
    const availability = await voice.checkRecordingAvailability()
    assert.equal(availability.available, false)
    assert.match(availability.reason, /native audio module/)
    assert.equal(await voice.startRecording(assert.fail, assert.fail), false)
  `, { rec: sox, arecord: 'printf wrong-backend' }, { bundled: true })
})

for (const [scenario, plugin] of Object.entries({
  'load exception': 'throw new Error("incompatible binary")',
  'incomplete API': 'export function isNativeAudioAvailable() { return true }',
  'unavailable binary': `export default { ${nativeMethods} isNativeAudioAvailable() { throw new Error("dlopen") } }`,
  'non-boolean availability': `export default { ${nativeMethods} isNativeAudioAvailable() { return "false" } }`,
  'rejected availability': `export default { ${nativeMethods} async isNativeAudioAvailable() { throw new Error("async") } }`,
  'invalid active state': `export default { ${nativeMethods} isNativeRecordingActive() { return 1 } }`,
  'active state exception': `export default { ${nativeMethods} isNativeRecordingActive() { throw new Error("device") } }`,
  'failed previous stop': `export default { ${nativeMethods}
    isNativeRecordingActive() { return true },
    stopNativeRecording() { return false }
  }`,
  'declined start': `export default { ${nativeMethods} startNativeRecording() { return false } }`,
  'start exception': `export default { ${nativeMethods} startNativeRecording() { throw new Error("unavailable") } }`,
  'rejected start': `export default { ${nativeMethods} async startNativeRecording() { throw new Error("async") } }`,
  'invalid start result': `export default { ${nativeMethods} startNativeRecording(data) {
    data(Buffer.from("premature"))
    queueMicrotask(() => data(Buffer.from("rejected")))
    return "true"
  } }`,
})) {
  test.skipIf(process.platform === 'win32')('SoX handles native ' + scenario, async () => {
    await runVoice(useMacBranch + recordOnce + `
      assert.equal(Buffer.concat(chunks).toString(), 'SOX')
    `, { rec: sox }, { plugin })
  })
}

test('native callbacks belong to one recording and can finish it only once', async () => {
  await runVoice(useMacBranch + `
    const start = () => voice.startRecording(data => events.push(data.toString()), () => events.push('end'))
    assert.equal(await start(), true)
    const lateEnd = finish
    const lateData = deliver
    finish()
    finish()
    assert.equal(await start(), true)
    lateData(Buffer.from('stale'))
    lateEnd()
    deliver(Buffer.from('current'))
    voice.stopRecording()
    voice.stopRecording()
    assert.deepEqual(events, ['start', 'end', 'start', 'current', 'stop'])
  `, {}, { plugin: `export default { ${nativeMethods} }` })
})

test('native stop errors cannot re-enter cleanup or prevent a later recording', async () => {
  await runVoice(useMacBranch + `
    const start = () => voice.startRecording(assert.fail, assert.fail, { silenceDetection: false })
    assert.equal(await start(), true)
    voice.stopRecording()
    voice.stopRecording()
    assert.equal(await start(), true)
    voice.stopRecording()
    assert.deepEqual(events, ['start', 'stop', 'start', 'stop'])
  `, {}, { plugin: `export default { ${nativeMethods}
    stopNativeRecording() { events.push('stop'); finish(); throw new Error("device closed") }
  }` })
})

test('valid named exports preserve synchronous PCM and deferred silence detection', async () => {
  await runVoice(useMacBranch + `
    const started = await voice.startRecording(data => events.push(data.toString()), () => events.push('end'))
    assert.equal(started, true)
    await new Promise(resolve => setImmediate(resolve))
    voice.stopRecording()
    assert.deepEqual(events, ['PCM', 'end'])
  `, {}, { plugin: `
    export function isNativeAudioAvailable() { return true }
    export function isNativeRecordingActive() { return false }
    export function startNativeRecording(data, end) {
      data(Buffer.from('PCM'))
      queueMicrotask(end)
      return true
    }
    export function stopNativeRecording() { events.push('stop') }
  ` })
})

test.skipIf(process.platform === 'win32')('client stop cancels pending starts and a late close cannot finish the next recorder', async () => {
  await runVoice(`
    const cancelled = voice.startRecording(assert.fail, assert.fail)
    voice.stopRecording()
    assert.equal(await cancelled, false)

    const ready = Promise.withResolvers()
    const next = Promise.withResolvers()
    const ended = Promise.withResolvers()
    let ends = 0
    const first = voice.startRecording(assert.fail, assert.fail)
    const latest = voice.startRecording(() => ready.resolve(), assert.fail)
    assert.deepEqual(await Promise.all([first, latest]), [false, true])
    await ready.promise
    voice.stopRecording()
    const started = await voice.startRecording(() => next.resolve(), () => {
      ends++
      ended.resolve()
    })
    assert.equal(started, true)
    await next.promise
    voice.stopRecording()
    voice.stopRecording()
    await ended.promise
    assert.equal(ends, 1)
    assert.equal(await Bun.file('started').text(), 'xx')
  `, { rec: `
    if [ "$1" = --version ]; then exit 0; fi
    printf x >> started
    printf PCM
    read -r line
  ` })
})

test.skipIf(process.platform === 'win32')('a recorder spawn error and close only signal one end', async () => {
  await runVoice(`
    let ends = 0
    assert.equal((await voice.checkVoiceDependencies()).available, false)
    assert.equal((await voice.checkRecordingAvailability()).available, false)
    const started = await voice.startRecording(assert.fail, () => { ends++ })
    assert.equal(started, false)
    process.once('beforeExit', () => assert.equal(ends, 1))
  `, {})
})

test.skipIf(process.platform !== 'linux')('a failed ALSA probe falls through to SoX outside WSL', async () => {
  await runVoice(`
    const { spyOn } = await import('bun:test')
    const platform = await import('../source/utils/platform.ts')
    spyOn(platform, 'getPlatform').mockReturnValue('linux')
    assert.equal(await voice.requestMicrophonePermission(), true)
  ` + recordOnce + `
    assert.equal(Buffer.concat(chunks).toString(), 'SOX')
    assert.equal(await Bun.file('probes').text(), 'probe')
  `, {
    arecord: 'if [ "$1" = --version ]; then exit 0; fi\nprintf probe >> probes\nexit 1',
    rec: sox,
  })
})

test.skipIf(process.platform !== 'linux')('WSL keeps its device guidance when ALSA cannot open the device', async () => {
  await runVoice(`
    const { spyOn } = await import('bun:test')
    const platform = await import('../source/utils/platform.ts')
    spyOn(platform, 'getPlatform').mockReturnValue('wsl')
    const result = await voice.checkRecordingAvailability()
    assert.equal(result.available, false)
    assert.match(result.reason, /WSL2 with WSLg/)
    assert.equal(await Bun.file('unexpected').exists(), false)
  `, { arecord: 'exit 1', rec: 'printf rec >> unexpected' })
})

test('native push-to-talk flushes queued PCM on stop without closing twice', async () => {
  await runVoice(useMacBranch + `
    assert.equal(await voice.startRecording(
      data => events.push(data.toString()), assert.fail, { silenceDetection: false },
    ), true)
    queueMicrotask(() => deliver(Buffer.from('tail')))
    voice.stopRecording()
    voice.stopRecording()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(events, ['start', 'stop', 'tail'])
  `, {}, { plugin: `export default { ${nativeMethods} }` })
})
