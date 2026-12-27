const { withDangerousMod } = require('expo/config-plugins')
const { randomUUID } = require('node:crypto')
const { mkdirSync, renameSync, rmSync, writeFileSync } = require('node:fs')
const { isAbsolute, join } = require('node:path')
const { filename, readAndroidRuntime } = require('./localRuntimeArtifact')

function installLocalRuntime(androidRoot, dir) {
  const main = join(androidRoot, 'app/src/main')
  const abi = join(main, 'jniLibs/arm64-v8a')
  const destination = join(abi, filename)
  // Incremental prebuilds can reuse an Android project from the WebView build.
  rmSync(join(main, 'assets/workspace'), { recursive: true, force: true })
  if (!dir) {
    rmSync(destination, { force: true })
    return
  }
  const binary = readAndroidRuntime(dir)
  mkdirSync(abi, { recursive: true })
  const staging = join(abi, '.' + randomUUID())
  try {
    writeFileSync(staging, binary, { flag: 'wx', mode: 0o755 })
    renameSync(staging, destination)
  } finally {
    rmSync(staging, { force: true })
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
      installLocalRuntime(next.modRequest.platformProjectRoot, dir)
      return next
    },
  ])
}

module.exports = withLocalRuntime
module.exports.installLocalRuntime = installLocalRuntime
