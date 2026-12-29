import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createSandboxedTestEnvironment } from './pr/test-environment'

test('source CLI launcher runs through Bun without requiring Bash', async () => {
  const configDir = await mkdtemp(path.join(tmpdir(), 'agentmates-cli-launcher-'))
  const repoRoot = path.resolve(import.meta.dir, '..')

  try {
    const child = Bun.spawn(
      [process.execPath, 'run', 'agentmates', '--version'],
      {
        cwd: repoRoot,
        env: createSandboxedTestEnvironment(configDir, {
          ECHOFLOW_SKIP_DOTENV: '1',
        }),
        timeout: 4000,
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])

    expect(exitCode, stderr).toBe(0)
    expect(stdout).toContain('(EchoFlow AgentMates)')
  } finally {
    await rm(configDir, { recursive: true, force: true })
  }
})
