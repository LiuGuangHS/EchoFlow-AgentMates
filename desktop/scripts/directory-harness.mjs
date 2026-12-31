import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Arch } from 'electron-builder'
import { beforePack as selectPackageBinaries } from './package-binaries.mjs'

// The compiled sidecar locates the Node worker relative to its real executable.
const destination = 'app.asar.unpacked/src-tauri/binaries/harness'
const guard = 'bundles/egress-guard'
const guardPackage = 'node_modules/@echoflow/egress-guard'
const guardFiles = ['package.json', 'cordis.patch.yml', 'src/index.js', 'src/verify.js']
const workerFiles = [
  'package.json', 'package-lock.json', 'egress-blocklist.json',
  'src/nativeWorker.js', 'src/nodeFloor.js', 'src/boot.js', 'src/profileConfig.js',
  'profile/native/package.json', 'profile/native/cordis.patch.yml', `${guard}/src/verify.js`,
]

export function beforePack(context) {
  selectPackageBinaries(context)
  const { packager, electronPlatformName: platform, arch } = context
  const root = path.resolve(packager.projectDir, '../harness')
  const read = file => JSON.parse(readFileSync(path.join(root, file), 'utf8'))
  const { lockfileVersion, packages } = read('package-lock.json')
  if (lockfileVersion !== 3 || !isDeepStrictEqual(packages[''].dependencies, read('package.json').dependencies)) {
    throw new Error('Harness dependencies differ from the npm v3 lockfile')
  }
  if (!packages[guardPackage]?.link || packages[guardPackage].resolved !== guard) {
    throw new Error('Expected the locked harness egress-guard bundle')
  }
  const cpu = Arch[arch]
  const resources = [
    { from: root, to: destination, filter: workerFiles },
    // Materialize the file: dependency. A Windows junction points back to the build machine.
    { from: path.join(root, guard), to: `${destination}/${guardPackage}`, filter: guardFiles },
  ]
  for (const { from, filter } of resources) {
    for (const file of filter) {
      if (!statSync(path.join(from, file), { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Missing harness input: ${path.join(from, file)}`)
      }
    }
  }

  // npm has already resolved nested versions. Each FileSet starts at a package
  // root so builder skips its node_modules and only locked children are added.
  for (const [dir, pkg] of Object.entries(packages)) {
    if (!dir.startsWith('node_modules/') || dir === guardPackage || pkg.dev) continue
    if (pkg.link || dir.includes('\\') || path.posix.normalize(dir) !== dir) throw new Error(`Unexpected harness path: ${dir}`)
    if (pkg.os && !pkg.os.includes(platform)) continue
    if (pkg.cpu && !pkg.cpu.includes(cpu)) continue
    if (pkg.libc && !pkg.libc.includes('glibc')) continue // Linux sidecars target GNU.
    const manifest = `${dir}/package.json`
    // Unconstrained optional children of foreign builds (e.g. sharp's WASM fallback) may be absent.
    if (pkg.optional && !pkg.os && !pkg.cpu && !existsSync(path.join(root, manifest))) continue
    const installed = read(manifest)
    if (installed.name !== (pkg.name ?? dir.split('node_modules/').at(-1)) || installed.version !== pkg.version) {
      throw new Error(`Harness dependency differs from lock: ${dir}`)
    }
    // node-pty embeds all six prebuilds. The Linux system and koffi packages also embed musl.
    const filter = installed.name === 'node-pty'
      ? ['package.json', 'LICENSE', 'lib/**', `prebuilds/${platform}-${cpu}/**`]
      : ['**/*', '!bin/musl/**', '!musl_*/**']
    filter.push('!**/*.{ts,cts,mts,map,pdb}', '!**/{.env*,.npmrc}')
    resources.push({ from: path.join(root, dir), to: `${destination}/${dir}`, filter })
  }
  packager.config.extraResources = [...(packager.config.extraResources ?? []), ...resources]
}
