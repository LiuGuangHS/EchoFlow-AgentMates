// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Arch } from 'electron-builder'
import { getFileMatchers, type FileMatcher } from 'app-builder-lib/out/fileMatcher'
import { computeFileSets, getDestinationPath } from 'app-builder-lib/out/util/appFileCopier'
import { doMergeConfigs } from 'app-builder-lib/out/util/config/config'
import { expect, it, onTestFinished } from 'vitest'
import { resolveHostTriple } from '../electron/services/sidecarManager'
import { AGENT_DESKTOP_LICENSE_FILES, nativeAgentDesktopTarget } from './native-agent-desktop'
import { CLOUDFLARED_LICENSE_FILES, getBundledCloudflaredName } from './prepare-cloudflared'
import { getBundledRipgrepName, RIPGREP_LICENSE_FILES } from './prepare-ripgrep'

const require = createRequire(import.meta.url)
const { getMainFileMatchers, copyFiles } = require('app-builder-lib/out/fileMatcher')
const { resolveFunction } = require('app-builder-lib/out/util/resolve')
const helper = 'agentmates-computer-use.app/Contents'
const macFiles = [
  'Info.plist', 'MacOS/agentmates-computer-use', '_CodeSignature/CodeResources', 'Resources/icon.icns',
  'Resources/cu-helper_agentmates-computer-use.bundle/LensSequence/README.md',
].map(file => `${helper}/${file}`)

const targets = ([
  ['darwin', 'x64', 'mac'], ['darwin', 'arm64', 'mac'],
  ['linux', 'x64', 'linux'], ['linux', 'arm64', 'linux'],
  ['win32', 'x64', 'win'], ['win32', 'arm64', 'win'],
] as const).map(([platform, arch, key]) => {
  const triple = resolveHostTriple(platform, arch)
  const connector = getBundledCloudflaredName(triple)
  const native = nativeAgentDesktopTarget(triple)
  const sidecar = `agentmates-sidecar-${triple}${platform === 'win32' ? '.exe' : ''}`
  const computerUse = native ? [
    ...native.binaries, 'agent-desktop-manifest.json',
    ...AGENT_DESKTOP_LICENSE_FILES.map(file => `agent-desktop-licenses/${file}`),
  ] : macFiles
  const binaries = [
    sidecar, connector, `${connector}.json`, getBundledRipgrepName(triple), 'ripgrep-manifest.json',
    ...CLOUDFLARED_LICENSE_FILES.map(file => `cloudflared-licenses/${file}`),
    ...RIPGREP_LICENSE_FILES.map(file => `ripgrep-licenses/${file}`),
    ...computerUse,
  ]
  const recovery = platform === 'win32' ? [`installer-storage-recovery-${triple}.exe`] : []
  return { platform, arch, key, triple, sidecar, connector, binaries, recovery }
})

const inputs = new Set(targets.flatMap(t => [...t.binaries, ...t.recovery]))
const noise = ['._rg', 'agent-desktop.pdb', 'build.o', 'thumbs.db', `${helper}/Resources/._icon.icns`]

it.skipIf(process.platform === 'win32')('keeps the 0.8.0 Linux launcher working across package upgrades', async () => {
  const appOutDir = mkdtempSync(path.join(tmpdir(), 'legacy launcher '))
  onTestFinished(() => rmSync(appOutDir, { recursive: true, force: true }))
  const config = require('../package.json').build
  const hook = path.resolve(import.meta.dirname, '..', String(config.afterPack))
  const afterPack = await resolveFunction('module', hook, 'afterPack')
  const executableName = config.linux.executableName
  const context = { appOutDir, packager: { executableName }, electronPlatformName: 'linux' }
  const legacy = path.join(appOutDir, '@echoflowagentmates-desktop')
  writeFileSync(path.join(appOutDir, executableName), 'current', { mode: 0o755 })
  for (const electronPlatformName of ['darwin', 'win32']) {
    await afterPack({ ...context, electronPlatformName })
    expect(readdirSync(appOutDir)).toEqual([executableName])
  }
  writeFileSync(legacy, 'occupied')
  expect(() => afterPack(context)).toThrow('EEXIST')
  expect(readFileSync(legacy, 'utf8')).toBe('occupied')
  rmSync(legacy)
  await afterPack(context)
  expect(readlinkSync(legacy)).toBe(executableName)
  expect(readFileSync(legacy, 'utf8')).toBe('current')
  rmSync(legacy)
  mkdirSync(path.join(appOutDir, 'invalid'))
  expect(() => afterPack({ ...context, packager: { executableName: 'invalid' } })).toThrow('regular Linux launcher')
  expect(readdirSync(appOutDir)).not.toContain(path.basename(legacy))
})

