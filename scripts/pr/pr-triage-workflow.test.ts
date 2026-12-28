import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { evaluateChangePolicy } from './change-policy'

type Change = string | { filename: string, status: string, previous_filename?: string }

async function runTriage(files: Change[], options: {
  author?: string, labels?: string[], routing?: unknown, baseSha?: string, missingOwners?: boolean, missingRouting?: boolean, changedFiles?: number
} = {}) {
  const workflow = parse(readFileSync('.github/workflows/pr-triage.yml', 'utf8'))
  const script = workflow.jobs.triage.steps[0].with.script
  const requests: Array<{ path: string, ref: string }> = []
  const labels: string[] = []
  const removed: string[] = []
  const commentRequests: string[] = []
  let body = ''
  let summaryWritten = false
  const github = {
    paginate: async (method: unknown, params: { pull_number?: number }) => {
      if (method === github.rest.issues.listComments) commentRequests.push('list')
      return params.pull_number ? files.map(file => typeof file === 'string' ? { filename: file, status: 'modified' } : file) : []
    },
    rest: {
      pulls: { listFiles: () => {} },
      repos: { getContent: async (request: { path: string, ref: string }) => {
        requests.push(request)
        if (options.missingOwners && request.path === '.github/CODEOWNERS') throw new Error('not found')
        if (options.missingRouting && request.path === 'scripts/pr/area-routing.json') throw new Error('not found')
        const content = request.path === '.github/CODEOWNERS'
          ? request.ref === 'trusted-base-sha' ? '* @trusted-owner\n' : '* @new-owner\n'
          : JSON.stringify(options.routing ?? JSON.parse(readFileSync('scripts/pr/area-routing.json', 'utf8')))
        return { data: { type: 'file', content: Buffer.from(content).toString('base64') } }
      } },
      issues: {
        createLabel: async () => {},
        addLabels: async (request: { labels: string[] }) => { labels.push(...request.labels) },
        removeLabel: async ({ name }: { name: string }) => { removed.push(name) },
        listComments: () => {},
        createComment: async () => { commentRequests.push('create') },
        updateComment: async () => { commentRequests.push('update') },
      },
    },
  }
  const context = { repo: { owner: 'test', repo: 'repo' }, payload: { pull_request: {
    number: 1, base: { sha: options.baseSha ?? 'trusted-base-sha', ref: 'main' },
    changed_files: options.changedFiles ?? files.length,
    user: { login: options.author ?? 'contributor' }, labels: (options.labels ?? []).map(name => ({ name })),
  } } }
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  await new AsyncFunction('github', 'context', 'core', script)(github, context, {
    warning: () => {},
    summary: {
      addRaw: (text: string) => {
        body += text
        return { write: async () => { summaryWritten = true } }
      },
    },
  })
  return { requests, labels, removed, body, commentRequests, summaryWritten }
}

