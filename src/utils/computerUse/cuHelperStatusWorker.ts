import { resolveCuHelperLaunchStatus } from './cuHelperBridge.js'

export async function runCuHelperStatusWorker(): Promise<void> {
  const status = resolveCuHelperLaunchStatus()
  await Bun.write(Bun.stdout, JSON.stringify(status))
}

if (import.meta.main) await runCuHelperStatusWorker()
