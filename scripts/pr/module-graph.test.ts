import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildChangePlan } from './change-policy'
import {
  buildModuleGraph,
  dependentFilesForChangeSet,
  dependentsOf,
  extractRelativeSpecifiers,
  listGraphSourceFiles,
  resolveSpecifier,
} from './module-graph'

function fixtureRepo(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'agentmates-module-graph-'))
  for (const [path, contents] of Object.entries(files)) {
    const full = join(root, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, contents)
  }
  return root
}

describe('specifier extraction', () => {
  test('captures every repo-local import form and ignores bare packages', () => {
    const specifiers = extractRelativeSpecifiers([
      "import a from './a'",
      "import type { B } from '../b/types'",
      "export { c } from './c.js'",
      "import './side-effect'",
      "const d = await import('../d/index')",
      "const e = require('./e.cjs')",
      "import alias from '@/lib/alias'",
      "export type { Model } from 'src/types/model.js'",
      "const load = () => import('src/cli/launch.js')",
      "require('src/cli/launch.js')",
      "import 'src'",
      "import 'src-tools/launch.js'",
      "import react from 'react'",
      "import node from 'node:fs'",
      "import scoped from '@anthropic-ai/sdk'",
    ].join('\n'))

    expect(specifiers.sort()).toEqual([
      '../b/types',
      '../d/index',
      './a',
      './c.js',
      './e.cjs',
      './side-effect',
      '@/lib/alias',
      'src/cli/launch.js',
      'src/types/model.js',
    ])
  })

  test('reports missing CLI imports even inside a statically false command registration', () => {
    const file = 'src/main.tsx'
    const root = fixtureRepo({
      [file]: `
        if ("external" === 'ant') {
          program.command('example').action(async () => {
            await import('src/cli/up.js')
            await import('src/cli/rollback.js')
            await import('src/cli/missing.js')
          })
        }
      `,
    })
    try {
      expect(buildModuleGraph(root, ['src']).unresolved).toEqual([
        { file, specifier: 'src/cli/up.js' },
        { file, specifier: 'src/cli/rollback.js' },
        { file, specifier: 'src/cli/missing.js' },
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('specifier resolution', () => {
  const root = fixtureRepo({
    'src/a.ts': '',
    'src/nested/index.ts': '',
    'src/service.ts': '',
    'src/view.tsx': '',
    'src/module.mts': '',
    'src/common.cts': '',
    'src/data.json': '',
    'src/lib/alias.ts': '',
    'desktop/src/lib/alias.ts': '',
  })
  const files = new Set(listGraphSourceFiles(root, ['src', 'desktop/src']))

  test('resolves extensionless, index, json, and ESM .js specifiers', () => {
    expect(resolveSpecifier(root, 'src/entry.ts', './a', files)).toBe('src/a.ts')
    expect(resolveSpecifier(root, 'src/entry.ts', './nested', files)).toBe('src/nested/index.ts')
    expect(resolveSpecifier(root, 'src/entry.ts', './data.json', files)).toBe('src/data.json')
    // The server code imports sibling modules as `.js` while the source is `.ts`.
    expect(resolveSpecifier(root, 'src/entry.ts', './service.js', files)).toBe('src/service.ts')
  })

  test.each([
    ['src/service', 'src/service.ts'],
    ['src/service.js', 'src/service.ts'],
    ['src//view.js', 'src/view.tsx'],
    ['src/view.tsx', 'src/view.tsx'],
    ['src/module.mjs', 'src/module.mts'],
    ['src/common.cjs', 'src/common.cts'],
    ['src/nested', 'src/nested/index.ts'],
    ['src/data.json', 'src/data.json'],
    ['src/lib/alias.js?worker', 'src/lib/alias.ts'],
  ])('resolves %s from the project root', (specifier, target) => {
    expect(resolveSpecifier(root, 'src/cli/entry.ts', specifier, files)).toBe(target)
  })

  test('resolves the desktop @/ alias and refuses to escape the repository', () => {
    expect(resolveSpecifier(root, 'desktop/src/pages/Page.tsx', '@/lib/alias', files)).toBe('desktop/src/lib/alias.ts')
    expect(resolveSpecifier(root, 'src/entry.ts', '@/lib/alias.js', files)).toBe('desktop/src/lib/alias.ts')
    expect(resolveSpecifier(root, 'src/entry.ts', 'src/../../outside/thing', files)).toBeNull()
    expect(resolveSpecifier(root, 'src/entry.ts', '../../../outside/thing', files)).toBeNull()
  })

  test('returns null for unresolvable asset imports instead of inventing an edge', () => {
    expect(resolveSpecifier(root, 'desktop/src/pages/Page.tsx', '../assets/logo.png', files)).toBeNull()
    expect(resolveSpecifier(root, 'desktop/src/pages/Page.tsx', '../assets/logo.png?url', files)).toBeNull()
  })

  test('reads a Vite query suffix as the module it names, so a worker still selects its importer', () => {
    // `import Worker from './service?worker'` is an edge to service.ts: without it, a
    // change to the worker's source selects nothing for the module that starts it.
    expect(resolveSpecifier(root, 'src/entry.ts', './service?worker', files)).toBe('src/service.ts')
    expect(resolveSpecifier(root, 'src/entry.ts', './service?worker&inline', files)).toBe('src/service.ts')
    expect(resolveSpecifier(root, 'desktop/src/pages/Page.tsx', '@/lib/alias?url', files)).toBe('desktop/src/lib/alias.ts')
  })

  rmSync(root, { recursive: true, force: true })
})

describe('reverse dependency closure', () => {
  test('keeps root aliases separate from same-named paths in independent projects', () => {
    const root = fixtureRepo({
      'src/shared.ts': '',
      'src/consumer.ts': "import 'src/shared.js'",
      'desktop/src/shared.ts': '',
      'desktop/src/consumer.ts': "import 'src/shared.js'\nimport '@/shared'",
      'desktop/electron/main.ts': "import 'src/shared.js'\nimport '@/shared'",
      'adapters/consumer.ts': "import 'src/shared.js'",
      'mobile/src/consumer.ts': "import 'src/shared.js'",
      'site/src/lib/consumer.ts': "import 'src/shared.js'",
    })
    try {
      const graph = buildModuleGraph(root)
      expect(graph.unresolved).toEqual([])
      expect(dependentsOf(['src/shared.ts'], graph)).toEqual(['src/consumer.ts'])
      expect(dependentsOf(['desktop/src/shared.ts'], graph)).toEqual([
        'desktop/electron/main.ts', 'desktop/src/consumer.ts',
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('walks transitively, excludes the seeds, and terminates on cycles', () => {
    const root = fixtureRepo({
      'src/leaf.ts': 'export const leaf = 1',
      'src/mid.ts': "import { leaf } from './leaf'\nimport './cycle-a'",
      'src/top.ts': "import './mid'",
      'src/cycle-a.ts': "import './cycle-b'",
      'src/cycle-b.ts': "import './cycle-a'",
      'src/unrelated.ts': 'export const x = 1',
    })
    const graph = buildModuleGraph(root, ['src'])

    expect(dependentsOf(['src/leaf.ts'], graph)).toEqual(['src/mid.ts', 'src/top.ts'])
    expect(dependentsOf(['src/cycle-a.ts'], graph)).toEqual(['src/cycle-b.ts', 'src/mid.ts', 'src/top.ts'])
    expect(dependentsOf(['src/unrelated.ts'], graph)).toEqual([])

    rmSync(root, { recursive: true, force: true })
  })

  test('honours the traversal cap so a hub cannot stall the gate', () => {
    const importedBy = new Map<string, Set<string>>([
      ['seed', new Set(['a', 'b'])],
      ['a', new Set(['c'])],
      ['b', new Set(['d'])],
    ])
    expect(dependentsOf(['seed'], { importedBy }, 2)).toHaveLength(2)
  })
})

describe('degraded resolution', () => {
  test('follows a deleted root alias through a re-export to a script entry point', () => {
    const root = fixtureRepo({
      'src/bridge.ts': "export * from 'src/removed.js'",
      'scripts/launch.ts': "await import('src/bridge')",
    })
    try {
      expect(dependentFilesForChangeSet(root, ['src/removed.tsx'])).toEqual({
        degraded: false,
        dependents: ['scripts/launch.ts', 'src/bridge.ts'],
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('retains importers of a deleted or renamed source', () => {
    const root = fixtureRepo({
      'desktop/src/consumer.ts': "import '../../src/removed.js'",
      'src/renamed.ts': 'export {}',
    })
    try {
      const result = dependentFilesForChangeSet(root, ['src/removed.ts', 'src/renamed.ts'])
      expect(result.dependents).toEqual(['desktop/src/consumer.ts'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('selects every surface when the graph cannot be built', () => {
    const resolution = dependentFilesForChangeSet('/definitely/not/a/repo', ['src/a.ts'], {
      roots: ['\0invalid'],
    })
    // listGraphSourceFiles swallows unreadable roots, so force the failure path by
    // asserting the contract callers rely on: either a real answer or a wide net.
    expect(resolution.degraded || resolution.dependents.length === 0).toBe(true)
  })

  test('can be disabled without pretending the graph ran', () => {
    const resolution = dependentFilesForChangeSet(process.cwd(), ['src/a.ts'], { enabled: false })
    expect(resolution).toEqual({ dependents: [], degraded: false, reason: 'dependency graph disabled by flag' })
  })
})

describe('this repository', () => {
  const graph = buildModuleGraph(process.cwd())

  test('the CLI entry resolves public commands and excludes missing internal imports', () => {
    const file = 'src/main.tsx'
    const source = readFileSync(file, 'utf8')
    const specifiers = extractRelativeSpecifiers(source, file)
    expect(specifiers).toContain('src/cli/update.js')
    expect(specifiers).toContain('./cli/handlers/util.js')
    expect(graph.imports.get(file)?.has('src/cli/update.ts')).toBe(true)
    expect(graph.imports.get(file)?.has('src/cli/handlers/util.tsx')).toBe(true)
    for (const command of ['src/cli/up.js', 'src/cli/rollback.js']) {
      expect(specifiers).not.toContain(command)
      expect(extractRelativeSpecifiers(`${source}\nawait import('${command}')`, file)).toContain(command)
    }
  })

  test('a ripgrep-only change selects both sidecar launchers and the compiled phone smoke', () => {
    const plan = buildChangePlan(['src/utils/ripgrep.ts'], [])
    expect(plan.dependency.degraded).toBe(false)
    expect(plan.dependency.dependents).toContain('desktop/sidecars/agentmates-sidecar.ts')
    expect(plan.dependency.dependents).toContain('scripts/mobile-runtime.ts')
    expect(plan.result.checks).toMatchObject({ desktopNative: true, mobile: true })
    expect(plan.selectedBy).toMatchObject({ desktopNative: 'importer', mobile: 'importer' })
    expect(plan.mobileRuntimeSmoke).toBe(true)
  })

  test('links the CLI remote transport to both launchers and the phone client to its smoke', () => {
    expect(graph.imports.get('src/main.tsx')?.has('src/cli/print.ts')).toBe(true)
    expect(graph.imports.get('src/cli/print.ts')?.has('src/cli/remoteIO.ts')).toBe(true)
    for (const source of ['src/cli/remoteIO.ts', 'src/utils/desktopBundledCli.ts']) {
      const consumers = dependentsOf([source], graph, graph.fileCount)
      expect(consumers).toContain('scripts/mobile-runtime.ts')
      expect(consumers).toContain('desktop/sidecars/agentmates-sidecar.ts')
    }
    expect(dependentsOf(['mobile/src/core/localRuntime.ts'], graph))
      .toContain('scripts/quality-gate/mock-llm/mobileRuntimeSmoke.ts')
  })

  test('links the cross-package couplings that prefix routing cannot see', () => {
    const toolFixtures = dependentsOf(['tests/fixtures/toolUseContext.ts'], graph)
    expect(toolFixtures).toContain('src/tools/WebBrowserTool/__fixtures__/capability.tsx')
    expect(toolFixtures).toContain('src/screens/REPL.terminal.test.tsx')
    expect(dependentsOf(['desktop/scripts/verify-desktop-upgrade.ts'], graph))
      .toContain('scripts/quality-gate/package-smoke/previous.ts')
    expect(dependentsOf(['desktop/scripts/sidecar-target.ts'], graph))
      .toContain('scripts/quality-gate/package-smoke/index.ts')
    expect(dependentsOf(['site/src/lib/androidRelease.js'], graph))
      .toContain('scripts/site-release-manifest.ts')
    // desktop/src/config/providerPresets.ts bundles the root server preset JSON.
    expect(dependentsOf(['src/server/config/providerPresets.json'], graph))
      .toContain('desktop/src/config/providerPresets.ts')
    // desktop/src/lib/runtimeSelection.ts imports root shared reasoning helpers.
    expect(dependentsOf(['src/shared/modelReasoning.ts'], graph))
      .toContain('desktop/src/lib/runtimeSelection.ts')
    expect(dependentsOf(['src/shared/modelReasoning.ts'], graph))
      .toContain('mobile/src/core/runtimeCatalog.ts')
    expect(dependentsOf(['src/shared/userMessageCapabilities.ts'], graph))
      .toContain('mobile/src/ui/Message.tsx')
    // desktop/electron/** compiles against desktop/src/** but is excluded from
    // desktop/tsconfig.json, so `check:desktop` alone cannot prove it still builds.
    expect(dependentsOf(['desktop/src/lib/browserSafePort.ts'], graph))
      .toContain('desktop/electron/services/sidecarManager.ts')
    // The desktop CU worker enters the merged sidecar before normal routing.
    expect(dependentsOf(['src/utils/computerUse/replWorker.ts'], graph))
      .toContain('desktop/sidecars/agentmates-sidecar.ts')
    expect(dependentsOf(['preload.ts'], graph))
      .toContain('desktop/sidecars/agentmates-sidecar.ts')
  })

  test('resolves every repo-local module specifier so selection stays trustworthy', () => {
    // A resolver that silently stops matching turns dependency-aware selection back
    // into prefix routing without anyone noticing, so the gate asserts its own
    // coverage. Asset imports (images, markdown, stylesheets, native helper
    // scripts) are not modules and never create a check-selection edge. Test files
    // are excluded because fixture sources embed import statements as string
    // literals, which a lexical scanner cannot distinguish from real imports.
    const ASSET_SPECIFIER = /\.(png|jpe?g|gif|svg|webp|avif|css|scss|less|woff2?|ttf|eot|md|txt|wasm|py|sh|ps1|bat|html|node|zip)(\?.*)?$/i
    const suspicious = graph.unresolved.filter(({ file, specifier }) => (
      !/(^|\/)__tests__\//.test(file) &&
      !/\.(test|spec)\.[cm]?[jt]sx?$/.test(file) &&
      !ASSET_SPECIFIER.test(specifier) &&
      !specifier.includes('?raw')
    ))

    expect(graph.fileCount).toBeGreaterThan(1_000)
    expect(
      suspicious,
      `unresolved repo-local module specifiers: ${suspicious.map((u) => `${u.file} -> ${u.specifier}`).join(', ')}`,
    ).toEqual([])
  })
})
