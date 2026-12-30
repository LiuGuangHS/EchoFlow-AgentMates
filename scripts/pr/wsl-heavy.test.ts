import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from './test-environment'
import { withWslSlot, wslLockPath } from './wsl-heavy'

test('WSL entrypoints return numeric exit codes for packaging and async checks', async () => {
  let packaged = false
  const success: number = await withWslSlot(() => { packaged = true }, '')
  expect(packaged).toBe(true)
  expect(success).toBe(0)
  expect(await withWslSlot(async () => 7, '')).toBe(7)
})

test.skipIf(process.platform !== 'linux')('offline WSL builds queue even with local CI flags', () => {
  const kernel = '6.18-microsoft-standard-WSL2'
  const offline = { CI: '1', GITHUB_ACTIONS: 'false' }
  expect(wslLockPath(kernel, offline)).toBe(`/tmp/echoflow-agentmates-heavy-${process.getuid!()}.lock`)
  expect(wslLockPath(kernel, { GITHUB_ACTIONS: 'true' })).toBeUndefined()
  expect(wslLockPath('6.18-generic', offline)).toBeUndefined()
})

test.skipIf(process.platform !== 'linux')('WSL checks queue across directories and nested checks share the slot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsl-heavy-'))
  const entry = join(root, 'run.ts')
  const command = [process.execPath, '--no-env-file', entry]
  const children: Bun.Subprocess[] = []
  try {
    writeFileSync(entry, `
      import { runHeavy } from ${JSON.stringify(join(import.meta.dir, 'wsl-heavy.ts'))}
      process.exitCode = await runHeavy(process.argv.slice(2), ${JSON.stringify(join(root, 'slot'))})
    `)
    function start(home: string, args: string[], owner = '') {
      const env = createSandboxedTestEnvironment(join(root, home), { ECHOFLOW_WSL_HEAVY_PID: owner })
      const child = Bun.spawn([...command, ...args], {
        cwd: env.HOME, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', timeout: 3000,
      })
      children.push(child)
      return child
    }

    const holder = start('first', [...command, '/usr/bin/env', '-u', 'ECHOFLOW_WSL_HEAVY_PID', ...command, process.execPath, '-e', `
      console.log('ready')
      await Bun.stdin.text()
      process.exit(37)
    `])
    const ready = await holder.stdout.getReader().read()
    expect(new TextDecoder().decode(ready.value)).toBe('ready\n')

    async function queue(home: string, owner?: string) {
      const child = start(home, ['/usr/bin/printf', '%s', 'two words; $literal'], owner)
      const waiting = await child.stderr.getReader().read()
      expect(new TextDecoder().decode(waiting.value)).toContain('Waiting')
      expect(child.exitCode).toBeNull()
      return child
    }
    const cancelled = await queue('cancel')
    cancelled.kill('SIGTERM')
    expect(await cancelled.exited).not.toBe(0)
    expect(await new Response(cancelled.stdout).text()).toBe('')

    // A stale marker can point to a live process which never acquired the slot.
    const waiter = await queue('second', String(process.pid))

    holder.stdin.end()
    expect(await holder.exited).toBe(37)
    expect(await waiter.exited).toBe(0)
    expect(await new Response(waiter.stdout).text()).toBe('two words; $literal')
  } finally {
    for (const child of children) {
      if (child.exitCode === null) child.kill('SIGTERM')
      await child.exited
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== 'linux')('cancelling a WSL wrapper stops the running check and its workers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsl-cancel-'))
  const env = createSandboxedTestEnvironment(root, { ECHOFLOW_WSL_HEAVY_PID: '' })
  const result = join(root, 'worker-result')
  const worker = `
    import { writeFileSync } from 'node:fs'
    function finish(status) {
      writeFileSync(${JSON.stringify(result)}, status)
      process.exit()
    }
    process.on('SIGTERM', () => setTimeout(() => finish('stopped'), 60))
    setTimeout(() => finish('orphaned'), 1500)
    console.log('ready')
  `
  const runner = `
    const worker = Bun.spawn([process.execPath, '-e', ${JSON.stringify(worker)}], { stdout: 'inherit' })
    await worker.exited
  `
  const wrapper = Bun.spawn([process.execPath, '--no-env-file', '-e', `
    import { runHeavy } from ${JSON.stringify(join(import.meta.dir, 'wsl-heavy.ts'))}
    process.exitCode = await runHeavy([process.execPath, '-e', ${JSON.stringify(runner)}], 'slot')
  `], { cwd: root, env, stdout: 'pipe', stderr: 'inherit', timeout: 3000 })
  try {
    const reader = wrapper.stdout.getReader()
    const ready = await reader.read()
    expect(new TextDecoder().decode(ready.value)).toBe('ready\n')
    wrapper.kill('SIGTERM')
    expect(await wrapper.exited).not.toBe(0)
    expect(readFileSync(result, 'utf8')).toBe('stopped')
    expect(Bun.spawnSync(['/usr/bin/flock', '--nonblock', 'slot', 'true'], { cwd: root, env }).exitCode).toBe(0)
  } finally {
    if (wrapper.exitCode === null) wrapper.kill('SIGTERM')
    await wrapper.exited
    // The fixture self-terminates even if a regression leaves the worker running.
    for (let i = 0; i < 90 && !existsSync(result); i++) await Bun.sleep(20)
    rmSync(root, { recursive: true, force: true })
  }
})
