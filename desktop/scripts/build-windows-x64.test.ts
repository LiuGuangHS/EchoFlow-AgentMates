// @vitest-environment node

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

type DesktopPackage = {
  build?: {
    artifactName?: string
  }
}

const buildScript = readFileSync(
  path.resolve(import.meta.dirname, 'build-windows-x64.ps1'),
  'utf8',
)
const desktopPackage = JSON.parse(
  readFileSync(path.resolve(import.meta.dirname, '../package.json'), 'utf8'),
) as DesktopPackage

describe('Windows x64 package-smoke installer contract', () => {
  it('prepares every frozen dependency tree before cleaning outputs or compiling the sidecar', () => {
    const setup = buildScript.slice(buildScript.indexOf('if ($env:SKIP_INSTALL'), buildScript.indexOf("Write-Step 'Cleaning"))
    expect(setup).toContain("if ($env:SKIP_INSTALL -ne '1')")
    const inputs = setup.match(/foreach\s*\(\$project in ([^)]+)\)/)?.[1]
    const projects = [...(inputs ?? '').matchAll(/'([^']+)'/g)].map(match => match[1])
    expect(projects.sort()).toEqual(['.', 'adapters', 'desktop', 'mobile'])
    expect(setup).toContain('Push-Location (Join-Path $repoRoot $project)')
    expect(setup).toMatch(/try\s*\{\s*& bun install --frozen-lockfile\s+if \(\$LASTEXITCODE -ne 0\)\s*\{\s*throw/)
    expect(setup).toMatch(/finally\s*\{\s*Pop-Location/)
  })

  it('checks both outputs and prepares the pinned tools before removing previous artifacts', () => {
    const steps = buildScript.slice(buildScript.indexOf('if ($env:SKIP_INSTALL'))
    const cleanup = steps.indexOf('Remove-Item')
    const setup = steps.slice(0, cleanup)
    expect(cleanup).toBeGreaterThan(0)
    expect(setup).toContain('$env:SIDECAR_TARGET_TRIPLE = $targetTriple')
    const commands = [...setup.matchAll(/& bun run (.+?)\s+if \(\$LASTEXITCODE -ne 0\)\s*\{\s*throw/g)]
    expect(commands.map(match => match[1])).toEqual([
      './scripts/assert-electron-output-idle.ts $electronOutputDir $canonicalOutputDir',
      'prepare:ripgrep',
      'prepare:cloudflared',
    ])
    expect(steps.indexOf('& bun run build:sidecars')).toBeGreaterThan(cleanup)
  })

  it('passes the current electron-builder installer name to metadata verification', () => {
    const artifactName = desktopPackage.build?.artifactName
    expect(artifactName).toBe('EchoFlow-AgentMates-${version}-${os}-${arch}.${ext}')

    const windowsInstallerName = artifactName!
      .replace('${version}', '$version')
      .replace('${os}', 'win')
      .replace('${arch}', 'x64')
      .replace('${ext}', 'exe')

    expect(buildScript).toContain(
      `$installer = Join-Path $canonicalOutputDir "${windowsInstallerName}"`,
    )
    expect(buildScript).not.toContain('EchoFlow-Code-$version-win-x64.exe')
  })
})
