import '../../../preload.ts'
import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getPluginErrorMessage, type PluginError } from '../../types/plugin.js'
import { createPluginFromPath } from './pluginLoader.js'

test('workflow discovery keeps valid manifest paths and identifies a missing workflow', async () => {
  const root = await mkdtemp(join(tmpdir(), 'plugin-workflow-'))
  try {
    await mkdir(join(root, '.claude-plugin'))
    await mkdir(join(root, 'review'))
    await writeFile(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({
      name: 'sample', workflows: ['./missing', './review'],
    }))
    const { plugin, errors } = await createPluginFromPath(root, 'sample@fixture', true, 'sample')
    const missing: PluginError = {
      type: 'path-not-found', source: 'sample@fixture', plugin: 'sample',
      path: join(root, 'missing'), component: 'workflows',
    }
    expect(plugin.workflowsPaths).toEqual([join(root, 'review')])
    expect(errors).toEqual([missing])
    expect(errors.map(getPluginErrorMessage)).toEqual([`Path not found: ${missing.path} (workflows)`])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
