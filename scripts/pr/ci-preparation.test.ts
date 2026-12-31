import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'

type Step = {
  id?: string
  uses?: string
  run?: string
  if?: string
  with?: Record<string, unknown>
  'working-directory'?: string
  'continue-on-error'?: boolean
}
type Job = {
  if?: string
  needs?: string[]
  steps: Step[]
}
type Workflow = {
  concurrency?: { group: string; 'cancel-in-progress': boolean | string }
  jobs: Record<string, Job>
}

function workflow(name: string): Workflow {
  return parse(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'))
}

const frozenInstall = (step: Step) => step.run === 'bun install --frozen-lockfile'

function requirePreparation(steps: Step[], command: string, workspaces: string[]) {
  const check = steps.findIndex(step => step.run === command)
  expect(check, command).toBeGreaterThanOrEqual(0)
  for (const workspace of workspaces) {
    const install = steps.findIndex(step => frozenInstall(step) && (step['working-directory'] ?? '.') === workspace)
    expect(install, `${command}: ${workspace}`).toBeGreaterThanOrEqual(0)
    expect(install, `${command}: ${workspace}`).toBeLessThan(check)
    expect(steps[install].if).toBeUndefined()
    expect(steps[install]['continue-on-error']).toBeUndefined()
  }
  return check
}

describe('quality CI dependency preparation', () => {
  test.each(['pr-quality', 'nightly-quality'])(
    '%s caches Bun downloads with platform, actual version, lockfiles and dependency-set identity', name => {
      const jobs = workflow(name).jobs
      let cachedJobs = 0
      for (const [jobId, job] of Object.entries(jobs)) {
        const steps = job.steps
        const installs = steps.filter(frozenInstall)
        for (const step of steps.filter(step => step.uses?.startsWith('actions/cache@'))) {
          expect(String(step.with?.path), `${name}/${jobId}`).not.toContain('node_modules')
        }
        if (installs.length === 0) continue
        cachedJobs++
        const caches = steps.filter(step => step.uses === 'actions/cache@v5' && step.with?.path === '~/.bun/install/cache')
        expect(caches.length, `${name}/${jobId}`).toBe(1)
        const cache = caches[0]
        const key = String(cache.with?.key)
        for (const component of ['${{ runner.os }}', '${{ runner.arch }}', '${{ github.workflow }}', '${{ github.job }}']) {
          expect(key, `${name}/${jobId}`).toContain(component)
        }
        // All current Bun dependency sets are hashed. No broad restore prefix may
        // cross platforms, Bun versions or dependency sets.
        expect(key).toContain("${{ hashFiles('**/bun.lock', '**/bun.lockb') }}")
        expect(cache.with?.['restore-keys']).toBeUndefined()
        const versionReference = key.match(/\$\{\{ steps\.([\w-]+)\.outputs\.version \}\}/)
        expect(versionReference, `${name}/${jobId}: actual Bun version`).not.toBeNull()
        const version = steps.findIndex(step => step.id === versionReference![1])
        const setup = steps.findIndex(step => step.uses === 'oven-sh/setup-bun@v2')
        expect(setup).toBeGreaterThanOrEqual(0)
        expect(steps[setup].with?.['bun-version-file']).toBe('package.json')
        expect(version).toBeGreaterThan(setup)
        expect(steps[version].run).toBe('printf \'version=%s\\n\' "$(bun --version)" >> "$GITHUB_OUTPUT"')
        expect(steps.indexOf(cache)).toBeGreaterThan(version)
        for (const install of installs) {
          expect(steps.indexOf(cache)).toBeLessThan(steps.indexOf(install))
          const expectedCondition = name === 'pr-quality' && jobId === 'policy-enforcement'
            ? "needs.scope-plan.outputs.policy_checks == 'true' || needs.scope-plan.outputs.local_index_checks == 'true'"
            : undefined
          let installCondition = expectedCondition
          if (name === 'pr-quality' && jobId === 'desktop-checks' && install['working-directory'] === 'mobile') {
            installCondition = 'matrix.shard == 2'
          }
          if (name === 'pr-quality' && jobId === 'mobile-checks' && install['working-directory'] === 'adapters') {
            installCondition = "needs.scope-plan.outputs.mobile_runtime_smoke != 'false'"
          }
          expect(install.if).toBe(installCondition)
          expect(cache.if).toBe(expectedCondition)
          expect(steps[version].if).toBe(expectedCondition)
          expect(install['continue-on-error']).toBeUndefined()
        }
        // A cold or warm cache must not change whether installs/checks run.
        expect(job.if ?? '').not.toContain('cache')
        for (const step of steps) {
          expect(step.if ?? '').not.toContain('cache')
          expect(step.run ?? '').not.toContain('cache-hit')
          if (/\bbun install\b/.test(step.run ?? '')) expect(frozenInstall(step)).toBe(true)
        }
      }
      expect(cachedJobs).toBeGreaterThan(0)
    },
  )

  test('scope planning stays dependency-free and does not restore a download cache', () => {
    const steps = workflow('pr-quality').jobs['scope-plan'].steps
    expect(steps.some(step => /\b(?:bun|npm) (?:install|ci)\b/.test(step.run ?? ''))).toBe(false)
    expect(steps.some(step => step.uses?.startsWith('actions/cache@'))).toBe(false)
  })

  test('the release blockmap sample fails closed before adapter and mobile setup', () => {
    const steps = workflow('release-desktop').jobs['verify-desktop'].steps
    const samples = steps.filter(step => step.run?.includes('scripts/refresh-windows-update-metadata.test.ts'))
    expect(samples).toHaveLength(1)
    const [sample] = samples
    expect(sample.if).toBeUndefined()
    expect(sample['continue-on-error']).toBeUndefined()
    const root = mkdtempSync(join(tmpdir(), 'release-blockmap-'))
    try {
      // Bun exits zero for an all-skipped selection. Model that without installing desktop packages.
      const command = 'bun() { echo "$@"; return "$BUN_STATUS"; }\n' + sample.run
      const run = (status = '0') => Bun.spawnSync(['bash', '-e', '-c', command], {
        cwd: root, env: { PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: root, BUN_STATUS: status },
      })
      const missing = run()
      expect(missing.exitCode).toBe(1)
      expect(missing.stdout.toString()).toContain('::error::Missing electron-builder')
      const builder = join(root, 'desktop/node_modules/electron-builder')
      mkdirSync(builder, { recursive: true })
      writeFileSync(join(builder, 'package.json'), '{}')
      const ready = run()
      expect(ready.exitCode).toBe(0)
      expect(ready.stdout.toString()).toContain('-t refreshes a real app-builder map')
      expect(run('17').exitCode).toBe(17)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }

    const index = requirePreparation(steps, sample.run!, ['.', 'desktop'])
    for (const workspace of ['adapters', 'mobile']) {
      expect(index).toBeLessThan(steps.findIndex(step => step['working-directory'] === workspace && frozenInstall(step)))
    }
  })

  test('installs both dependency sets before standalone adapter checks', () => {
    const steps = workflow('pr-quality').jobs['adapter-checks'].steps
    requirePreparation(steps, 'bun run check:adapters', ['.', 'adapters'])
  })

  test('the mobile runtime smoke reuses frozen dependencies and only adds adapters on selected PRs', () => {
    const command = 'bun --no-env-file --no-install scripts/quality-gate/mock-llm/mobileRuntimeSmoke.ts'
    const pr = workflow('pr-quality').jobs['mobile-checks'].steps
    const mobile = pr.findIndex(step => step.run === 'bun run check:mobile')
    expect(mobile).toBeGreaterThanOrEqual(0)
    expect(pr[mobile].if).toBeUndefined()
    expect(pr[mobile]['continue-on-error']).toBeUndefined()
    const smoke = requirePreparation(pr, command, ['.', 'mobile'])
    const adapters = pr.filter(step => frozenInstall(step) && step['working-directory'] === 'adapters')
    expect(adapters).toHaveLength(1)
    expect(pr.indexOf(adapters[0])).toBeGreaterThan(mobile)
    expect(pr.indexOf(adapters[0])).toBeLessThan(smoke)
    expect(adapters[0].if).toBe("needs.scope-plan.outputs.mobile_runtime_smoke != 'false'")
    expect(adapters[0]['continue-on-error']).toBeUndefined()
    expect(pr[smoke].if).toBe(adapters[0].if)

    const full = workflow('nightly-quality').jobs['full-deterministic'].steps
    requirePreparation(full, command, ['.', 'mobile', 'adapters'])
    expect(full.filter(step => frozenInstall(step) && step['working-directory'] === 'adapters')).toHaveLength(1)
  })

  test('nightly npm downloads cover both installed npm lockfiles', () => {
    const steps = workflow('nightly-quality').jobs['full-deterministic'].steps
    const node = steps.findIndex(step => step.uses === 'actions/setup-node@v5')
    expect(node).toBeGreaterThanOrEqual(0)
    expect(steps[node].with?.cache).toBe('npm')
    expect(String(steps[node].with?.['cache-dependency-path']).trim().split(/\s+/).sort())
      .toEqual(['harness/package-lock.json', 'site/package-lock.json'])
    for (const command of ['npm --prefix harness ci', 'bun run check:docs']) {
      expect(steps.findIndex(step => step.run === command)).toBeGreaterThan(node)
    }
  })

  test('consolidates manual quality into the nightly full entrypoint without dropping release or runtime checks', () => {
    expect(existsSync(new URL('../../.github/workflows/push-quality.yml', import.meta.url))).toBe(false)
    const steps = workflow('nightly-quality').jobs['full-deterministic'].steps
    const check = requirePreparation(steps, 'bun run check:server', ['.', 'desktop', 'adapters'])
    const ripgrep = steps.findIndex(step => step.run?.includes('apt-get install') && /\bripgrep\b/.test(step.run))
    expect(ripgrep).toBeGreaterThanOrEqual(0)
    expect(ripgrep).toBeLessThan(check)
    expect(steps[ripgrep].if).toBeUndefined()
    const node = steps.findIndex(step => step.uses === 'actions/setup-node@v5' && String(step.with?.['node-version']) === '24')
    const harness = steps.findIndex(step => step.run === 'npm --prefix harness ci')
    expect(node).toBeGreaterThanOrEqual(0)
    expect(harness).toBeGreaterThan(node)
    expect(harness).toBeLessThan(check)
    const ready = steps.findIndex(step => step.id === 'dependencies')
    for (const command of ['check:release-surface', 'check:policy', 'check:server', 'check:provider-contract', 'check:chat-contract', 'check:agent-flow', 'check:adapters']) {
      const index = steps.findIndex(step => step.run === `bun run ${command}`)
      expect(index, command).toBeGreaterThan(ready)
      expect(steps[index].id, command).toBeTruthy()
      expect(steps[index].if, command).toContain("!cancelled() && steps.dependencies.outcome == 'success'")
      expect(steps[index]['continue-on-error'], command).toBeUndefined()
    }
    const scripts = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).scripts
    expect(scripts['quality:push']).toBe('bun run quality:gate --mode pr --skip coverage')
  })

  test('only the desktop build shard prepares phone H5 dependencies and Node 22', () => {
    const steps = workflow('pr-quality').jobs['desktop-checks'].steps
    const check = requirePreparation(steps, 'bun run check:desktop --shard=${{ matrix.shard }}/2', ['.', 'desktop', 'adapters'])
    const node = steps.findIndex(step => step.uses === 'actions/setup-node@v5' && String(step.with?.['node-version']) === '22')
    const mobile = steps.findIndex(step => frozenInstall(step) && step['working-directory'] === 'mobile')
    expect(node).toBeGreaterThanOrEqual(0)
    expect(node).toBeLessThan(mobile)
    expect(mobile).toBeLessThan(check)
    expect(steps[node].if).toBe('matrix.shard == 2')
    expect(steps[mobile].if).toBe('matrix.shard == 2')
  })

  test('nightly selection drift uses the complete-tree entrypoint without a path cap', () => {
    const steps = workflow('nightly-quality').jobs['selection-drift'].steps
    const graph = steps.findIndex(step => step.run === 'bun test ./scripts/pr/module-graph.test.ts')
    const fullTree = steps.findIndex(step => step.run?.trim() === [
      'git ls-files -z > "$RUNNER_TEMP/full-tree.nul"',
      'bun run scripts/pr/change-policy.ts --files0 "$RUNNER_TEMP/full-tree.nul" --plan-only',
    ].join('\n'))
    expect(graph).toBeGreaterThanOrEqual(0)
    expect(fullTree).toBeGreaterThan(graph)
    expect(steps[fullTree].if).toBeUndefined()
    expect(steps[fullTree]['continue-on-error']).toBeUndefined()
    expect(steps.some(step => /head\s+-\d+/.test(step.run ?? ''))).toBe(false)
  })

  test('installs the locked native worker before the offline directory build', () => {
    const steps = workflow('pr-quality').jobs['desktop-native-checks'].steps
    const check = requirePreparation(steps, 'bun run check:native', ['.', 'desktop', 'adapters', 'mobile'])
    const install = steps.findIndex(step => step.run === 'npm --prefix harness ci')
    expect(install).toBeGreaterThanOrEqual(0)
    expect(install).toBeLessThan(check)
    expect(steps[install].if).toBeUndefined()
    expect(steps[install]['continue-on-error']).toBeUndefined()
    const node = steps.slice(0, install).findLast(step => step.uses?.startsWith('actions/setup-node@'))
    expect(String(node?.with?.['node-version'])).toBe('24')
    expect(node?.with?.['cache-dependency-path']).toBe('harness/package-lock.json')
  })

  test('native jobs supersede only the same PR, keeping pushes in SHA-specific groups', () => {
    const native = workflow('native-computer-use')
    expect(native.concurrency).toEqual({
      group: 'native-computer-use-${{ github.event.pull_request.number || github.sha }}',
      'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
    })
    const steps = native.jobs.native.steps
    const owner = steps.find(step => step.id === 'scope')
    expect(owner?.if).toBe("runner.os == 'Linux' && github.event_name != 'workflow_dispatch'")
    expect(owner?.run).toContain('scripts/pr/change-policy.ts --files0')
    expect(owner?.run?.match(/git diff --no-renames --name-only -z/g)).toHaveLength(2)
    expect(owner?.run).toContain('git ls-tree -r -z --name-only HEAD')
    const compile = steps.find(step => step.run?.includes('--all-targets'))
    expect(compile?.run).toContain('${{ matrix.target }}')
    expect(compile?.if).toBeUndefined()
    expect(steps.find(step => step.run === 'bun run check:agent-desktop')?.if).toBe("steps.scope.outputs.desktop_native_checks != 'true'")
  })
})
