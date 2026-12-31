import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { parse, parseDocument } from 'yaml'

const workflowDir = '.github/workflows'
const files = readdirSync(workflowDir).filter(name => name.endsWith('.yml') || name.endsWith('.yaml'))

describe('workflow YAML', () => {
  // actionlint 1.7.12 does not parse concurrency.queue. Check every occurrence
  // in the two workflows covered by the path-specific compatibility rule.
  test.each([
    ['release-desktop.yml', ['workflow', 'publish-release']],
    ['release-please.yml', ['resolve-release', 'desktop-repair', 'promote-release']],
  ] as const)('%s serializes release writes without dropping pending releases', (file, expected) => {
    const workflow = parse(readFileSync(join(workflowDir, file), 'utf8'))
    const queued: string[] = []
    for (const name of ['workflow', ...Object.keys(workflow.jobs)]) {
      const owner = name === 'workflow' ? workflow : workflow.jobs[name]
      const settings = owner.concurrency
      if (settings?.queue === undefined) continue
      queued.push(name)
      expect(settings, name).toEqual({
        group: name === 'workflow' ? 'release-desktop-${{ github.ref }}' : 'desktop-release-mutation',
        queue: 'max',
        'cancel-in-progress': false,
      })
    }
    expect(queued.sort()).toEqual([...expected].sort())
  })

  test('label runs validate the coverage flag from metadata without running the technical gate', () => {
    const { jobs } = parse(readFileSync(`${workflowDir}/pr-quality.yml`, 'utf8'))
    const plan = jobs['scope-plan']
    expect(plan.if).toContain("github.event.action == 'labeled' && github.event.label.name == 'run-coverage'")
    expect(plan.outputs.coverage_checks).toBe('${{ steps.policy.outputs.coverage_checks || steps.metadata.outputs.coverage_checks }}')
    expect(jobs['pr-quality-technical'].if).toBe('${{ always() && !github.event.label }}')
    const steps: {
      id?: string
      if?: string
      env?: Record<string, string>
      run?: string
      'continue-on-error'?: boolean
    }[] = plan.steps
    const metadata = steps.findIndex(step => step.id === 'metadata')
    const validate = steps.findIndex(step => step.env?.COVERAGE_CHECKS === '${{ steps.metadata.outputs.coverage_checks }}')
    expect(metadata).toBeGreaterThanOrEqual(0)
    expect(validate).toBeGreaterThan(metadata)
    expect(steps[metadata].if).toBe('github.event.label')
    expect(steps[validate].if).toBe('github.event.label')
    expect(steps[validate]['continue-on-error']).toBeUndefined()
    const root = mkdtempSync(join(tmpdir(), 'coverage-flag-'))
    try {
      for (const value of ['true', 'false', '', 'invalid', 'TRUE', ' false ', '"true"', '"false"']) {
        const result = Bun.spawnSync(['bash', '-e', '-c', steps[validate].run!], {
          cwd: root,
          env: { PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: root, COVERAGE_CHECKS: value },
        })
        expect(result.exitCode, value).toBe(value === 'true' || value === 'false' ? 0 : 1)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Android development builds verify a standalone APK before exposing it as a run artifact', () => {
    const source = readFileSync(`${workflowDir}/build-mobile-dev.yml`, 'utf8')
    const workflow = parse(source)
    expect(workflow.on).toEqual({
      workflow_dispatch: null,
      push: { branches: ['feat/mobile-local-runtime'] },
    })
    expect(workflow.permissions).toEqual({ contents: 'read' })
    expect(source).not.toMatch(/secrets\.|EXPO_TOKEN|eas-cli|gh release/)
    const steps: {
      id?: string
      uses?: string
      run?: string
      if?: string
      'continue-on-error'?: boolean
      'working-directory'?: string
      env?: Record<string, string>
      with?: Record<string, unknown>
    }[] = workflow.jobs.android.steps
    const sdk = steps.find(step => step.run?.includes('sdkmanager'))?.run
    // Google publishes API 37 with a minor version in the SDK package ID.
    expect(sdk).toContain("'platforms;android-37.0'")
    const upload = steps.findIndex(step => step.uses?.startsWith('actions/upload-artifact@'))
    expect(source).not.toContain('ECHOFLOW_MOBILE_WORKSPACE_DIR')
    const install = steps.findIndex(step => step['working-directory'] === 'desktop' && step.run === 'bun install --frozen-lockfile')
    const renderer = steps.findIndex(step => step['working-directory'] === 'desktop' &&
      step.run === 'bun --no-env-file --no-install run vite build --mode phone-workspace --outDir "$RUNNER_TEMP/desktop" --emptyOutDir')
    const smoke = steps.findIndex(step => step.run?.includes('mobileRuntimeSmoke.ts'))
    const duty = steps.findIndex(step => step.id === 'duty-tests')
    const runtime = steps.findIndex(step => step.run?.includes('scripts/build-mobile-runtime.ts'))
    const prebuild = steps.findIndex(step => step.run?.includes('expo prebuild'))
    const build = steps.findIndex(step => step.run?.includes(':app:assembleRelease'))
    const workspaceCheck = steps.findIndex(step => step.id === 'verify-workspace')
    const verify = steps.findIndex(step => step.run?.includes('apksigner'))
    expect(smoke).toBeGreaterThanOrEqual(0)
    expect(duty).toBeGreaterThanOrEqual(0)
    expect(duty).toBeLessThan(build)
    expect(steps[duty]['working-directory']).toBe('mobile/modules/agentmates-duty/android')
    expect(steps[duty].run).toContain('set -euo pipefail')
    expect(steps[duty].run).toContain('kotlinc ')
    for (const suite of ['DutyHostTest', 'DutyResultTest']) {
      expect(steps[duty].run).toContain(`/${suite}.kt`)
      expect(steps[duty].run?.split('\n')).toContain(`java -cp "$jar" app.agentmates.duty.${suite}Kt`)
    }
    expect(steps[smoke].run).toContain('./mobile/src/core/workspaceBridge.test.ts')
    expect(steps[smoke].run).toContain('./mobile/src/ui/home/WorkspaceHome.test.ts')
    expect(steps[smoke].run).toContain('./scripts/quality-gate/mock-llm/mobileScenario.test.ts')
    expect(runtime).toBeGreaterThan(smoke)
    expect(install).toBeGreaterThanOrEqual(0)
    expect(renderer).toBeGreaterThan(install)
    expect(prebuild).toBeGreaterThan(renderer)
    expect(prebuild).toBeGreaterThan(runtime)
    expect(build).toBeGreaterThan(prebuild)
    for (const step of [steps[prebuild], steps[build]]) {
      expect(step.env?.ECHOFLOW_MOBILE_RUNTIME_DIR).toBe('${{ runner.temp }}/runtime')
      expect(step.env?.ECHOFLOW_MOBILE_DESKTOP_DIR).toBe('${{ runner.temp }}/desktop')
    }
    expect(steps[build].env?.NODE_ENV).toBe('production')
    expect(steps[build].run).toContain(':echoflow-local-runtime:testDebugUnitTest')
    expect(workspaceCheck).toBeGreaterThan(build)
    expect(verify).toBeGreaterThan(workspaceCheck)
    expect(steps[verify].run).toContain('"$APK_PATH"')
    expect(steps[verify].run).toContain("grep -aqF 'workspaceAvailable'")
    for (const index of [install, smoke, duty, renderer, runtime, prebuild, build, workspaceCheck, verify]) {
      expect(steps[index].if).toBeUndefined()
      expect(steps[index]['continue-on-error']).toBeUndefined()
    }
    expect(upload).toBeGreaterThan(verify)
    expect(steps[upload].with).toMatchObject({ path: 'artifacts/mobile-dev', 'if-no-files-found': 'error' })
  })

  test('APK verification requires the exact desktop and core and rejects any legacy workspace', () => {
    const { jobs } = parse(readFileSync(`${workflowDir}/build-mobile-dev.yml`, 'utf8'))
    const check = jobs.android.steps.find((step: { id?: string }) => step.id === 'verify-workspace')
    expect(check?.run).toContain('"$APK_PATH"')
    expect(check['continue-on-error']).toBeUndefined()
    expect(check.if).toBeUndefined()
    expect(jobs.android.env.APK_PATH).toBe('mobile/android/app/build/outputs/apk/release/app-release.apk')
    const root = mkdtempSync(join(tmpdir(), 'apk-workspace-'))
    try {
      const apk = join(root, 'test.apk')
      const desktop = join(root, 'desktop')
      mkdirSync(join(desktop, 'assets'), { recursive: true })
      mkdirSync(join(desktop, 'fonts'))
      mkdirSync(join(root, 'runtime'))
      const index = Buffer.from('<head><script type="module" src="./assets/index.js"></script></head>')
      const script = Buffer.from('export default 1')
      const font = Buffer.from([0, 255, 1])
      const binary = Buffer.from([1, 0, 255])
      const core = 'lib/arm64-v8a/libagentmates-sidecar.so'
      writeFileSync(join(desktop, 'index.html'), index)
      writeFileSync(join(desktop, 'assets/index.js'), script)
      writeFileSync(join(desktop, 'fonts/inter.woff2'), font)
      writeFileSync(join(root, 'runtime/libagentmates-sidecar.so'), binary)
      const valid: Record<string, Uint8Array> = {
        'assets/desktop/index.html': index,
        'assets/desktop/assets/index.js': script,
        'assets/desktop/fonts/inter.woff2': font,
        [core]: binary,
      }
      const verify = (files: Record<string, Uint8Array>) => {
        writeFileSync(apk, zipSync({ 'assets/index.android.bundle': Buffer.from('EchoFlowLocalRuntime'), ...files }))
        return Bun.spawnSync(['bash', '-e', '-c', check.run], {
          cwd: root,
          env: { PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: root, RUNNER_TEMP: root, APK_PATH: apk },
        })
      }
      const complete = verify({ ...valid, 'assets/workspace-icon.png': Buffer.from([1]) })
      expect(complete.exitCode, complete.stderr.toString()).toBe(0)
      for (const path of Object.keys(valid)) {
        const missing = { ...valid }
        delete missing[path]
        expect(verify(missing).exitCode, path).not.toBe(0)
        const changed = Buffer.from(valid[path])
        changed[changed.length - 1] ^= 1
        expect(verify({ ...valid, [path]: changed }).exitCode, path).not.toBe(0)
      }
      for (const path of [
        'assets/workspace', 'assets/workspace/', 'assets/workspace/index.html', 'assets/workspace/assets/stale.js',
        'assets/desktop', 'assets/desktop/assets/stale.js', 'lib/x86_64/libagentmates-sidecar.so',
      ]) {
        const result = verify({ ...valid, [path]: path.endsWith('/') ? Buffer.alloc(0) : Buffer.from('stale') })
        expect(result.exitCode).not.toBe(0)
        expect(result.stderr.toString()).toContain(path)
      }
      rmSync(join(desktop, 'index.html'))
      delete valid['assets/desktop/index.html']
      expect(verify(valid).exitCode).not.toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('excludes private docs from deployment and patch notes from native builds', () => {
    const deploy = parse(readFileSync('.github/workflows/deploy-docs.yml', 'utf8'))
    const native = parse(readFileSync('.github/workflows/native-computer-use.yml', 'utf8'))
    const matches = (paths: string[], file: string) => paths.reduce((selected, pattern) => {
      const negative = pattern.startsWith('!')
      return new Bun.Glob(negative ? pattern.slice(1) : pattern).match(file) ? !negative : selected
    }, false)
    expect(deploy.on).not.toHaveProperty('push')
    expect(deploy.on.workflow_call.inputs.release_tag).toMatchObject({ type: 'string', required: true })
    expect(deploy.on.workflow_dispatch.inputs.release_tag).toMatchObject({ type: 'string', required: true })
    for (const event of [native.on.pull_request, native.on.push]) {
      expect(matches(event.paths, 'native/agent-desktop/PATCHES.md')).toBe(false)
      expect(matches(event.paths, 'native/agent-desktop/src/main.rs')).toBe(true)
      expect(matches(event.paths, 'native/agent-desktop/Cargo.lock')).toBe(true)
    }
  })

  test('docs deployment mirrors release metadata before uploading the site', () => {
    const workflow = parse(readFileSync(`${workflowDir}/deploy-docs.yml`, 'utf8'))
    expect(workflow.on.workflow_call.inputs.release_tag).toMatchObject({ type: 'string', required: true })
    expect(workflow.on.workflow_dispatch.inputs.release_tag).toMatchObject({ type: 'string', required: true })
    expect(workflow.on).not.toHaveProperty('push')
    expect(workflow.on).toHaveProperty('workflow_dispatch')
    const steps = workflow.jobs.build.steps
    const build = steps.findIndex((step: { name: string }) => step.name === 'Build React site')
    const setup = steps.findIndex((step: { name: string }) => step.name === 'Setup Bun')
    const mirror = steps.findIndex((step: { name: string }) => step.name === 'Mirror update metadata and build download manifest')
    const upload = steps.findIndex((step: { name: string }) => step.name === 'Upload artifact')
    expect(build).toBeGreaterThanOrEqual(0)
    expect(setup).toBeGreaterThan(build)
    expect(mirror).toBeGreaterThan(setup)
    expect(upload).toBeGreaterThan(mirror)
    expect(steps[build].env.DOCS_BASE).toBe('/')
    expect(steps[setup].with['bun-version-file']).toBe('package.json')
    expect(steps[mirror].env).toEqual({ GH_TOKEN: '${{ github.token }}', RELEASE_TAG: '${{ inputs.release_tag }}' })
    expect(steps[mirror].run).toBe('bun run scripts/site-release-manifest.ts --release "$RELEASE_TAG" --out site/dist --repo "$GITHUB_REPOSITORY"')
    expect(steps[mirror]['continue-on-error']).toBeUndefined()
    expect(steps[mirror].if).toBeUndefined()
    expect(steps[upload].with.path).toBe('site/dist')
    expect(workflow.jobs.deploy.needs).toBe('build')
  })

  test('finds the workflow files', () => {
    expect(files.length).toBeGreaterThan(0)
  })

  for (const name of files) {
    test(`${name} parses without errors or duplicate keys`, () => {
      const document = parseDocument(readFileSync(`${workflowDir}/${name}`, 'utf8'))

      expect(document.errors.map(error => error.message)).toEqual([])
    })
  }
})
