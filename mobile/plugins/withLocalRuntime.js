const { withDangerousMod } = require('expo/config-plugins')
const {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  renameSync, rmSync, statSync, writeFileSync,
} = require('node:fs')
const { isAbsolute, join } = require('node:path')
const { filename, readAndroidRuntime } = require('./localRuntimeArtifact')

function stageWorkspace(source, destination) {
  // Vite also emits public files, fonts and versioned PDF data outside assets/.
  cpSync(source, destination, {
    recursive: true,
    filter(path) {
      const entry = lstatSync(path)
      if (!entry.isDirectory() && !entry.isFile())
        throw new Error('Unexpected workspace entry: ' + path)
      return true
    },
  })
  const html = readFileSync(join(destination, 'index.html'), 'utf8')
  // WorkspaceAssets injects the Android bridge at this exact tag.
  if (!html.includes('<head>')) throw new Error('Missing <head> in workspace index.html')
  const assets = join(destination, 'assets')
  const hasEntry = readdirSync(assets, { withFileTypes: true }).some(file =>
    file.isFile() &&
    file.name.endsWith('.js') &&
    html.includes('assets/' + file.name) &&
    statSync(join(assets, file.name)).size > 0
  )
  if (!hasEntry) throw new Error('Missing workspace entry script in assets')
}

function installLocalRuntime(androidRoot, dir, workspaceDir) {
  const main = join(androidRoot, 'app/src/main')
  const abi = join(main, 'jniLibs/arm64-v8a')
  const destination = join(abi, filename)
  const assets = join(main, 'assets')
  const workspace = join(assets, 'workspace')
  if (!dir) {
    // Also handle a non-clean prebuild following a local experiment.
    rmSync(destination, { force: true })
    rmSync(workspace, { recursive: true, force: true })
    return
  }
  const binary = readAndroidRuntime(dir)
  mkdirSync(abi, { recursive: true })
  const staging = mkdtempSync(join(main, '.local-runtime-'))
  const stagedBinary = join(staging, filename)
  const stagedWorkspace = join(staging, 'workspace')
  const previous = join(staging, 'previous')
  let replacedWorkspace = false
  try {
    writeFileSync(stagedBinary, binary, { flag: 'wx', mode: 0o755 })
    if (workspaceDir) {
      stageWorkspace(workspaceDir, stagedWorkspace)
      mkdirSync(assets, { recursive: true })
      if (existsSync(workspace)) renameSync(workspace, previous)
      renameSync(stagedWorkspace, workspace)
      replacedWorkspace = true
    }
    renameSync(stagedBinary, destination)
  } catch (error) {
    if (replacedWorkspace) rmSync(workspace, { recursive: true })
    if (existsSync(previous)) renameSync(previous, workspace)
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
      const workspaceDir = process.env.ECHOFLOW_MOBILE_WORKSPACE_DIR
      const standalone = next.android?.package?.endsWith('.standalone')
      if (dir && !standalone)
        throw new Error('Local runtime requires a separate application')
      if (standalone && (!dir || !isAbsolute(dir)))
        throw new Error('Standalone build requires an absolute ECHOFLOW_MOBILE_RUNTIME_DIR')
      if (standalone && (!workspaceDir || !isAbsolute(workspaceDir)))
        throw new Error('Standalone build requires an absolute ECHOFLOW_MOBILE_WORKSPACE_DIR')
      installLocalRuntime(next.modRequest.platformProjectRoot, dir, workspaceDir)
      return next
    },
  ])
}

module.exports = withLocalRuntime
module.exports.installLocalRuntime = installLocalRuntime
