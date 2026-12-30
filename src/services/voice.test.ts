import '../../preload.ts'
import { expect, mock, spyOn, test } from 'bun:test'
import * as childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import * as nodeModule from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import * as bundledMode from '../utils/bundledMode.js'
import * as log from '../utils/log.js'
import { PRODUCT_NAME } from '../utils/productIdentity.generated.js'
import * as voice from './voice.js'

test('remote sessions direct the user to the local application for microphone access', async () => {
  const previous = process.env.CLAUDE_CODE_REMOTE
  process.env.CLAUDE_CODE_REMOTE = '1'
  try {
    const result = await voice.checkRecordingAvailability()
    expect(result.available).toBe(false)
    expect(result.reason).toContain('microphone')
    expect(result.reason).toContain(`run ${PRODUCT_NAME} locally`)
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_REMOTE
    else process.env.CLAUDE_CODE_REMOTE = previous
  }
})

// The service caches the binding, but the device and its callbacks can change
// between the permission probe and subsequent recordings.
const capture = {
  isNativeAudioAvailable(): unknown { return true },
  isNativeRecordingActive(): unknown { return false },
  startNativeRecording(_data: (chunk: unknown) => void, _end: () => void): unknown { return true },
  stopNativeRecording(): unknown { return undefined },
}

async function withCapture(platform: 'win32' | 'darwin', run: () => Promise<void>) {
  const previous = process.platform
  using bundled = spyOn(bundledMode, 'isBundledWorkerHost').mockReturnValue(true)
  const installed = Object.assign((name: string) => {
    if (name !== 'audio-capture-napi') throw Error(name)
    return { default: capture }
  }, require)
  using loader = spyOn(nodeModule, 'createRequire').mockReturnValue(installed)
  Object.defineProperty(process, 'platform', { value: platform })
  try {
    await run()
  } finally {
    voice.stopRecording()
    Object.defineProperty(process, 'platform', { value: previous })
  }
}

test('microphone probe rechecks the device and cannot close the next push-to-talk stream', () =>
  withCapture('win32', async () => {
    using available = spyOn(capture, 'isNativeAudioAvailable')
      .mockImplementationOnce(() => { throw Error('device asleep') })
      .mockImplementationOnce(() => Promise.reject(Error('invalid async binding')))
    using start = spyOn(capture, 'startNativeRecording')
    using stop = spyOn(capture, 'stopNativeRecording')
    expect((await voice.checkVoiceDependencies()).available).toBe(false)
    expect((await voice.checkRecordingAvailability()).available).toBe(false)
    expect(await voice.checkRecordingAvailability()).toEqual({ available: true, reason: null })
    expect(await voice.requestMicrophonePermission()).toBe(true)
    expect(stop).toHaveBeenCalledTimes(1)
    const [probeData, probeEnd] = start.mock.calls[0]!
    const data = mock((_chunk: Buffer) => {})
    const end = mock(() => {})
    expect(await voice.startRecording(data, end, { silenceDetection: false })).toBe(true)
    const [send, silence] = start.mock.calls[1]!
    probeData(Buffer.from('probe'))
    probeEnd()
    await new Promise<void>(resolve => setImmediate(resolve))
    silence()
    send('malformed')
    send(Buffer.from('speech'))
    voice.stopRecording()
    voice.stopRecording()
    queueMicrotask(() => send(Buffer.from('tail')))
    await new Promise<void>(resolve => setImmediate(resolve))
    send(Buffer.from('late'))
    expect(data.mock.calls).toEqual([[Buffer.from('speech')], [Buffer.from('tail')]])
    expect(end).not.toHaveBeenCalled()
    expect(stop).toHaveBeenCalledTimes(2)
  }))

test('a cancelled or blocked attempt never starts a second native recorder', () =>
  withCapture('win32', async () => {
    using active = spyOn(capture, 'isNativeRecordingActive')
      .mockImplementationOnce(() => { throw Error('device busy') })
      .mockReturnValue(true)
    using stop = spyOn(capture, 'stopNativeRecording')
      .mockImplementationOnce(() => { throw Error('stop failed') })
      .mockReturnValueOnce(false)
      .mockReturnValue(true)
    using start = spyOn(capture, 'startNativeRecording')
      .mockImplementationOnce(() => { throw Error('access denied') })
    const attempt = () => voice.startRecording(() => {}, () => {})
    const cancelled = attempt()
    voice.stopRecording()
    expect(await cancelled).toBe(false)
    expect(active).not.toHaveBeenCalled()
    expect(await attempt(), 'unknown active state').toBe(false)
    expect(await attempt(), 'previous stop threw').toBe(false)
    expect(await attempt(), 'previous stop declined').toBe(false)
    expect(start).not.toHaveBeenCalled()
    expect(await voice.requestMicrophonePermission()).toBe(false)
    expect(stop).toHaveBeenCalledTimes(4) // Three prior-device stops and one failed-start cleanup.
    expect(await attempt()).toBe(true)
    expect(start).toHaveBeenCalledTimes(2)
  }))

test('a synchronous silence callback ends only the accepted recording and discards later frames', () =>
  withCapture('win32', async () => {
    const events: string[] = []
    using start = spyOn(capture, 'startNativeRecording').mockImplementation((data, end) => {
      data(Buffer.from('first'))
      end()
      data(Buffer.from('stale'))
      end()
      events.push('accepted')
      return true
    })
    expect(await voice.startRecording(
      chunk => events.push(chunk.toString()), () => events.push('end'),
    )).toBe(true)
    expect(events).toEqual(['accepted', 'first', 'end'])
  }))

test('a rejected native start yields exclusively to SoX through restart, error and close', () =>
  withCapture('darwin', async () => {
    using start = spyOn(capture, 'startNativeRecording').mockImplementation((data, end) => {
      data(Buffer.from('rejected'))
      end()
      return Promise.reject(Error('incompatible binding'))
    })
    using stop = spyOn(capture, 'stopNativeRecording')
    const recorder = () => Object.assign(new EventEmitter() as childProcess.ChildProcess, {
      pid: 42, stdout: new PassThrough(), stderr: new PassThrough(), kill: mock(() => true),
    })
    const first = recorder()
    const next = recorder()
    using spawn = spyOn(childProcess, 'spawn').mockReturnValueOnce(first).mockReturnValue(next)
    using logError = spyOn(log, 'logError').mockImplementation(() => {})
    const events: string[] = []
    const record = () => voice.startRecording(
      chunk => events.push(chunk.toString()), () => events.push('end'),
    )
    expect(await record()).toBe(true)
    first.stdout.write('first')
    expect(await record()).toBe(true)
    expect(first.kill).toHaveBeenCalledWith('SIGTERM')
    expect(stop).toHaveBeenCalledTimes(2)
    expect(spawn.mock.calls.map(([cmd]) => cmd)).toEqual(['rec', 'rec'])
    first.stdout.write('stale')
    first.emit('close', 0, null)
    const [lateData, lateEnd] = start.mock.calls[1]!
    lateData(Buffer.from('late'))
    lateEnd()
    next.stdout.write('second')
    const failure = Error('device lost')
    next.emit('error', failure)
    next.emit('close', 1, null)
    expect(logError).toHaveBeenCalledWith(failure)
    expect(events).toEqual(['first', 'second', 'end'])
  }))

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
    const result = childProcess.spawnSync(process.execPath, [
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
