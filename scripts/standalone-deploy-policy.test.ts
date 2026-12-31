import { expect, test } from 'bun:test'
import { readFileSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'
import { assertStandaloneTemplates, dockerContextFilter, parseDeploymentCopy, read, root } from './standalone-deploy-fixture.js'

test('standalone templates expose only TLS and wait for the gateway before reporting startup', () => {
  assertStandaloneTemplates()
  const service = read('systemd/echoflow-server.service')
  expect(service).toMatch(/^Description=EchoFlow AgentMates standalone server$/m)
  expect(service).toContain('ExecStart=/bin/sh deploy/standalone/run.sh start')
  expect(service).toContain('ExecStartPost=/bin/sh deploy/standalone/run.sh wait')
})

function copiedFiles(stage: string) {
  const filter = dockerContextFilter()
  const files = new Map<string, string>()
  for (const line of stage.split(/\r?\n/)) {
    if (!/^\s*COPY\s/i.test(line)) continue
    const { sourceStage, paths, dest } = parseDeploymentCopy(line)
    if (sourceStage) continue
    for (const source of paths) {
      const input = join(root, source)
      expect(filter(input), source).toBe(true)
      if (!statSync(input).isFile()) continue
      const target = dest.endsWith('/') ? posix.join(dest, posix.basename(source)) : dest
      files.set(target, source)
    }
  }
  return files
}

test('the production install can read all patches pinned in the root manifest', () => {
  const manifest: { patchedDependencies?: Record<string, string> } =
    JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const [setup, runtime] = read('Dockerfile').split('RUN bun install --frozen-lockfile --production')
  expect(runtime).toBeDefined()
  const files = copiedFiles(setup)
  for (const file of ['package.json', 'bun.lock', ...Object.values(manifest.patchedDependencies ?? {})]) {
    expect(files.get(file), file).toBe(file)
  }
})

test('the adapter production install receives its locked dependency patches', () => {
  const manifest: { patchedDependencies?: Record<string, string> } =
    JSON.parse(readFileSync(join(root, 'adapters/package.json'), 'utf8'))
  const [setup, runtime] = read('Dockerfile').split('RUN cd adapters && bun install --frozen-lockfile --production')
  expect(runtime).toBeDefined()
  expect(setup).toMatch(/^COPY adapters\/ adapters\/$/m)
  const filter = dockerContextFilter()
  for (const file of ['package.json', 'bun.lock', ...Object.values(manifest.patchedDependencies ?? {})]) {
    const input = join(root, 'adapters', file)
    expect(statSync(input).isFile(), file).toBe(true)
    expect(filter(input), file).toBe(true)
  }
})

test('the runtime image ships standalone imports without the optional native worker', () => {
  const filter = dockerContextFilter()
  for (const excluded of [
    'harness/src/nativeWorker.js', 'harness/node_modules', 'desktop/dist/index.html',
    'desktop/node_modules', 'desktop/src/.env', 'desktop/public/test.key',
  ]) {
    expect(filter(join(root, excluded)), excluded).toBe(false)
  }

  const runtime = read('Dockerfile').split(/^FROM \S+ AS runtime\s*$/im)[1]?.split(/^FROM /im)[0]
  expect(runtime).toBeDefined()
  const files = copiedFiles(runtime)
  for (const file of [
    'harness/src/nodeFloor.js',
    'mobile/src/core/androidUpdateManifest.ts',
    'mobile/src/config/productIdentity.generated.ts',
    'deploy/standalone/run.sh',
  ]) {
    expect(files.get(file), file).toBe(file)
  }
})
