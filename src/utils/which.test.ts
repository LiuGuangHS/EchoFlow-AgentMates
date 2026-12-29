import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

test('fallback lookups return null for invalid names and resolve a real executable', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(Bun, 'which')!
  const module = './which.ts?node-lookup'
  const load = async () => {
    try {
      Object.defineProperty(Bun, 'which', { value: undefined })
      return await import(module) as typeof import('./which.js')
    } finally {
      Object.defineProperty(Bun, 'which', descriptor)
    }
  }
  const { which, whichSync } = await load()
  for (const name of ['', 'invalid\0name', 'absent-tool-' + crypto.randomUUID()]) {
    expect(await which(name)).toBeNull()
    expect(whichSync(name)).toBeNull()
  }
  const available = process.platform === 'win32' ? 'where.exe' : 'sh'
  const location = await which(available)
  expect(location).toBeTruthy()
  expect(whichSync(available)).toBe(location)
})

test('Node lookup treats a spaced command name as one argument in both modes', () => {
  const root = mkdtempSync(join(tmpdir(), 'which bin-'))
  try {
    const name = process.platform === 'win32' ? 'local tool.exe' : '本地 工具'
    const executable = join(root, name)
    writeFileSync(executable, '', { mode: 0o700 })
    const child = Bun.spawnSync({
      cmd: [process.execPath, '--no-env-file', '--no-install', '-e', `
        Object.defineProperty(Bun, 'which', { value: undefined })
        const { which, whichSync } = await import('./which.ts')
        const found = process.argv[1]
        const missing = found + '-absent'
        console.log(JSON.stringify([await which(found), whichSync(found), await which(missing), whichSync(missing)]))
      `, name],
      cwd: import.meta.dir,
      env: {
        ...process.env,
        HOME: root,
        CLAUDE_CONFIG_DIR: join(root, '.claude'),
        PATH: root + delimiter + process.env.PATH,
      },
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
    expect(JSON.parse(child.stdout.toString())).toEqual([executable, executable, null, null])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
