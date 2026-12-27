import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

for (const scenario of ['reconnect', 'cancel-online', 'cancel-handshake', 'cancel-config']) {
  test('Feishu entrypoint reports socket state: ' + scenario, async () => {
    const root = await mkdtemp(join(tmpdir(), 'feishu-state-'))
    try {
      const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, 'fixtures/connection-state.ts'), scenario], {
        env: {
          HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, '.claude'), TMPDIR: root,
          FEISHU_APP_ID: 'fixture-app', FEISHU_APP_SECRET: 'fixture-secret', NODE_ENV: 'test',
        },
        stdout: 'pipe', stderr: 'pipe', timeout: 8000, killSignal: 'SIGKILL',
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ])
      expect({ code, diagnostics: code === 0 ? '' : stdout + stderr }).toEqual({ code: 0, diagnostics: '' })
      expect(stdout).toContain('verified ' + scenario)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 10000)
}
