import { appendFileSync, lstatSync, readFileSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import { Arch } from 'electron-builder'

// Existing Linux shortcuts and the 0.8.0 alternatives registration use the old name.
export function afterPack({ appOutDir, packager, electronPlatformName, targets = [] }) {
  if (electronPlatformName !== 'linux') return
  const { executableName } = packager
  if (!lstatSync(path.join(appOutDir, executableName)).isFile()) {
    throw new Error(`Expected a regular Linux launcher: ${executableName}`)
  }
  symlinkSync(executableName, path.join(appOutDir, '@echoflowagentmates-desktop'))

  // FPM's --after-upgrade replaces the normal postinst on upgrades. Extend
  // builder's generated script so its launcher, sandbox and AppArmor setup run.
  const deb = targets.find(target => target.name === 'deb')
  if (deb) return deb.scriptFiles.then(({ afterInstall }) => {
    const restore = readFileSync(new URL('../build/restore-legacy-launcher.sh', import.meta.url), 'utf8')
    if (!readFileSync(afterInstall, 'utf8').endsWith(restore)) appendFileSync(afterInstall, '\n' + restore)
  })
}

// electron-builder runs this hook in Node, before it constructs the file matchers.
// Keep other architectures' build caches on disk and select this package's payload.
export function beforePack({ packager, electronPlatformName: platform, arch }) {
  const cpu = { x64: 'x86_64', arm64: 'aarch64' }[Arch[arch]]
  const os = { darwin: 'apple-darwin', linux: 'unknown-linux-gnu', win32: 'pc-windows-msvc' }[platform]
  if (!cpu || !os) throw new Error(`Unsupported desktop target: ${platform}/${Arch[arch]}`)
  const triple = `${cpu}-${os}`
  const suffix = platform === 'win32' ? '.exe' : ''
  const connector = `cloudflared-${triple}${suffix}`
  const binaries = packager.config.files.find(file => file.from === 'resources/binaries')
  const manifests = ['ripgrep-manifest.json', `${connector}.json`]
  if (platform !== 'darwin') manifests.push('agent-desktop-manifest.json')
  for (const manifest of manifests) {
    const file = path.join(packager.projectDir, binaries.from, manifest)
    if (JSON.parse(readFileSync(file, 'utf8')).targetTriple !== triple) {
      throw new Error(`${manifest} does not match ${triple}. Rebuild sidecars for the package target.`)
    }
  }

  const programs = [`agentmates-sidecar-${triple}${suffix}`, `rg${suffix}`, connector]
  if (platform !== 'darwin') programs.push(`agent-desktop${suffix}`)
  if (platform === 'linux') programs.push('agent-desktop-linux-clipboard-owner')
  const required = [...programs]
  if (platform === 'darwin') required.push('agentmates-computer-use.app/Contents/MacOS/agentmates-computer-use')
  if (platform === 'win32') required.push(`installer-storage-recovery-${triple}.exe`)
  for (const name of required) {
    const file = path.join(packager.projectDir, binaries.from, name)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile() || !stat.size) throw new Error(`Missing native program for ${triple}: ${name}`)
  }

  binaries.filter = [
    ...programs, ...manifests, 'ripgrep-licenses/**', 'cloudflared-licenses/**',
    platform === 'darwin' ? 'agentmates-computer-use.app/**' : 'agent-desktop-licenses/**',
    '!**/._*', '!**/thumbs.db', '!**/*.{pdb,o,obj}',
  ]
  if (platform === 'win32') {
    const recovery = packager.config.win.extraResources.find(file => file.to === 'installer-recovery')
    recovery.filter = [`installer-storage-recovery-${triple}.exe`]
  }
}