it.runIf(process.platform === 'linux')('removes only the old package registration on final uninstall', () => {
  const bin = mkdtempSync(path.join(tmpdir(), 'launcher uninstall '))
  onTestFinished(() => rmSync(bin, { recursive: true, force: true }))
  const config = require('../package.json').build
  const script = 'build/remove-legacy-launcher.sh'
  for (const format of ['deb', 'rpm']) {
    expect(config[format].fpm).toContain(`--before-remove=${script}`)
  }
  const name = '@echoflowagentmates-desktop'
  const alternative = `/etc/alternatives/${name}`
  const target = `/opt/EchoFlow AgentMates/${name}`
  writeFileSync(path.join(bin, 'readlink'), '#!/bin/sh\necho "$LINK"\n', { mode: 0o755 })
  for (const tool of ['update-alternatives', 'rm']) {
    writeFileSync(path.join(bin, tool), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 })
  }
  const run = (action: string, link: string) => execFileSync('/bin/sh', [script, action], {
    cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', env: { PATH: bin, LINK: link },
  })
  for (const action of ['upgrade', '1']) expect(run(action, alternative)).toBe('')
  for (const action of ['remove', '0']) {
    expect(run(action, alternative)).toBe(`--remove\n${name}\n${target}\n`)
    expect(run(action, target)).toBe(`-f\n/usr/bin/${name}\n`)
    expect(run(action, '/opt/custom')).toBe('')
  }
})

it.each(targets)('packages only the $platform/$arch native payload from mixed build outputs', async target => {
  const projectDir = mkdtempSync(path.join(tmpdir(), 'mixed binaries '))
  onTestFinished(() => rmSync(projectDir, { recursive: true, force: true }))
  const legacy = path.join(projectDir, 'src-tauri/binaries')
  mkdirSync(legacy, { recursive: true })
  writeFileSync(path.join(legacy, target.sidecar), 'old cache')
  for (const file of [...inputs, ...noise]) {
    const source = path.join(projectDir, 'resources/binaries', file)
    const targetTriple = targets.find(t => file === `${t.connector}.json`)?.triple ?? target.triple
    mkdirSync(path.dirname(source), { recursive: true })
    writeFileSync(source, file.endsWith('.json') ? JSON.stringify({ targetTriple }) : file)
  }

  const config = doMergeConfigs([structuredClone(require('../package.json').build)])
  const info = { projectDir, config, buildResourcesDir: 'build', debugLogger: { isEnabled: false } }
  const customBuildOptions = config[target.key]!
  const packager = { projectDir, config, info, platformSpecificBuildOptions: customBuildOptions }
  const hook = path.resolve(import.meta.dirname, '..', String(config.beforePack))
  const beforePack = await resolveFunction('module', hook, 'beforePack')
  const context = { packager, electronPlatformName: target.platform, arch: Arch[target.arch] }
  await beforePack(context)

  const globalOutDir = path.join(projectDir, 'out')
  const app = path.join(globalOutDir, 'app')
  const macroExpander = (pattern: string) => pattern
  const options = { defaultSrc: projectDir, globalOutDir, macroExpander, customBuildOptions }
  const extra = getFileMatchers(config, 'extraResources', globalOutDir, options) ?? []
  const unpack = getFileMatchers(config, 'asarUnpack', app, options)![0]!.createFilter()
  const main = getMainFileMatchers(projectDir, app, macroExpander, customBuildOptions, packager, globalOutDir, false)
  const exclusions: NonNullable<FileMatcher['excludePatterns']> = []
  for (const matcher of extra) matcher.computeParsedPatterns(exclusions, projectDir)
  for (const matcher of main) matcher.excludePatterns = exclusions

  // Use builder's copy path for extraResources, which accepts both files and directories.
  mkdirSync(globalOutDir)
  await copyFiles(extra.filter(matcher => existsSync(matcher.from)))
  const copied = readdirSync(globalOutDir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.relative(globalOutDir, path.join(entry.parentPath, entry.name)))
  expect.soft(copied).toEqual(target.recovery.map(file => path.join('installer-recovery', file)))

  const sets = await computeFileSets(main, null, packager as never, false)
  const shipped = sets.flatMap(set => set.files.map(file => {
    expect(path.relative(projectDir, file)).toMatch(/^resources[/\\]binaries[/\\]/)
    expect(unpack(file, set.metadata.get(file)!), file).toBe(true)
    return path.relative(app, getDestinationPath(file, set))
  }))
  expect(shipped.sort()).toEqual(target.binaries.map(file => path.join('src-tauri/binaries', file)).sort())

  const binaries = path.join(projectDir, 'resources/binaries')
  rmSync(path.join(binaries, target.sidecar))
  expect(() => beforePack(context)).toThrow(target.sidecar)
  writeFileSync(path.join(binaries, 'ripgrep-manifest.json'), '{"targetTriple":"stale"}')
  expect(() => beforePack(context)).toThrow('ripgrep-manifest.json does not match')
})
