import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox, resolveTestNodeExecutable } from '../../../scripts/pr/test-environment.js'

const node = process.env.ECHOFLOW_TEST_NODE ?? resolveTestNodeExecutable()

function withNativeHome(stage: string, restart: boolean) {
  const home = mkdtempSync(join(tmpdir(), 'native-binding-'))
  try {
    const env = createSandboxedTestEnvironment(home, {
      DSH_HOME: join(home, 'dsh'), DSH_AGENTS_HOME: join(home, 'dsh/agents'), DSH_TELEMETRY_DISABLED: '1',
      PATH: [dirname(node), process.env.PATH].filter(Boolean).join(delimiter),
      ECHOFLOW_TEST_NODE: node,
    })
    function run(action: string, code: number) {
      const child = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install', join(import.meta.dir, '__fixtures__/nativeBindingExit.ts'),
        action, stage, home,
      ], { cwd: join(import.meta.dir, '../../..'), env, timeout: 25_000 })
      expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(code)
    }
    run('open', restart ? 73 : 0)
    if (restart) run('cold', 0)
    if (stage === 'turn-flushed' || stage.startsWith('dispatch-')) run('reopen', 0)
  } finally {
    removeTestSandbox(home, 'native-binding')
  }
}

test.each(['opened', 'before-write', 'after-write', 'product-only'])(
  'cold start after the native Bun owner exits at %s', stage => withNativeHome(stage, true), 55_000,
)

test.each(['dispatch-before-marker', 'dispatch-after-marker'])(
  'two cold starts recover only a confirmed unsent input without replay at %s',
  stage => withNativeHome(stage, true), 80_000,
)

test.each(['turn-flushed', 'turn-written', 'turn-before-broadcast'])(
  'cold reconciliation keeps one reply and rejects late receipts and replay at %s',
  stage => withNativeHome(stage, true), 80_000,
)

test.each(['turn-torn-product', 'turn-torn-native', 'turn-native-only', 'turn-input-mismatch', 'turn-reply-mismatch'])(
  'cold reconciliation preserves both histories and refuses dispatch at %s',
  stage => withNativeHome(stage, true), 55_000,
)

test.each(['replacement', 'late-grant'])(
  'failed native open releases its route without publishing a binding on %s', stage => withNativeHome(stage, false), 30_000,
)
