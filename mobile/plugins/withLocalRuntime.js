const { withDangerousMod } = require('expo/config-plugins')
const {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} = require('node:fs')
const { isAbsolute, join } = require('node:path')
const { filename, readAndroidRuntime } = require('./localRuntimeArtifact')

function stageDesktop(source, destination) {
  // Copy the complete Vite output, including public fonts and lazy chunks.
  cpSync(source, destination, {
    recursive: true,
    filter(path) {
      const entry = lstatSync(path)
      if (!entry.isFile() && !entry.isDirectory()) throw new Error('Unexpected desktop entry: ' + path)
      return true
    },
  })
  const html = readFileSync(join(destination, 'index.html'), 'utf8')
  // WorkspaceAssets inserts the bridge at this exact tag before the Vite module runs.
  if (!html.includes('<head>')) throw new Error('Missing <head> in desktop index.html')
  // Check Vite's expanded %MODE% in the H5 handoff guard. A regular build also mentions phone-workspace.
  if (!html.includes("'phone-workspace' === 'phone-workspace'"))
    throw new Error('Expected a desktop build with --mode phone-workspace')
  const script = html.match(/<script type="module"(?: crossorigin)? src="\.\/assets\/([\w-][\w.-]*\.js)">/)
  const entry = script && statSync(join(destination, 'assets', script[1]), { throwIfNoEntry: false })
  if (!entry?.isFile() || !entry.size) throw new Error('Missing desktop entry script in assets')
}

function installLocalRuntime(androidRoot, dir, desktopDir) {
  const main = join(androidRoot, 'app/src/main')
  const abi = join(main, 'jniLibs/arm64-v8a')
  const destination = join(abi, filename)
  const assets = join(main, 'assets')
  const desktop = join(assets, 'desktop')
  const workspace = join(assets, 'workspace')
  if (!dir && !desktopDir && !existsSync(main)) return
  if (desktopDir && !isAbsolute(desktopDir))
    throw new Error('Expected an absolute ECHOFLOW_MOBILE_DESKTOP_DIR')
  const binary = dir ? readAndroidRuntime(dir) : undefined
  if (binary) mkdirSync(abi, { recursive: true })
  if (desktopDir) mkdirSync(assets, { recursive: true })
  const staging = mkdtempSync(join(main, '.local-runtime-'))
  const stagedBinary = join(staging, filename)
  const stagedDesktop = join(staging, 'desktop')
  const previous = join(staging, 'previous')
  const legacy = join(staging, 'workspace')
  let installed = false
  try {
    if (binary) writeFileSync(stagedBinary, binary, { flag: 'wx', mode: 0o755 })
    if (desktopDir) stageDesktop(desktopDir, stagedDesktop)
    // Keep both generations of renderer assets until the sidecar switch succeeds.
    if (existsSync(workspace)) renameSync(workspace, legacy)
    if (existsSync(desktop)) renameSync(desktop, previous)
    if (desktopDir) {
      renameSync(stagedDesktop, desktop)
      installed = true
    }
    if (binary) renameSync(stagedBinary, destination)
    else rmSync(destination, { force: true })
  } catch (error) {
    if (installed) rmSync(desktop, { recursive: true, force: true })
    if (existsSync(previous)) renameSync(previous, desktop)
    if (existsSync(legacy)) renameSync(legacy, workspace)
    throw error
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

function withLocalRuntime(config) {
  return withDangerousMod(config, [
    'android',
    async (next) => {
      const dir = process.env.ECHOFLOW_MOBILE_RUNTIME_DIR
      const standalone = next.android?.package?.endsWith('.standalone')
      if (dir && !standalone)
        throw new Error('Local runtime requires a separate application')
      if (standalone && (!dir || !isAbsolute(dir)))
        throw new Error('Standalone build requires an absolute ECHOFLOW_MOBILE_RUNTIME_DIR')
      installLocalRuntime(next.modRequest.platformProjectRoot, dir, process.env.ECHOFLOW_MOBILE_DESKTOP_DIR)
      return next
    },
  ])
}

module.exports = withLocalRuntime
module.exports.installLocalRuntime = installLocalRuntime
