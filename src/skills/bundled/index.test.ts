import { expect, mock, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../../scripts/pr/test-environment.js'
import type { ToolUseContext } from '../../Tool.js'

const scenario = process.env.BUNDLED_SKILL_TEST_CASE
const flags = ['KAIROS_DREAM', 'REVIEW_ARTIFACT', 'RUN_SKILL_GENERATOR']
if (!scenario) {
  test('the default bundle eliminates private skills and each gate keeps only its own import', async () => {
    const imports = new Map([
      ['KAIROS', './dream.js'],
      ['KAIROS_DREAM', './dream.js'],
      ['REVIEW_ARTIFACT', './hunter.js'],
      ['RUN_SKILL_GENERATOR', './runSkillGenerator.js'],
    ])
    for (const flag of ['', ...imports.keys()]) {
      const build = await Bun.build({
        entrypoints: [join(import.meta.dir, 'index.ts')],
        target: 'bun',
        external: ['*'],
        features: flag ? ['TRANSCRIPT_CLASSIFIER', flag] : ['TRANSCRIPT_CLASSIFIER'],
        minify: { syntax: true },
      })
      const code = await build.outputs[0].text()
      for (const path of new Set(imports.values())) {
        expect(code.includes(path), path).toBe(imports.get(flag) === path)
      }
    }
  })

  // Each child gets a fresh registry, private mocks and its own folded feature flags.
  test.each([
    ...flags.map(flag => ({ name: flag, features: [flag] })),
    { name: 'disabled', features: [] },
    { name: 'available', features: ['KAIROS', ...flags] },
    { name: 'incomplete', features: flags },
  ])('bundled skill registration with $name', ({ name, features }) => {
    const home = mkdtempSync(join(tmpdir(), 'bundled-skills-'))
    try {
      const child = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
        '--feature=AGENT_TRIGGERS', '--feature=BUILDING_CLAUDE_APPS',
        ...features.map(flag => '--feature=' + flag),
        'test', '--max-concurrency=1', '--timeout=20000', '--isolate',
        '--preload', join(import.meta.dir, '../../../preload.ts'), import.meta.path,
      ], {
        cwd: home,
        env: createSandboxedTestEnvironment(home, {
          PATH: process.env.PATH!,
          BUNDLED_SKILL_TEST_CASE: name,
          ECHOFLOW_SKIP_DOTENV: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        }),
        timeout: 15_000,
      })
      expect(child.exitCode, child.stderr.toString()).toBe(0)
    } finally {
      removeTestSandbox(home, 'bundled-skills')
    }
  })
} else {
  test('only available registrars run once and ordinary skills remain usable', async () => {
    const calls: string[] = []
    function registrar(name: string) {
      if (scenario === 'disabled') throw new Error('Loaded disabled skill ' + name)
      return () => calls.push(name)
    }
    if (scenario === 'available' || scenario === 'disabled') {
      mock.module('./dream.js', () => ({ registerDreamSkill: registrar('dream') }))
      mock.module('./hunter.js', () => ({ registerHunterSkill: registrar('hunter') }))
      mock.module('./runSkillGenerator.js', () => ({ registerRunSkillGeneratorSkill: registrar('generator') }))
    } else if (scenario === 'incomplete') {
      mock.module('./dream.js', () => ({ __stubMissing: true, registerDreamSkill: registrar('stub') }))
      mock.module('./hunter.js', () => ({}))
      mock.module('./runSkillGenerator.js', () => ({ registerRunSkillGeneratorSkill: true }))
    }

    const { initBundledSkills, getInitializedBundledSkills } = await import('./index.js')
    if (scenario === 'available') initBundledSkills()
    const skills = getInitializedBundledSkills()
    const names = skills.map(skill => skill.name)
    expect(names).toContain('loop')
    expect(names).toContain('claude-api')
    expect(getInitializedBundledSkills().map(skill => skill.name)).toEqual(names)
    expect(calls).toEqual(scenario === 'available' ? ['dream', 'hunter', 'generator'] : [])

    const simplify = skills.find(skill => skill.name === 'simplify')
    if (simplify?.type !== 'prompt') throw new Error('Missing simplify skill')
    const [prompt] = await simplify.getPromptForCommand('fixture focus', {} as ToolUseContext)
    expect(prompt).toMatchObject({ type: 'text', text: expect.stringContaining('fixture focus') })
  })
}
