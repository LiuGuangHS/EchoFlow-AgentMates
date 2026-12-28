import { expect, mock, spyOn, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as api from '../services/api/claude.js'
import * as env from '../utils/envUtils.js'
import * as exec from '../utils/execFileNoThrow.js'
import { createAssistantMessage } from '../utils/messages.js'
import * as model from '../utils/model/model.js'
import * as storage from '../utils/sessionStorage.js'

// The feedback sections are selected at module load. Keep this fixture separate
// from the public /insights tests so --isolate gives each its own module cache.
test('local team insights separate product and model feedback and escape the supplied evidence', async () => {
  const home = await mkdtemp(join(tmpdir(), 'insights-feedback-'))
  const previous = process.env.USER_TYPE
  try {
    const remote = spyOn(exec, 'execFileNoThrow').mockRejectedValue(new Error('Local reports only'))
    spyOn(env, 'getClaudeConfigHomeDir').mockReturnValue(home)
    spyOn(storage, 'getProjectsDir').mockReturnValue(join(home, 'projects'))
    spyOn(model, 'getDefaultOpusModel').mockReturnValue('offline-model')
    const feedback = {
      'Analyze this EchoFlow AgentMates usage data and suggest product improvements for the product team.':
        { title: 'Retry button', detail: 'Preserve drafts', evidence: 'Lost <draft>' },
      'Analyze this EchoFlow AgentMates usage data and suggest model behavior improvements.':
        { title: 'Ask first', detail: 'Confirm <scope>', evidence: 'Ambiguous task' },
    }
    spyOn(api, 'queryWithModel').mockImplementation(async ({ userPrompt }) => {
      const match = Object.entries(feedback).find(([prompt]) => userPrompt.startsWith(prompt))
      const content = JSON.stringify(match ? { improvements: [match[1]] } : {})
      return createAssistantMessage({ content })
    })

    process.env.USER_TYPE = 'ant'
    const { generateUsageReport } = await import('./insights.js')
    const report = await generateUsageReport({ collectRemote: false })
    expect(remote).not.toHaveBeenCalled()
    expect(report.remoteStats).toBeUndefined()
    const html = await readFile(report.htmlPath, 'utf8')
    expect(html).toContain('Suggestions for the product and model teams based on your usage patterns. Click to expand.')
    const [product, behavior] = html.split('<h3>Model Behavior Improvements</h3>')
    expect(product).toContain('<h3>Product Improvements</h3>')
    expect(product).toContain('<div class="feedback-title">Retry button</div>')
    expect(product).toContain('<em>Evidence:</em> Lost &lt;draft&gt;')
    expect(behavior).toContain('<div class="feedback-title">Ask first</div>')
    expect(behavior).toContain('<div class="feedback-detail">Confirm &lt;scope&gt;</div>')
    expect(behavior).toContain('<em>Evidence:</em> Ambiguous task')
  } finally {
    if (previous === undefined) delete process.env.USER_TYPE
    else process.env.USER_TYPE = previous
    mock.restore()
    await rm(home, { recursive: true, force: true })
  }
})
