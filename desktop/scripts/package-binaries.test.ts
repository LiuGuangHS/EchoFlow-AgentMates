// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Arch } from 'electron-builder'
import { getFileMatchers, type FileMatcher } from 'app-builder-lib/out/fileMatcher'
import { computeFileSets, getDestinationPath } from 'app-builder-lib/out/util/appFileCopier'
import { doMergeConfigs } from 'app-builder-lib/out/util/config/config'
import { expect, it, onTestFinished } from 'vitest'
import { resolveHostTriple } from '../electron/services/sidecarManager'
import { PRODUCT_IDENTITY } from '../src/lib/productIdentity.generated'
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

async function linuxPackage(format: 'deb' | 'rpm') {
  const root = mkdtempSync(path.join(tmpdir(), 'launcher-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const projectDir = path.resolve(import.meta.dirname, '..')
  const config = require('../package.json').build
  const executableName = config.linux.executableName
  const appOutDir = path.join(root, 'opt', config.productName)
  const current = path.join(appOutDir, executableName)
  const previous = path.join(root, 'opt', PRODUCT_IDENTITY.storageName, 'echoflow-code')
  const command = path.join(root, 'usr/bin/echoflow-code')
  const alternative = path.join(root, 'etc/alternatives/echoflow-code')
  const tools = path.join(root, 'tools')
  for (const dir of [tools, appOutDir, path.dirname(command), path.dirname(alternative)]) mkdirSync(dir, { recursive: true })
  for (const tool of ['readlink', 'ln', 'rm', 'mkdir', 'rmdir', 'mv', 'chmod']) {
    symlinkSync('/usr/bin/' + tool, path.join(tools, tool))
  }
  writeFileSync(current, 'current', { mode: 0o755 })
  const alternativesTool = path.join(tools, 'update-alternatives')
  writeFileSync(alternativesTool, `#!/bin/sh
if [ "$1" = --remove ] && [ "$2" = echoflow-code ] && [ "$3" = "$(readlink "$ALT")" ]; then
  rm "$BIN" "$ALT"
fi
`, { mode: 0o755 })

  const { default: FpmTarget } = require('app-builder-lib/out/targets/FpmTarget')
  const packager = {
    projectDir, config, executableName, platformSpecificBuildOptions: config.linux,
    appInfo: { sanitizedProductName: config.productName },
    info: { tempDirManager: { getTempFile: ({ suffix }: { suffix: string }) => path.join(root, suffix) } },
  }
  const target = new FpmTarget(format, packager, {}, root)
  const afterPack = await resolveFunction('module', path.resolve(projectDir, config.afterPack), 'afterPack')
  await afterPack({ appOutDir, packager, electronPlatformName: 'linux', targets: [target] })
  const { afterInstall } = await target.scriptFiles
  const run = (file: string, ...args: string[]) => {
    // Use the generated postinst with a private filesystem layout and tool allowlist.
    const script = readFileSync(file, 'utf8').replaceAll(/\/(opt|usr|etc|proc)\//g, root + '/$1/')
    const env = { PATH: tools, HOME: root, CLAUDE_CONFIG_DIR: path.join(root, 'config'), ALT: alternative, BIN: command }
    execFileSync(file === afterInstall ? '/bin/bash' : '/bin/sh', ['-c', script, file, ...args], { cwd: root, env, stdio: 'pipe' })
  }
  const hook = (option: string, ...args: string[]) => {
    const flag = config[format].fpm.find((value: string) => value.startsWith(option + '='))
    if (flag) run(path.join(projectDir, flag.slice(option.length + 1)), ...args)
  }
  const install = (version?: '0.7.7' | '0.8.0', beforeRestore?: () => void) => {
    if (format === 'deb') hook('--before-install', ...(version ? ['upgrade', version] : ['install']))
    else {
      const count = version ? '2' : '1'
      hook('--before-install', count)
      run(afterInstall, count)
    }
    if (version === '0.7.7') {
      rmSync(previous)
      const dir = path.dirname(previous)
      if (!readdirSync(dir).length) rmSync(dir, { recursive: true })
      // The old RPM's postun runs after the new post and can remove the command.
      if (format === 'rpm' && readlinkSyncIfPresent(command) === alternative && readlinkSyncIfPresent(alternative) === previous) {
        rmSync(command)
        rmSync(alternative)
      } else if (readlinkSyncIfPresent(command) === previous && !existsSync(alternativesTool)) {
        rmSync(command)
      }
    }
    beforeRestore?.()
    if (format === 'deb') run(afterInstall, 'configure', version ?? '')
    else hook('--rpm-posttrans', '1')
    expect(readdirSync(path.join(root, 'opt'))).not.toContain('.echoflow-code-0.7.7-upgrade')
  }
  const remove = (upgrade = false) => {
    if (format === 'deb') hook('--before-remove', upgrade ? 'upgrade' : 'remove')
    else hook('--before-remove', upgrade ? '1' : '0')
  }
  function installPrevious() {
    mkdirSync(path.dirname(previous))
    writeFileSync(previous, '0.7.7', { mode: 0o755 })
  }
  return { root, command, alternative, alternativesTool, current, previous, installPrevious, install, remove }
}

function readlinkSyncIfPresent(file: string) {
  return lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ? readlinkSync(file) : undefined
}

for (const format of ['deb', 'rpm'] as const) {
  const linux = it.runIf(process.platform === 'linux')
  linux.each(['alternatives', 'direct'])(`${format} preserves 0.7.7 launcher paths on upgrade and cleans them on removal (%s)`, async kind => {
    const f = await linuxPackage(format)
    f.installPrevious()
    if (kind === 'alternatives') {
      symlinkSync(f.previous, f.alternative)
      symlinkSync(f.alternative, f.command)
    } else {
      rmSync(f.alternativesTool)
      symlinkSync(f.previous, f.command)
    }
    f.install('0.7.7')
    f.remove(true)
    expect(readFileSync(f.command, 'utf8')).toBe('current')
    expect(readlinkSync(f.previous)).toBe(f.current)
    expect(readdirSync(path.dirname(f.previous))).toEqual(['echoflow-code'])
    f.remove()
    f.remove()
    for (const file of [f.command, f.alternative, path.dirname(f.previous)]) {
      expect(lstatSync(file, { throwIfNoEntry: false })).toBeUndefined()
    }
  })

  linux.each(['fresh', '0.8.0'] as const)(`${format} creates no 0.7.7 command on %s installation`, async version => {
    const f = await linuxPackage(format)
    f.install(version === 'fresh' ? undefined : version)
    expect(readFileSync(path.join(path.dirname(f.current), '@echoflowagentmates-desktop'), 'utf8')).toBe('current')
    expect(lstatSync(f.command, { throwIfNoEntry: false })).toBeUndefined()
    expect(existsSync(path.dirname(f.previous))).toBe(false)
  })

  linux.each(['executable', 'symlink', 'alternatives'])(`${format} leaves a foreign 0.7.7 launcher name alone (%s)`, async kind => {
    const f = await linuxPackage(format)
    f.installPrevious()
    const other = path.join(f.root, 'other')
    if (kind === 'executable') writeFileSync(f.command, 'mine', { mode: 0o755 })
    if (kind === 'symlink') symlinkSync(other, f.command)
    if (kind === 'alternatives') {
      symlinkSync(other, f.alternative)
      symlinkSync(f.alternative, f.command)
    }
    f.install('0.7.7')
    f.remove()
    if (kind === 'executable') expect(readFileSync(f.command, 'utf8')).toBe('mine')
    if (kind === 'symlink') expect(readlinkSync(f.command)).toBe(other)
    if (kind === 'alternatives') {
      expect(readlinkSync(f.command)).toBe(f.alternative)
      expect(readlinkSync(f.alternative)).toBe(other)
    }
    expect(existsSync(path.dirname(f.previous))).toBe(false)
  })

  linux(`${format} does not overwrite a replacement at the old executable path`, async () => {
    const f = await linuxPackage(format)
    f.installPrevious()
    symlinkSync(f.previous, f.command)
    f.install('0.7.7', () => {
      mkdirSync(path.dirname(f.previous), { recursive: true })
      writeFileSync(f.previous, 'replacement', { mode: 0o755 })
    })
    f.remove()
    expect(readFileSync(f.command, 'utf8')).toBe('replacement')
    expect(readdirSync(path.dirname(f.previous))).toEqual(['echoflow-code'])
  })

  linux(`${format} refuses to follow a replaced installation directory`, async () => {
    const f = await linuxPackage(format)
    f.installPrevious()
    symlinkSync(f.previous, f.command)
    const other = path.join(f.root, 'other')
    mkdirSync(other)
    f.install('0.7.7', () => symlinkSync(other, path.dirname(f.previous)))
    f.remove()
    expect(readlinkSync(path.dirname(f.previous))).toBe(other)
    expect(readdirSync(other)).toEqual([])
  })

  linux(`${format} preserves a replaced command and neighboring files on uninstall`, async () => {
    const f = await linuxPackage(format)
    f.installPrevious()
    symlinkSync(f.previous, f.command)
    f.install('0.7.7')
    const neighbor = path.join(path.dirname(f.previous), 'keep')
    writeFileSync(neighbor, 'user data')
    rmSync(f.command)
    writeFileSync(f.command, 'replacement', { mode: 0o755 })
    f.remove()
    expect(readFileSync(neighbor, 'utf8')).toBe('user data')
    expect(readFileSync(f.command, 'utf8')).toBe('replacement')
    expect(readdirSync(path.dirname(f.previous))).toEqual(['keep'])
  })
}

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
