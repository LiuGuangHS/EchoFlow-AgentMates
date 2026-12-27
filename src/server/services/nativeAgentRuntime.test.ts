import { expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveNativeWorkerPath } from './nativeAgentRuntime.js'

test('a relocated native worker needs its own lock, restricted profile and startup dependencies', () => {
  const root = mkdtempSync(join(tmpdir(), 'native 安装目录-'))
  const harness = join(root, 'harness')
  const source = join(import.meta.dir, '../../../harness')
  try {
    // Use the shipped profile and local bundle, with stand-ins for the locked npm packages.
    const files = [
      'package.json', 'package-lock.json', 'egress-blocklist.json',
      'src/nativeWorker.js', 'src/nodeFloor.js', 'src/boot.js', 'src/profileConfig.js',
      'profile/native/package.json', 'profile/native/cordis.patch.yml',
      'bundles/egress-guard/package.json', 'bundles/egress-guard/cordis.patch.yml',
      'bundles/egress-guard/src/index.js', 'bundles/egress-guard/src/verify.js',
    ]
    for (const file of files) {
      const target = join(harness, file)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(join(source, file), target)
    }
    const guard = join(harness, 'node_modules/@echoflow/egress-guard')
    mkdirSync(dirname(guard), { recursive: true })
    if (process.platform === 'win32') symlinkSync(join(harness, 'bundles/egress-guard'), guard, 'junction')
    else symlinkSync('../../bundles/egress-guard', guard, 'dir')
    const packages = [
      'base', 'app-boot', 'home-paths', 'launch-environment',
      'llm', 'llm-pi-ai', 'agent-loop', 'session-persistence-jsonl',
    ]
    const inputs = [...files.map(file => join(harness, file)), guard]
    for (const name of packages) {
      const dir = join(harness, 'node_modules/@deepseek-ai/dsh-' + name)
      const manifest = join(dir, 'package.json')
      const entry = join(dir, name === 'base' ? 'cordis.patch.yml' : 'lib/index.js')
      mkdirSync(dirname(entry), { recursive: true })
      writeFileSync(manifest, '{}')
      writeFileSync(entry, name === 'base' ? '[]' : 'export {}')
      inputs.push(manifest, entry)
    }

    const worker = join(harness, 'src/nativeWorker.js')
    expect(resolveNativeWorkerPath(harness)).toBe(worker)
    const removed = join(root, 'removed')
    for (const file of inputs) {
      renameSync(file, removed)
      expect(resolveNativeWorkerPath(harness), file).toBeUndefined()
      renameSync(removed, file)
    }
    expect(resolveNativeWorkerPath(harness)).toBe(worker)
    const lock = join(harness, 'package-lock.json')
    rmSync(lock)
    mkdirSync(lock)
    expect(resolveNativeWorkerPath(harness)).toBeUndefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
