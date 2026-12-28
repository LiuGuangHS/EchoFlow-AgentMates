import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as api from '../services/api/claude.js'
import * as env from '../utils/envUtils.js'
import { createAssistantMessage } from '../utils/messages.js'
import * as model from '../utils/model/model.js'
import * as storage from '../utils/sessionStorage.js'
import insights, { generateUsageReport } from './insights.js'

let home: string
const previousType = process.env.USER_TYPE
const facets = {
  underlying_goal: 'Verify a fix', outcome: 'fully_achieved', brief_summary: 'Fixed the test',
  goal_categories: { debug_investigate: 1 }, user_satisfaction_counts: { satisfied: 1 },
  friction_counts: { claude_got_blocked: 1 }, claude_helpfulness: 'very_helpful', session_type: 'single_task',
  primary_success: 'good_debugging', user_instructions_to_claude: ['Run tests first'],
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'insights-'))
  delete process.env.USER_TYPE
  spyOn(env, 'getClaudeConfigHomeDir').mockReturnValue(home)
  spyOn(storage, 'getProjectsDir').mockReturnValue(join(home, 'projects'))
  spyOn(model, 'getDefaultOpusModel').mockReturnValue('offline-model')
})

afterEach(async () => {
  mock.restore()
  if (previousType === undefined) delete process.env.USER_TYPE
  else process.env.USER_TYPE = previousType
  await rm(home, { recursive: true, force: true })
})

async function session(start: number, messages = ['Find the flaky test', 'Verify the fix']) {
  const dir = join(home, 'projects', 'sample')
  await mkdir(dir, { recursive: true })
  const sessionId = crypto.randomUUID()
  const ids = messages.map(() => crypto.randomUUID())
  const rows = messages.map((content, index) => ({
    sessionId, type: 'user', uuid: ids[index], parentUuid: ids[index - 1] ?? null,
    timestamp: new Date(Date.UTC(2026, 0, 3, 8, start + 4 * index)).toISOString(),
    message: { role: 'user', content }, cwd: dir, isSidechain: false,
  }))
  await writeFile(join(dir, `${sessionId}.jsonl`), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
}

test('the insights command links a private local report and degrades gracefully on malformed model output', async () => {
  spyOn(api, 'queryWithModel').mockResolvedValue(createAssistantMessage({ content: 'no JSON' }))
  expect(insights.description).toBe('Generate a report analyzing your EchoFlow AgentMates sessions')
  if (insights.type !== 'prompt') throw new Error('Expected the insights prompt command')
  const [block] = await insights.getPromptForCommand('', {} as never)
  if (block?.type !== 'text') throw new Error('Expected a text report')
  const path = join(home, 'usage-data/report.html')
  expect(block.text).toContain('usage report analyzing their EchoFlow AgentMates sessions.')
  expect(block.text).toContain('# EchoFlow AgentMates Insights\n\n0 sessions · 0 messages · 0h · 0 commits')
  expect(block.text).toContain(`_No insights generated_\n\nYour full shareable insights report is ready: file://${path}`)
  const html = await readFile(path, 'utf8')
  if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600)
  expect(html).toContain('<title>EchoFlow AgentMates Insights</title>')
  expect(html).toContain('<h1>EchoFlow AgentMates Insights</h1>')
  expect(html).toContain('No parallel session usage detected.')
})

