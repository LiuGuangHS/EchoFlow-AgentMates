import { routedCommand } from '../pr/local-checks'
import { baselineCases } from './baseline/cases'
import type { BaselineTarget, LaneDefinition, QualityGateMode } from './types'

export function currentPackageSmokePlatform(platform: NodeJS.Platform = process.platform) {
  if (platform === 'darwin') return 'macos'
  if (platform === 'win32') return 'windows'
  if (platform === 'linux') return 'linux'
  return null
}

export function currentPackageSmokeArch(arch: NodeJS.Architecture = process.arch) {
  return arch === 'arm64' || arch === 'x64' ? arch : null
}

export function currentReleaseArtifactsDir(
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
) {
  if (platform === 'darwin') return arch === 'x64' ? 'desktop/build-artifacts/macos-x64' : 'desktop/build-artifacts/macos-arm64'
  if (platform === 'win32') return arch === 'arm64' ? 'desktop/build-artifacts/windows-arm64' : 'desktop/build-artifacts/windows-x64'
  if (platform === 'linux') return arch === 'arm64' ? 'desktop/build-artifacts/linux-arm64' : 'desktop/build-artifacts/linux-x64'
  return null
}

export function lanesForMode(mode: QualityGateMode, baselineTargets: BaselineTarget[] = []): LaneDefinition[] {
  const packageSmokePlatform = currentPackageSmokePlatform()
  const packageSmokeArch = currentPackageSmokeArch()
  const releaseArtifactsDir = currentReleaseArtifactsDir()
  const lanes: LaneDefinition[] = [
    {
      id: 'impact-report',
      title: 'Impact report',
      description: 'Summarize changed areas, checks selected by impact, and risk notes.',
      kind: 'command',
      command: ['bun', 'run', 'check:impact'],
      requiredForModes: ['pr', 'baseline', 'release'],
      category: 'scope',
    },
    {
      id: 'public-content-checks',
      title: 'Public content checks',
      description: 'Check product identity and actionable links in public content for every change.',
      kind: 'command',
      command: ['bun', 'run', 'check:upstream-content'],
      requiredForModes: ['pr', 'release'],
      category: 'governance',
    },
    {
      id: 'product-identity-checks',
      title: 'Product identity checks',
      description: 'Verify generated constants and desktop/mobile packaging match product.json.',
      kind: 'command',
      command: ['bun', 'run', 'check:product-identity'],
      requiredForModes: ['pr', 'release'],
      category: 'governance',
    },
    {
      id: 'brand-policy-checks',
      title: 'Brand policy checks',
      description: 'Validate product naming and compatibility identifiers.',
      kind: 'command',
      command: ['bun', 'run', 'check:brand-policy'],
      requiredForModes: ['pr', 'release'],
      category: 'governance',
    },
    {
      id: 'release-surface-checks',
      title: 'Release surface checks',
      description: 'Check version, release highlights and download links across public entry points.',
      kind: 'command',
      command: ['bun', 'run', 'check:release-surface'],
      requiredForModes: ['pr', 'release'],
      category: 'governance',
    },
    {
      ...routedCommand('policy-checks'),
      title: 'Policy checks',
      description: 'Run policy, workflow, hook, quarantine, and gate unit tests when any PR quality policy applies.',
      requiredForModes: ['pr', 'release'],
      category: 'governance',
    },
    {
      ...routedCommand('local-index-checks'),
      title: 'Local index acceptance',
      description: 'Verify indexed reads and incremental updates against 10,000 sessions in a separate process.',
      requiredForModes: ['pr', 'release'],
      category: 'unit',
    },
    {
      ...routedCommand('desktop-checks'),
      title: 'Desktop checks',
      description: 'Run desktop lint, Vitest, and production build when desktop paths changed.',
      requiredForModes: ['pr', 'release'],
      category: 'unit',
    },
    {
      ...routedCommand('mobile-checks'),
      title: 'Mobile checks',
      description: 'Run mobile typecheck, lint, and deterministic tests with isolated user state.',
      requiredForModes: ['pr', 'release'],
      category: 'unit',
    },
    {
      ...routedCommand('server-checks'),
      title: 'Server checks',
      description: 'Run server, provider, runtime, MCP, OAuth, WebSocket, and API tests when server paths changed.',
      requiredForModes: ['pr', 'release'],
      category: 'unit',
    },
    {
      ...routedCommand('provider-contract-checks'),
      title: 'Provider contract checks',
      description: 'Validate provider persistence, runtime env, proxy request/response transforms, streaming, and network failure semantics without live credentials.',
      requiredForModes: ['pr', 'release'],
      category: 'integration',
    },
    {
      ...routedCommand('chat-contract-checks'),
      title: 'Desktop/server chat contract checks',
      description: 'Exercise WebSocket, first-turn runtime selection, reconnect, and mock CLI integration without a real model.',
      requiredForModes: ['pr', 'release'],
      category: 'integration',
    },
    {
      ...routedCommand('agent-flow-checks'),
      title: 'Deterministic agent flow',
      description: 'Drive the real server and WebSocket through session creation, runtime selection, streaming, tool permission allow/deny, tool failure, API error, interrupt, reconnect replay, and session recovery using the mock SDK CLI. No provider, credentials, or network.',
      requiredForModes: ['pr', 'baseline', 'release'],
      category: 'integration',
    },
    {
      ...routedCommand('agent-e2e-checks'),
      title: 'Agent loop against a mock LLM and recorded traffic',
      description: 'Run the real server and the real CLI agent loop against loopback providers: a scripted model (first turn, tool execution with permission allow/deny, tool results returned upstream, interrupt closing the upstream stream, upstream error recovery, reconnect, and session recovery), then DeepSeek traffic recorded into committed cassettes (thinking, fragmented tool input for Grep/Read/Edit/Bash, compaction, interrupt, and OpenAI Chat through the server proxy). No provider, credentials, or network.',
      requiredForModes: ['pr', 'baseline', 'release'],
      category: 'integration',
    },
    {
      ...routedCommand('harness-checks'),
      title: 'Harness suite',
      description: 'Run the independent harness tests using its installed locked dependencies.',
      requiredForModes: ['pr', 'release'],
      category: 'unit',
    },
    {
      ...routedCommand('harness-audit'),
      title: 'Required repository harness audit',
      description: 'Execute the repository audit and fail on required contract violations.',
      requiredForModes: ['pr', 'release'],
      category: 'governance',
    },
    {
      id: 'desktop-ui-smoke',
      title: 'Deterministic desktop UI smoke',
      description: 'Drive the real desktop web app with agent-browser against the mock SDK CLI: send a task, wait for the real permission dialog, click Allow, and verify the edit lands. Needs agent-browser and desktop dependencies; skips with a reason when either is missing. No provider or credentials.',
      kind: 'command',
      command: ['bun', 'run', 'check:desktop-ui-smoke'],
      requiredForModes: ['baseline', 'release'],
      category: 'smoke',
    },
    {
      ...routedCommand('adapter-checks'),
      title: 'Adapter checks',
      description: 'Run adapter tests when IM adapter paths changed.',
      requiredForModes: ['pr', 'release'],
      category: 'unit',
    },
    {
      ...routedCommand('native-checks'),
      title: 'Native desktop checks',
      description: 'Build sidecars and run Electron main/preload checks when native or packaging paths changed.',
      requiredForModes: ['pr', 'release'],
      category: 'native',
    },
    {
      ...routedCommand('docs-checks'),
      title: 'Docs checks',
      description: 'Install, build, and validate the React site when docs or site paths change.',
      requiredForModes: ['pr', 'release'],
      category: 'docs',
    },
    {
      ...routedCommand('persistence-upgrade'),
      title: 'Persistence upgrade checks',
      description: 'Validate local JSON and desktop localStorage migrations against old-version fixtures.',
      requiredForModes: ['pr', 'release'],
      category: 'governance',
    },
    {
      id: 'quarantine',
      title: 'Quarantine governance',
      description: 'Validate quarantined tests still have owners, exit criteria, and active review windows.',
      kind: 'command',
      command: ['bun', 'run', 'check:quarantine'],
      requiredForModes: ['baseline', 'release'],
      category: 'governance',
    },
    {
      ...routedCommand('coverage'),
      title: 'Coverage gate',
      description: 'Run unit/component coverage suites and enforce the ratcheted coverage baseline.',
      requiredForModes: ['pr', 'baseline', 'release'],
      category: 'coverage',
    },
    {
      id: 'baseline-catalog',
      title: 'Baseline case catalog validation',
      description: 'Validate real Coding Agent baseline case definitions and fixture metadata.',
      kind: 'command',
      command: ['bun', 'test', './scripts/quality-gate/baseline/cases.test.ts'],
      requiredForModes: ['baseline', 'release'],
      category: 'unit',
    },
  ]

  if (packageSmokePlatform && releaseArtifactsDir) {
    const packageSmokeCommand = ['bun', 'run', 'test:package-smoke', '--platform', packageSmokePlatform, '--package-kind', 'release', '--artifacts-dir', releaseArtifactsDir]
    if (packageSmokeArch) {
      packageSmokeCommand.push('--arch', packageSmokeArch)
    }
    if (packageSmokePlatform === 'macos') {
      packageSmokeCommand.push('--require-macos-gatekeeper')
    }

    lanes.push({
      id: `desktop-package-smoke:${packageSmokePlatform}`,
      title: `Desktop packaged artifact smoke (${packageSmokePlatform})`,
      description: 'Inspect the current-platform canonical Electron release artifact for app metadata, app.asar, sidecar binaries, update metadata, and unpacked native runtime resources. GUI behavior is verified separately with Computer Use against the real packaged app.',
      kind: 'command',
      command: packageSmokeCommand,
      requiredForModes: ['release'],
      category: 'smoke',
    })
  }

  const targets = baselineTargets.length > 0
    ? baselineTargets
    : [{ providerId: null, modelId: 'current', label: 'current-runtime' }]

  for (const testCase of baselineCases) {
    for (const target of targets) {
      const targetSlug = target.label.replace(/[^a-zA-Z0-9._-]+/g, '-')
      lanes.push({
        id: `baseline:${testCase.id}:${targetSlug}`,
        title: `${testCase.title} (${target.label})`,
        description: testCase.description,
        kind: 'baseline-case',
        baselineCaseId: testCase.id,
        baselineTarget: target,
        requiredForModes: ['baseline', 'release'],
        category: 'integration',
        live: true,
      })
    }
  }

  for (const target of targets) {
    const targetSlug = target.label.replace(/[^a-zA-Z0-9._-]+/g, '-')
    lanes.push({
      id: `provider-smoke:${targetSlug}`,
      title: `Provider live/proxy smoke (${target.label})`,
      description: 'Validate live provider connectivity. Saved or active OpenAI-compatible providers also exercise the local non-stream and streaming proxy endpoints; env-only targets validate upstream connectivity and transform pipeline.',
      kind: 'provider-smoke',
      baselineTarget: target,
      requiredForModes: ['baseline', 'release'],
      category: 'smoke',
      live: true,
    })
  }

  for (const target of targets) {
    const targetSlug = target.label.replace(/[^a-zA-Z0-9._-]+/g, '-')
    lanes.push({
      id: `desktop-smoke:agent-browser-chat:${targetSlug}`,
      title: `Desktop agent-browser chat smoke (${target.label})`,
      description: 'Open the desktop web app with agent-browser, send a real chat task, and verify the model edits a fixture project through the UI. This remains a browser/web-app confidence lane; Electron packaged-app acceptance is covered by package-smoke plus manual Computer Use evidence.',
      kind: 'desktop-smoke',
      baselineTarget: target,
      requiredForModes: ['baseline'],
      category: 'smoke',
      live: true,
    })
  }

  return lanes.filter((lane) => lane.requiredForModes.includes(mode))
}
