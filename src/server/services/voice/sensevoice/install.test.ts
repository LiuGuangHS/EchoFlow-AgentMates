import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assetFor } from '../download/httpFixture.testUtil.js'
import { partPathFor, VoiceDownloadError } from '../download/index.js'
import * as sherpa from '../sherpa/install.js'
import { modelLayout } from '../sherpa/layout.js'
import { makeTarball } from './__fixtures__/fakeAssets.js'
import type { InstallItem } from './assets.js'
import { bytesOnDisk, extractWithSystemTar, installAll, isInstalled, removeInstall } from './install.js'
import { senseVoiceLayout, type SenseVoiceLayout } from './layout.js'

let dir: string
let layout: SenseVoiceLayout

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'voice-install-'))
  layout = senseVoiceLayout(dir)
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('extractWithSystemTar', () => {
  it('unpacks an npm tarball without its package/ prefix, using paths relative to cwd', async () => {
    await mkdir(join(dir, 'downloads'), { recursive: true })
    await mkdir(join(dir, 'staging', 'pkg'), { recursive: true })
    await writeFile(join(dir, 'downloads', 'pkg.tgz'), await makeTarball({ 'sherpa-onnx.js': 'entry', 'lib/deep.txt': 'deep' }))

    await extractWithSystemTar({
      cwd: dir,
      archive: 'downloads/pkg.tgz',
      into: 'staging/pkg',
      signal: new AbortController().signal,
    })

    expect(await readFile(join(dir, 'staging', 'pkg', 'sherpa-onnx.js'), 'utf8')).toBe('entry')
    expect(await readFile(join(dir, 'staging', 'pkg', 'lib', 'deep.txt'), 'utf8')).toBe('deep')
    expect(await stat(join(dir, 'staging', 'pkg', 'package')).catch(() => undefined)).toBeUndefined()
  })

  it('reports a corrupt archive as a storage failure', async () => {
    await mkdir(join(dir, 'staging'), { recursive: true })
    await writeFile(join(dir, 'broken.tgz'), 'not a tarball')

    const error = await extractWithSystemTar({
      cwd: dir, archive: 'broken.tgz', into: 'staging', signal: new AbortController().signal,
    }).catch(e => e)

    expect(error).toBeInstanceOf(VoiceDownloadError)
    expect(error.failure.reason).toBe('storage')
  })

  it('stops when cancelled before it starts', async () => {
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    await expect(extractWithSystemTar({ cwd: dir, archive: 'x.tgz', into: '.', signal: controller.signal }))
      .rejects.toThrow('cancelled')
  })
})

it('resumes a legacy download and shares the verified model across both installers', async () => {
  const model = Buffer.from('model-data')
  const target = 'model.int8.onnx'
  const item: InstallItem = {
    step: 'model', kind: 'file', target,
    asset: assetFor(model, ['https://fixture.invalid/model'], target),
  }
  const file = join(layout.models, target)
  await mkdir(layout.models, { recursive: true })
  await writeFile(partPathFor(file), model.subarray(0, 4))
  const current = modelLayout(dir, 'sensevoice')
  expect(await bytesOnDisk(layout, [item])).toBe(4)
  expect(await sherpa.bytesOnDisk(current, [item])).toBe(4)

  const requests: Array<string | null> = []
  const signal = new AbortController().signal
  await sherpa.installAll({
    layout: current, items: [item],
    download: {
      maxRetries: 0,
      fetch: async (_url, init) => {
        requests.push(new Headers(init?.headers).get('range'))
        return new Response(model.subarray(4), { status: 206, headers: { 'Content-Range': 'bytes 4-9/10' } })
      },
    },
  }, signal, () => {})
  expect(requests).toEqual(['bytes=4-'])
  expect(await readFile(file)).toEqual(model)
  expect(await isInstalled(layout, [item])).toBe(true)

  // A crash can leave the complete model on disk before verified.json is committed.
  await rm(layout.manifest)
  await installAll({
    layout, items: [item],
    download: { fetch: async () => { throw new Error('unexpected download') } },
  }, signal, () => {})
  expect(await sherpa.isInstalled(current, [item])).toBe(true)
})

describe('removeInstall', () => {
  it('removes everything under the provider directory and tolerates a missing one', async () => {
    await mkdir(layout.models, { recursive: true })
    await writeFile(join(layout.models, 'a'), 'a')
    await removeInstall(layout)
    expect(await stat(layout.base).catch(() => undefined)).toBeUndefined()
    await removeInstall(layout)
  })
})
