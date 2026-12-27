import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { checkNodeFloor } from '../../../harness/src/nodeFloor.js'
import { isBundledWorkerHost } from '../../utils/bundledMode.js'
import { getEchoFlowInternalDir } from '../../utils/echoFlowConfigRoot.js'
import { resolveManagedStoragePath } from '../../utils/managedStoragePath.js'
import { NativeHistoryMismatchError, type SessionModelRef } from '../runtime/contract.js'
import { nativeHistory } from './nativeDelivery.js'
import type { SessionLaunchInfo } from './sessionService.js'
import { runtimeTranscriptVersion } from './sessionExecutionBinding.js'
import type { RuntimeHost } from '../runtime/controlPlane.js'
import { createDshNativeDriver } from '../runtime/dshNativeDriver.js'
import type { ProviderService } from './providerService.js'

const prefix = 'native:'

// The worker verifies versions and boots the profile itself. Before advertising
// it, check only its fixed startup inputs, without loading plugins or the lock.
const workerEntry = 'src/nativeWorker.js'
const nativeWorkerInputs = [
  workerEntry, 'package-lock.json', 'package.json', 'egress-blocklist.json',
  'src/nodeFloor.js', 'src/boot.js', 'src/profileConfig.js',
  'profile/native/package.json', 'profile/native/cordis.patch.yml',
  // boot.js imports the verifier directly. Cordis resolves the installed bundle.
  'bundles/egress-guard/src/verify.js',
  'node_modules/@echoflow/egress-guard/package.json',
  'node_modules/@echoflow/egress-guard/cordis.patch.yml',
  'node_modules/@echoflow/egress-guard/src/index.js',
  'node_modules/@echoflow/egress-guard/src/verify.js',
  'node_modules/@deepseek-ai/dsh-base/package.json',
  'node_modules/@deepseek-ai/dsh-base/cordis.patch.yml',
  ...[
    'app-boot', 'agent-loop', 'session-persistence-jsonl', 'llm', 'llm-pi-ai',
    'home-paths', 'launch-environment',
  ].flatMap(name => {
    const dir = `node_modules/@deepseek-ai/dsh-${name}`
    return [`${dir}/package.json`, `${dir}/lib/index.js`]
  }),
]

export function resolveNativeWorkerPath(harness: string) {
  for (const file of nativeWorkerInputs) {
    if (!statSync(join(harness, file), { throwIfNoEntry: false })?.isFile()) return
  }
  return join(harness, workerEntry)
}

async function probeNode(harness: string): Promise<string | undefined> {
  const path = process.env.PATH?.split(delimiter).filter(isAbsolute).join(delimiter)
  if (!path) return
  const binary = Bun.which('node', { PATH: path, cwd: harness })
  if (!binary) return
  // Invoke "node" by its command name so a version-manager shim can dispatch.
  // Only use the resolved interpreter in the worker's isolated environment.
  const probe = 'require("node:fs").writeSync(1, JSON.stringify([process.execPath, process.versions.node]))'
  const { stdout } = await promisify(execFile)(binary, ['-e', probe], {
    cwd: harness,
    env: {
      PATH: path, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, SystemRoot: process.env.SystemRoot,
      MISE_DATA_DIR: process.env.MISE_DATA_DIR, MISE_OFFLINE: '1', MISE_AUTO_INSTALL: '0', MISE_NOT_FOUND_AUTO_INSTALL: '0',
    },
    timeout: 3000, maxBuffer: 64 * 1024,
  })
  const result: unknown = JSON.parse(stdout)
  if (!Array.isArray(result) || result.length !== 2) return
  const [executable, version] = result
  if (typeof executable === 'string' && isAbsolute(executable) && typeof version === 'string' &&
      checkNodeFloor(version, [24, 9, 0]).ok) return realpath(executable)
}

/** Only a host with the isolated, installed native profile can advertise it. */
export async function registerNativeAgent(host: RuntimeHost, providers: ProviderService, retired: (id: string) => void) {
  // A compiled sidecar runs inside Bun's virtual filesystem. Node needs the
  // installed profile on disk, independent of the selected project or cwd.
  const harness = isBundledWorkerHost()
    ? join(dirname(await realpath(process.execPath)), 'harness')
    : join(import.meta.dir, '../../../harness')
  const workerPath = resolveNativeWorkerPath(harness)
  if (!workerPath) return
  const executable = await probeNode(harness)
  if (!executable) return
  host.registerDriver(createDshNativeDriver({
    workerPath,
    home: resolveManagedStoragePath(join(getEchoFlowInternalDir(), 'dsh-native'), 'nativeAgent.home'),
    openRoute: (providerId, modelId) => providers.openNativeModelRoute(providerId, modelId),
  }))
  host.onConnectionExit(({ installationId }) => {
    if (!installationId.startsWith(prefix)) return
    const sessionId = installationId.slice(prefix.length)
    if (!host.hasSession(sessionId)) retired(sessionId)
  })
  return executable
}

export async function startNativeAgent(
  host: RuntimeHost, executablePath: string, sessionId: string, cwd: string, model: SessionModelRef, info: SessionLaunchInfo,
) {
  const nativeSessionId = info.executionBinding?.nativeSessionId
  const nativeCheckpoint = info[nativeHistory]?.checkpoint
  if (nativeSessionId && (!nativeCheckpoint || !info[runtimeTranscriptVersion])) throw new NativeHistoryMismatchError()
  const installationId = prefix + sessionId
  const { runId } = await host.connect({
    cwd,
    installation: {
      engineId: 'echoflow-agent', driverId: 'dsh-native', installationId, executablePath,
      distribution: 'system', location: { kind: 'local' }, version: null,
    },
  })
  const input = { installationId, sessionId, cwd, model, textOnly: true }
  try {
    return nativeSessionId
      ? await host.resumeSession({ ...input, nativeSessionId, nativeCheckpoint })
      : await host.openSession(input)
  } catch (error) {
    await host.closeIdleConnection(installationId, runId)
    throw error
  }
}
