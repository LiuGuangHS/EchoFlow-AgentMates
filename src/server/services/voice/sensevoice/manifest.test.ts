import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assetFor } from '../download/httpFixture.testUtil.js'
import type { VoicePreparationState } from '../types.js'
import { makeWav } from './__fixtures__/wav.js'
import type { InstallItem } from './assets.js'
import { senseVoiceLayout } from './layout.js'
import {
  type VerifiedFile,
  describeFile,
  forgetVerified,
  hashFile,
  matchesRecord,
  readManifest,
  recordVerified,
} from './manifest.js'
import { createSenseVoiceProvider } from './provider.js'

test('SenseVoice recovers an interrupted verification locally and blocks transcription when a verified file disappears', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'sensevoice-manifest-'))
  const layout = senseVoiceLayout(dataRoot)
  const model = Buffer.from('small model')
  const tokens = Buffer.from('中文 tokens')
  const items: InstallItem[] = [
    { step: 'model', kind: 'file', target: 'model.int8.onnx', asset: assetFor(model, [], 'model.int8.onnx') },
    { step: 'model', kind: 'file', target: 'tokens.txt', asset: assetFor(tokens, [], 'tokens.txt') },
  ]
  const provider = createSenseVoiceProvider({
    dataRoot,
    items,
    fetch: async () => { throw new Error('Unexpected download') },
    spawnWorker: () => { throw new Error('Unexpected recognition worker') },
  })
  try {
    await mkdir(layout.models, { recursive: true })
    const modelPath = join(layout.models, 'model.int8.onnx')
    const tokenPath = join(layout.models, 'tokens.txt')
    await writeFile(modelPath, model)
    await writeFile(tokenPath, tokens)
    const original: VerifiedFile = { name: 'models/model.int8.onnx', bytes: model.length, sha256: items[0]!.asset.hash.value }
    const pending = {
      phase: 'unprepared',
      completedBytes: model.length,
      totalBytes: model.length + tokens.length,
    } satisfies VoicePreparationState
    await writeFile(layout.manifest, JSON.stringify({ version: 2, files: [original] }))
    expect(await provider.preparation.status()).toEqual({ phase: 'unprepared' })
    await writeFile(layout.manifest, JSON.stringify({ version: 1, files: [original, null, { name: 'broken' }] }))
    expect(await readManifest(layout.manifest)).toEqual([original])
    expect(await provider.preparation.status()).toEqual(pending)

    const record = await describeFile('models/tokens.txt', tokenPath)
    expect(record).toEqual({ name: 'models/tokens.txt', bytes: tokens.length, sha256: items[1]!.asset.hash.value })
    expect(await hashFile(modelPath)).toBe(original.sha256)
    await recordVerified(layout.manifest, [record])
    await utimes(modelPath, new Date(0), new Date(0))
    expect(await provider.preparation.status()).toEqual({ phase: 'ready' })

    await truncate(tokenPath, 1)
    expect(await matchesRecord(record, tokenPath)).toBe(false)
    expect(await provider.preparation.status()).toEqual(pending)
    const short = await describeFile(record.name, tokenPath)
    await recordVerified(layout.manifest, [short])
    expect(await matchesRecord(short, tokenPath, tokens.length)).toBe(false)
    expect(await provider.preparation.status()).toEqual(pending)

    // A complete file left by an interrupted install needs verification, not a second download.
    await writeFile(tokenPath, tokens)
    const progress: VoicePreparationState[] = []
    const signal = new AbortController().signal
    await provider.preparation.prepare(signal, state => progress.push(state))
    expect(progress).toEqual([
      { phase: 'verifying', step: 'model', resource: 'tokens.txt', completedBytes: model.length, totalBytes: pending.totalBytes },
      { phase: 'verifying', step: 'verify', completedBytes: pending.totalBytes, totalBytes: pending.totalBytes },
      { phase: 'ready' },
    ])
    expect(JSON.parse(await readFile(layout.manifest, 'utf8'))).toEqual({ version: 1, files: [original, record] })
    expect(await provider.preparation.status()).toEqual({ phase: 'ready' })
    await rm(tokenPath)
    expect(await provider.preparation.status()).toEqual(pending)
    await expect(provider.transcribe(makeWav(1), { language: 'zh' }, signal))
      .rejects.toMatchObject({ code: 'voice/not-ready', message: 'Speech model is not downloaded yet' })

    await forgetVerified(layout.manifest)
    expect(await provider.preparation.status()).toEqual({ phase: 'unprepared' })
    expect(await readFile(modelPath)).toEqual(model)
  } finally {
    await provider.dispose()
    await rm(dataRoot, { recursive: true, force: true })
  }
})
