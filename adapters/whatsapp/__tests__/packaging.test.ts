import { expect, test } from 'bun:test'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { useMultiFileAuthState } from '@whiskeysockets/baileys'
import { createSandboxedTestEnvironment, resolveTestNodeExecutable } from '../../../scripts/pr/test-environment'
import { whatsAppRuntimeAssets } from '../../../scripts/whatsapp-runtime'

test.each(['bun', 'node'] as const)('bundled %s migration opens a linked WhatsApp account outside the checkout', async target => {
  const root = await mkdtemp(join(tmpdir(), 'whatsapp bundle-'))
  try {
    const account = '15550100001@s.whatsapp.net'
    const directory = join(root, 'auth')
    const auth = await useMultiFileAuthState(directory)
    auth.state.creds.me = { id: account }
    await auth.saveCreds()
    const entry = join(root, 'entry.ts')
    const source = resolve(import.meta.dir, '../storageAdoption.ts')
    await writeFile(entry, `
      import { isWhatsAppLoggedOut } from ${JSON.stringify(resolve(import.meta.dir, '../session.ts'))}
      import { validateWhatsAppAuthDirectory } from ${JSON.stringify(source)}
      if (!isWhatsAppLoggedOut({ statusCode: 401 })) throw new Error('Missing disconnect code')
      import { writeSync } from 'node:fs'
      validateWhatsAppAuthDirectory('auth', '${account}').then(() => writeSync(1, 'linked'))
    `)
    const desktop = await Bun.file(resolve(import.meta.dir, '../../../desktop/package.json')).json()
    const output = join(root, 'out')
    const executable = join(root, process.platform === 'win32' ? 'fixture.exe' : 'fixture')
    const external = ['sharp']
    if (target === 'node') {
      const core = resolve(dirname(require.resolve('baileys-core')), '..')
      expect(desktop.dependencies['baileys-core']).toBe((await Bun.file(join(core, 'package.json')).json()).version)
      expect(desktop.build.asarUnpack).toContain('node_modules/baileys-core/**')
      for (const host of ['storageBootstrapWorker', 'storageValidation', 'main']) {
        const steps = desktop.scripts['build:electron'].split(' && ') as string[]
        const build = steps.find(step => step.includes(`./electron/${host}.ts`))
        expect(build).toContain('--external baileys-core')
      }
      await cp(core, join(root, 'node_modules/baileys-core'), { recursive: true })
      external.push('baileys-core')
    }
    const built = await Bun.build({
      entrypoints: [entry],
      target,
      external,
      ...(target === 'bun'
        ? { minify: true, compile: { executablePath: process.execPath, outfile: executable, assets: whatsAppRuntimeAssets() } }
        : { outdir: output, format: 'cjs' as const, naming: 'entry.cjs' }),
    })
    expect(built.success).toBe(true)
    const command = target === 'bun' ? [executable] : [resolveTestNodeExecutable(), join(output, 'entry.cjs')]
    for (const forceNoSimd of ['0', '1']) {
      const child = Bun.spawn(command, {
        cwd: root,
        env: createSandboxedTestEnvironment(root, { BAILEYS_CORE_FORCE_NOSIMD: forceNoSimd }),
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 10_000,
      })
      const [status, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ])
      expect(status, stderr.slice(-1400)).toBe(0)
      expect(stdout.trim()).toBe('linked')
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 20_000)
