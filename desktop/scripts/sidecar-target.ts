import { resolveHostTriple } from '../electron/services/sidecarManager'

/** Keep dependency preparation, compilation and packaging on one target. */
export function resolveSidecarTarget(platform = process.platform, arch = process.arch): string {
  const target = process.env.SIDECAR_TARGET_TRIPLE?.trim() || process.env.CARGO_BUILD_TARGET?.trim()
  if (target) return target
  if (process.env.TAURI_ENV_TARGET_TRIPLE?.trim()) {
    throw new Error('TAURI_ENV_TARGET_TRIPLE is retired. Set SIDECAR_TARGET_TRIPLE instead.')
  }
  return resolveHostTriple(platform, arch)
}

export function resolvePreparationTarget(args: string[]): string {
  const index = args.indexOf('--target-triple')
  if (index < 0) return resolveSidecarTarget()
  const target = args[index + 1]?.trim()
  if (!target || target.startsWith('--')) throw new Error('--target-triple needs a value')
  return target
}

/** Local builder commands default to the host even when Cargo targets another architecture. */
export function assertHostPackagingTarget(platform = process.platform, arch = process.arch) {
  const hostTriple = resolveHostTriple(platform, arch)
  const target = resolveSidecarTarget(platform, arch)
  if (target !== hostTriple) {
    throw new Error(`Effective sidecar target ${target} does not match host ${hostTriple}. Use a platform-specific packaging command.`)
  }
}

if (import.meta.main) assertHostPackagingTarget()