describe('PR triage workflow summary', () => {
  test('a broad CLI area is not a CLI core approval request', async () => {
    const files = ['src/services/storageMigration.ts', 'src/services/storageMigration.test.ts']
    const plan = evaluateChangePolicy(files, [], [], { author: 'contributor', codeOwners: ['trusted-owner'], verifyTestFiles: true })
    expect(plan.requiredApprovalLabels).toEqual([])
    const result = await runTriage(files)
    expect(result.labels).toEqual(['area:cli-core'])
    expect(result.body).not.toContain('Blocked by policy')
    expect(result.body).toContain('PR Quality / scope-plan')
  })

  test('does not clear SiHub OAuth changes on the strength of unrelated server tests', async () => {
    const files = ['src/server/services/echoFlowSiHubOAuthService.ts', 'src/server/__tests__/teams.test.ts']
    const plan = evaluateChangePolicy(files, [], [], { verifyTestFiles: true })
    expect(plan.requiredApprovalLabels).toEqual(['allow-missing-tests'])
    expect(plan.missingTestSignals.join(' ')).toContain('SiHub OAuth')
    const result = await runTriage(files)
    expect(result.labels).toEqual(['area:server'])
    expect(result.body).toContain('PR Quality / scope-plan')
    expect(result.body).not.toMatch(/No .*policy block|No obvious missing-test/)
  })

  test('classifies both sides of renames and deletions without crediting old tests', async () => {
    const result = await runTriage([
      { filename: 'src/server/old.test.ts', status: 'removed' },
      { filename: 'docs/new.md', previous_filename: 'desktop/src/old.test.tsx', status: 'renamed' },
      'src/server/services/sessionService.ts',
    ], { labels: ['area:mobile', 'allow-missing-tests', 'needs-maintainer-approval'] })
    expect(result.labels.sort()).toEqual(['area:desktop', 'area:docs', 'area:server'])
    expect(result.removed).toEqual(['area:mobile'])
    expect(result.body).toContain('PR Quality / scope-plan')
    expect(result.body).not.toContain('No missing-test policy block')
  })

  test('does not read a moving branch or decide approvals when metadata is incomplete', async () => {
    const missingBase = await runTriage(['src/utils/example.ts'], { baseSha: '' })
    expect(missingBase.requests).toEqual([])
    expect(missingBase.labels).toEqual([])
    expect(missingBase.body).toContain('PR Quality / scope-plan')
    const partial = await runTriage(['src/utils/example.ts'], {
      author: 'trusted-owner', labels: ['area:desktop'], changedFiles: 3001, missingOwners: true,
    })
    expect(partial.removed).toEqual([])
    expect(partial.labels).toEqual(['area:cli-core'])
    expect(partial.body).toContain('Author listed in base CODEOWNERS:** unknown')
    expect(partial.body).toContain('PR Quality / scope-plan')
    expect(partial.body).not.toMatch(/Blocked by policy|no override label needed|No .*policy block/)
  })

  test('preserves existing areas when base routing or rename metadata is missing', async () => {
    const labels = ['area:server']
    const unavailable = await runTriage(['desktop/src/new.tsx'], { labels, missingRouting: true })
    const rename = await runTriage([{ filename: 'desktop/src/new.tsx', status: 'renamed' }], { labels })
    for (const result of [unavailable, rename]) {
      expect(result.removed).toEqual([])
      expect(result.body).toContain('PR Quality / scope-plan')
      expect(result.body).toContain('incomplete')
    }
  })

  test('keeps triage and approval label events separate from running code checks', () => {
    const triage = parse(readFileSync('.github/workflows/pr-triage.yml', 'utf8'))
    const quality = parse(readFileSync('.github/workflows/pr-quality.yml', 'utf8'))
    expect(triage.concurrency.group).toStartWith('pr-triage-')
    expect(quality.concurrency.group).toStartWith('pr-quality-')
    expect(quality.concurrency.group).toContain("!github.event.label && 'code'")
    expect(quality.concurrency.group).toContain("&& 'approval' || github.run_id")
  })

  test('writes advisory results to Actions without reading or posting PR comments', async () => {
    const files = ['src/server/example.ts']
    const result = await runTriage(files)
    expect(result.commentRequests).toEqual([])
    expect(result.summaryWritten).toBe(true)
    expect(result.body).toContain('## PR quality triage')
    expect(result.body).toContain('PR Quality / scope-plan')
    expect(evaluateChangePolicy(files).requiredApprovalLabels).toEqual(['allow-missing-tests'])
    expect(result.body).toContain('allow-missing-tests')
    expect(result.labels).toEqual(['area:server'])
  })

  test('uses base SHA routing data, including exclusions and instruction files', async () => {
    const result = await runTriage(['custom/file.md', 'src/server/service.test.ts', 'src/AGENTS.md'], {
      routing: { areas: {
        mobile: { prefixes: ['custom/'] },
        'cli-core': { prefixes: ['src/'], excludePrefixes: ['src/server/'] },
      } },
    })
    expect(result.requests).toContainEqual(expect.objectContaining({ path: 'scripts/pr/area-routing.json', ref: 'trusted-base-sha' }))
    expect(result.labels).toEqual(['area:mobile'])
    expect(result.body).toContain('PR Quality / scope-plan')
  })

  test('routes restored surfaces but only the formal plan blocks non-owner CLI core changes', async () => {
    const files = ['mobile/app.md', 'native/helper.md', 'site/page.md', 'harness/fixture.md', 'src/services/example.test.ts']
    const result = await runTriage(files)
    for (const area of ['mobile', 'desktop', 'docs', 'harness', 'cli-core']) {
      expect(result.labels).toContain(`area:${area}`)
    }
    expect(evaluateChangePolicy(files).requiredApprovalLabels).toEqual([])
    expect(evaluateChangePolicy([...files, 'src/utils/example.ts']).requiredApprovalLabels).toEqual(['allow-cli-core-change'])
    expect(result.labels).not.toContain('needs-maintainer-approval')
  })

  test('preserves trusted CODEOWNER exemption without bypassing missing tests or coverage policy', async () => {
    const files = ['src/services/example.test.ts', 'src/utils/example.ts']
    const owner = { author: 'TRUSTED-OWNER', codeOwners: ['trusted-owner'] }
    const approved = await runTriage(files, owner)
    expect(evaluateChangePolicy(files, [], [], owner).cliCoreOverride).toBe('codeowner-author')
    expect(approved.labels).not.toContain('needs-maintainer-approval')
    expect(approved.requests).toContainEqual(expect.objectContaining({ path: '.github/CODEOWNERS', ref: 'trusted-base-sha' }))
    expect(approved.body).toContain('Author listed in base CODEOWNERS:** yes')
    const changed = ['src/services/example.ts', 'scripts/quality-gate/coverage-baseline.json']
    const blocked = await runTriage(changed, owner)
    expect(evaluateChangePolicy(changed, [], [], owner).requiredApprovalLabels)
      .toEqual(['allow-missing-tests', 'allow-coverage-baseline-change'])
    expect(blocked.body).toContain('allow-missing-tests')
    expect(blocked.body).toContain('allow-coverage-baseline-change')
    expect(blocked.body).toContain('PR Quality / scope-plan')
  })

  test('requires tests in each changed adapter package', async () => {
    const unrelated = ['adapters/alpha/index.ts', 'adapters/beta/index.test.ts']
    const matching = ['adapters/alpha/index.ts', 'adapters/alpha/index.test.ts']
    const blocked = evaluateChangePolicy(unrelated)
    expect(blocked.requiredApprovalLabels).toEqual(['allow-missing-tests'])
    expect(blocked.missingTestSignals.join(' ')).toContain('matching adapter test file in the PR: adapters/alpha')
    expect(evaluateChangePolicy(matching).blocked).toBe(false)
    for (const files of [unrelated, matching]) {
      const result = await runTriage(files)
      expect(result.labels).toEqual(['area:adapters'])
      expect(result.body).toContain('PR Quality / scope-plan')
      expect(result.body).not.toContain('No missing-test policy block')
    }
  })

  test('points workflow changes at the authoritative policy lane', () => {
    const workflow = readFileSync('.github/workflows/pr-triage.yml', 'utf8')
    expect(workflow).toContain('policy-enforcement')
    expect(workflow).not.toContain('const cliPrefixes')
    expect(workflow).not.toContain('const docsExact')
    expect(workflow).not.toContain('const releaseExact')
  })

  test('uses base routing exact paths and rejects unknown areas', async () => {
    const result = await runTriage(['custom.md'], { routing: { areas: { docs: { exact: ['custom.md'] } } } })
    expect(result.labels).toEqual(['area:docs'])
    await expect(runTriage(['custom.md'], { routing: { areas: { unknown: { exact: ['custom.md'] } } } })).rejects.toThrow('Unknown area label')
  })

  test('keeps AI review out of the deterministic quality contract', () => {
    const workflow = readFileSync('.github/workflows/pr-triage.yml', 'utf8')

    expect(workflow).toContain('Hard merge gates come from the deterministic GitHub Actions contract lanes above.')
    expect(workflow).not.toContain('@dosubot')
  })

  test('does not execute untrusted PR code from pull_request_target', () => {
    const workflow = readFileSync('.github/workflows/pr-triage.yml', 'utf8')

    expect(workflow).toContain('pull_request_target:')
    expect(workflow).not.toContain('actions/checkout')
    expect(workflow).not.toContain('bun install')
    expect(workflow).not.toContain('pull_request.head.sha')
    expect(workflow).not.toContain('--allow-live')
    expect(workflow).not.toContain('secrets.')
  })

  test('a new owner on a moving base branch cannot gain the event exemption', async () => {
    const result = await runTriage(['src/utils/example.ts'], { author: 'new-owner', labels: ['allow-cli-core-change'] })
    expect(result.requests.map(request => request.ref)).toEqual(['trusted-base-sha', 'trusted-base-sha'])
    expect(result.body).toContain('Author listed in base CODEOWNERS:** no')
    expect(result.body).not.toContain('no override label needed')
    expect(result.removed).toEqual([])
  })

  test('routes approval questions to scope-plan without implementing a second policy', () => {
    const workflow = readFileSync('.github/workflows/pr-triage.yml', 'utf8')

    expect(workflow).toContain("'allow-missing-tests': 'c2e0c6'")
    expect(workflow).toContain("'allow-coverage-baseline-change': 'c2e0c6'")
    expect(workflow).toContain('See `PR Quality / scope-plan`; it is the single source of truth for selected jobs.')
    expect(workflow).not.toContain('requiredChecks.push(')
    expect(workflow).not.toContain('coveragePolicyFiles')
    expect(workflow).not.toContain('missingTestSignals')
    expect(workflow).not.toContain('cliCoreApproved')
    expect(workflow).not.toContain('needs-maintainer-approval')
    expect(workflow).not.toContain('base.ref')
    const root = evaluateChangePolicy(['src/services/example.ts'])
    expect(root.blocked).toBe(true)
    expect(root.missingTestSignals).toContain('Root runtime product files changed without a matching root runtime test file in the PR.')
    expect(evaluateChangePolicy(root.files, ['allow-missing-tests']).blocked).toBe(false)
  })
})