test('interleaved sessions produce an escaped, actionable report and reuse cached facets', async () => {
  await session(0)
  await session(2)
  const queries: string[] = []
  spyOn(api, 'queryWithModel').mockImplementation(async ({ userPrompt }) => {
    queries.push(userPrompt)
    let data: unknown = {}
    if (userPrompt.includes('[User]: Find the flaky test')) {
      data = facets
    } else if (userPrompt.includes("describe the user's interaction style")) {
      data = { narrative: 'You verify each change.' }
    } else if (userPrompt.includes('features_to_try')) {
      data = {
        claude_md_additions: [{ addition: 'Check <unit> tests', why: 'Faster feedback' }],
        features_to_try: [{ feature: 'Task Agents', one_liner: 'Parallel review' }],
        usage_patterns: [{ title: 'Test first', suggestion: 'Isolate failures', copyable_prompt: 'Run <unit>' }],
      }
    } else if (userPrompt.includes('future opportunities')) {
      data = { opportunities: [{ title: 'Review', whats_possible: 'Triage', copyable_prompt: 'Review <diff>' }] }
    } else if (userPrompt.includes('"At a Glance" summary')) {
      data = { whats_working: 'Fast <feedback>' }
    }
    return createAssistantMessage({ content: JSON.stringify(data) })
  })
  const report = await generateUsageReport()
  expect(report.data).toMatchObject({
    total_sessions: 2, total_messages: 4, sessions_with_facets: 2,
    multi_clauding: { sessions_involved: 2, overlap_events: 1, user_messages_during: 4 },
  })
  expect(queries.filter(q => q.startsWith('Analyze this EchoFlow AgentMates session and extract'))).toHaveLength(2)
  expect(queries.at(-1)).toContain('Task Agents: Parallel review')
  expect(queries.at(-1)).toContain('Review: Triage')
  const sections = queries.filter(q => q.startsWith('Analyze this EchoFlow AgentMates usage data'))
  expect(sections).toHaveLength(7)
  for (const section of sections) expect(section).toContain('USER INSTRUCTIONS:\n- Run tests first')
  expect(queries.at(-1)).toContain('summary for an EchoFlow AgentMates usage insights report')
  const html = await readFile(report.htmlPath, 'utf8')
  expect(html).toContain('You run multiple sessions simultaneously.')
  expect(html).toContain('<div class="chart-title">Parallel Sessions</div>')
  expect(html).toContain('<div class="chart-title">What Helped Most</div>')
  expect(html).toContain('<div class="bar-label">Assistant Got Blocked</div>')
  expect(html).toContain('<div class="bar-label">Good Debugging</div>')
  expect(html).toContain('<a href="#section-usage">Usage</a>')
  expect(html).toContain('<h2 id="section-usage">Usage Overview</h2>')
  expect(html).toContain('<h2 id="section-features">Features to Try</h2>')
  expect(html).toContain('<h2 id="section-patterns">New Workflows to Try</h2>')
  expect(html).toContain('Fast &lt;feedback&gt;')
  expect(html).toContain('Check &lt;unit&gt; tests')
  expect(html.match(/<div class="prompt-label">Paste into chat:<\/div>/g)).toHaveLength(2)
  expect(html).toContain('<code class="copyable-prompt">Run &lt;unit&gt;</code>')
  expect(html).toContain('<code>Review &lt;diff&gt;</code>')
  expect(html).toContain('Paste this into chat to add it to your CLAUDE.md.')
  expect(html).toContain("Paste this into chat and it'll set it up for you.")
  expect(html).toContain("Paste this into chat and it'll walk you through it.")
  expect(html).not.toContain('Product Improvements')
  queries.length = 0
  const cached = await generateUsageReport()
  expect(cached.data).toEqual(report.data)
  expect(queries.some(q => q.includes('[User]:'))).toBe(false)
})

test('a long session retains the first request when one summary fails and uses the remaining summary', async () => {
  const notes = Array.from({ length: 64 }, (_, i) => ('Trace ' + i + ' ').padEnd(490, '.'))
  await session(0, ['Investigate retries', ...notes, 'Confirm the last retry'])
  const chunks: string[] = []
  let transcript = ''
  spyOn(api, 'queryWithModel').mockImplementation(async ({ userPrompt }) => {
    if (userPrompt.startsWith('Summarize this portion')) {
      chunks.push(userPrompt)
      if (userPrompt.includes('Investigate retries')) throw new Error('Fixture summary failure')
      return createAssistantMessage({ content: 'Retry succeeds after reconnect.' })
    }
    if (userPrompt.startsWith('Analyze this EchoFlow AgentMates session and extract')) {
      transcript = userPrompt
      return createAssistantMessage({ content: JSON.stringify(facets) })
    }
    return createAssistantMessage({ content: '{}' })
  })
  const report = await generateUsageReport()
  expect(chunks).toHaveLength(2)
  for (const chunk of chunks) {
    expect(chunk).toContain('Summarize this portion of an EchoFlow AgentMates session transcript.')
    expect(chunk).toContain('What the assistant did (tools used, files modified)')
  }
  expect(chunks[1]).toContain('Confirm the last retry')
  expect(transcript).toContain('[Long session - 2 parts summarized]')
  expect(transcript).toContain('[User]: Investigate retries')
  expect(transcript).toContain('Retry succeeds after reconnect.')
  expect(transcript).not.toContain('Trace 30 ')
  expect(report.data).toMatchObject({ total_sessions: 1, total_messages: 66, sessions_with_facets: 1 })
  expect(await readFile(report.htmlPath, 'utf8')).toContain('<div class="bar-label">Debug/Investigate</div>')
})
