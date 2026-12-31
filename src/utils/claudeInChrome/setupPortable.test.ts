import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type BrowserPath, detectExtensionInstallationPortable } from './setupPortable.js'

test('portable detection skips missing paths, files and non-profile directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'portable-browser-'))
  try {
    const extension = 'fcoeoabgfenejglbffodgkkbkcdhcgfn'
    const paths: BrowserPath[] = [
      { browser: 'chrome', path: join(root, 'missing') },
      { browser: 'brave', path: join(root, 'file') },
      { browser: 'edge', path: root },
    ]
    const absent = { isInstalled: false, browser: null }
    expect(await detectExtensionInstallationPortable([])).toEqual(absent)
    await writeFile(join(root, 'file'), '')
    await writeFile(join(root, 'Profile 1'), '')
    await mkdir(join(root, 'Default'))
    await mkdir(join(root, 'Other', 'Extensions', extension), { recursive: true })
    expect(await detectExtensionInstallationPortable(paths)).toEqual(absent)

    await mkdir(join(root, 'Profile 2', 'Extensions', extension), { recursive: true })
    expect(await detectExtensionInstallationPortable(paths)).toEqual({
      isInstalled: true, browser: 'edge',
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
