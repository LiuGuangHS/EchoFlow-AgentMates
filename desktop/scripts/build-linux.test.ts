// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment'

const roots: string[] = []
const binaries = 'resources/app.asar.unpacked/src-tauri/binaries'

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function runBuild(unpacked: string, overrides: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'echoflow linux build '))
  roots.push(root)
  const desktop = join(root, 'desktop')
  const script = join(desktop, 'scripts/build-linux.sh')
  for (const dir of ['desktop/scripts', 'adapters', 'mobile']) mkdirSync(join(root, dir), { recursive: true })
  copyFileSync(join(import.meta.dirname, 'build-linux.sh'), script)
  for (const dir of ['electron', 'linux-x64']) {
    const output = join(desktop, 'build-artifacts', dir)
    mkdirSync(output, { recursive: true })
    writeFileSync(join(output, 'previous'), 'last good build')
  }

  // Run the copied Bash entrypoint with local stand-ins for dependency and build commands.
  const commands = join(root, 'commands.sh')
  writeFileSync(commands, `
bun() {
  echo "$PWD: bun $*"
  if [[ "$1" == run && "$2" == "$TEST_FAIL_STEP" ]]; then
    return 44
  fi
  if [[ "$*" == "run prepare:ripgrep" ]]; then
    echo "ripgrep target $SIDECAR_TARGET_TRIPLE"
  fi
  if [[ "$TEST_FAIL_STEP" == busy-after-prepare ]]; then
    if [[ "$*" == "run prepare:cloudflared" ]]; then touch "$FIXTURE_ROOT/prepared"; fi
    if [[ "$2" == ./scripts/assert-electron-output-idle.ts && -f "$FIXTURE_ROOT/prepared" ]]; then
      return 45
    fi
  fi
  if [[ "$1" == install && "$PWD" == "$FIXTURE_ROOT/adapters" ]]; then
    return "$ADAPTER_EXIT"
  fi
}
bunx() {
  echo "bunx $*"
  local out=build-artifacts/electron
  mkdir -p "$out/$UNPACKED/${binaries}"
  echo runtime > "$out/$UNPACKED/${binaries}/agent-desktop-linux-clipboard-owner"
  if [[ "$UNPACKED" == linux-arm64-unpacked ]]; then mkdir -p "$out/linux-x64-unpacked"; fi
  touch "$out/app.AppImage" "$out/app.deb" "$out/app.AppImage.blockmap" "$out/latest-linux.yml"
  if [[ " $* " == *" rpm "* ]]; then touch "$out/app.rpm"; fi
}
`)
  const result = spawnSync('/bin/bash', [script], {
    cwd: desktop, encoding: 'utf8', timeout: 10_000,
    env: createSandboxedTestEnvironment(join(root, 'home'), {
      PATH: '/usr/bin:/bin', BASH_ENV: commands, FIXTURE_ROOT: root,
      UNPACKED: unpacked, ADAPTER_EXIT: '0', TEST_FAIL_STEP: '', ...overrides,
    }, {}),
  })
  return { root, result, artifacts: join(desktop, 'build-artifacts') }
}

describe.skipIf(process.platform !== 'linux')('local Linux packaging', () => {
  it('rechecks both outputs when a directory package starts during tool preparation', () => {
    const { result, artifacts } = runBuild('linux-unpacked', { TEST_FAIL_STEP: 'busy-after-prepare' })
    expect(result.status, result.stderr).toBe(45)
    expect(result.stdout).toContain('bun run prepare:cloudflared')
    expect(result.stdout).not.toContain('bun run build:sidecars')
    const checks = result.stdout.split('\n').filter(line => line.includes('assert-electron-output-idle.ts'))
    expect(checks).toHaveLength(2)
    for (const dir of ['electron', 'linux-x64']) {
      expect(checks[1]).toContain(join(artifacts, dir))
      expect(readFileSync(join(artifacts, dir, 'previous'), 'utf8')).toBe('last good build')
    }
  })

  it.each(['./scripts/assert-electron-output-idle.ts', 'prepare:ripgrep', 'prepare:cloudflared'])(
    'preserves both outputs when %s fails', step => {
      const { result, artifacts } = runBuild('linux-unpacked', { TEST_FAIL_STEP: step })
      expect(result.status, result.stderr).toBe(44)
      expect(result.stdout).not.toContain('bun run build:sidecars')
      if (step.endsWith('.ts')) expect(result.stdout).not.toContain('bun run prepare:')
      for (const dir of ['electron', 'linux-x64']) {
        expect(readFileSync(join(artifacts, dir, 'previous'), 'utf8')).toBe('last good build')
      }
    },
  )

  it('installs all four packages before building sidecars and checks the default x64 output', () => {
    const { root, result, artifacts } = runBuild('linux-unpacked')
    expect(result.status, result.stderr).toBe(0)
    const [setup, build] = result.stdout.split('bun run build:sidecars')
    expect(setup).toContain('ripgrep target x86_64-unknown-linux-gnu')
    expect(build).toContain('bunx electron-builder --linux AppImage deb --x64 --publish never')
    for (const dir of ['', 'desktop', 'adapters', 'mobile']) {
      expect(setup).toContain(`${join(root, dir)}: bun install --frozen-lockfile`)
    }
    expect(build).toContain(
      'bun run test:package-smoke --platform linux --arch x64 --package-kind release --artifacts-dir desktop/build-artifacts/linux-x64',
    )
    expect(readdirSync(join(artifacts, 'linux-x64'))).toEqual(expect.arrayContaining([
      'linux-unpacked', 'app.AppImage', 'app.deb', 'app.AppImage.blockmap', 'latest-linux.yml',
    ]))
  })

  it('retains the ARM64 runtime and optional RPM when reusing dependencies', () => {
    const { result, artifacts } = runBuild('linux-arm64-unpacked', {
      LINUX_ARCH: 'arm64', LINUX_TARGETS: 'AppImage deb rpm', SKIP_INSTALL: '1',
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).not.toContain('bun install')
    expect(result.stdout.split('bun run build:sidecars')[0]).toContain('ripgrep target aarch64-unknown-linux-gnu')
    expect(result.stdout).toContain('bunx electron-builder --linux AppImage deb rpm --arm64 --publish never')
    expect(result.stdout).toContain(
      'bun run test:package-smoke --platform linux --arch arm64 --package-kind release --artifacts-dir desktop/build-artifacts/linux-arm64',
    )
    const output = join(artifacts, 'linux-arm64')
    const files = readdirSync(output)
    expect(files).toContain('app.rpm')
    expect(files).not.toContain('linux-x64-unpacked')
    const clipboard = join(output, 'linux-arm64-unpacked', binaries, 'agent-desktop-linux-clipboard-owner')
    expect(readFileSync(clipboard, 'utf8')).toBe('runtime\n')
  })

  it('stops before building when the adapter installation fails', () => {
    const { result } = runBuild('linux-unpacked', { ADAPTER_EXIT: '42' })
    expect(result.status, result.stderr).toBe(42)
    expect(result.stdout).not.toContain('bun run build:sidecars')
  })
})
