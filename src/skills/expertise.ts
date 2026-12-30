import {
  includesPaperReproduction,
  parseExpertiseSelection,
  type ExpertiseId,
  type ExpertiseSelection,
} from '../shared/expertise.js'
import type { Command, PromptCommand } from '../types/command.js'

type Candidate = Pick<
  Command,
  'type' | 'name' | 'loadedFrom' | 'disableModelInvocation' | 'hasUserSpecifiedDescription' | 'whenToUse'
> & Partial<Pick<PromptCommand, 'source'>>

type ExpertiseDefinition = {
  guidance: string
  skills: string[]
}

// These are complementary methods for one assistant. Skills are suggestions from the
// current inventory, never grants, tool calls, or instructions loaded from a client.
const definitions: Record<ExpertiseId, ExpertiseDefinition> = {
  research: {
    guidance: 'For research claims, cite primary sources with page, section or table when available. Copy DOIs or source links exactly from the material you consulted. Separate evidence, inference and open questions. Preserve opposing evidence and differing study conditions. For literature comparisons, map each claim to its source, methods and limitations. Flag unavailable sources and unverified citations. Never invent a reference or a result.',
    skills: ['paper-reading', 'literature-review', 'citation-management', 'academic-research-hub', 'peer-review'],
  },
  coding: {
    guidance: 'Inspect the existing implementation and callers. Make focused, reproducible changes. Exercise the affected entry points. Report the exact verification commands you ran as inline code, omitting secrets, and their results. Distinguish observed behavior from untested assumptions.',
    skills: ['debug', 'test-driven-development', 'code-review', 'verify'],
  },
  'data-analysis': {
    guidance: 'Identify the data source, units, sample size, missing values and exclusions. Check assumptions and denominators, compare like for like, and keep calculations reproducible. For proportions with known counts, show n/N (p%). Quantify uncertainty where supported.',
    skills: ['statistical-analysis', 'data-analysis', 'scientific-visualization', 'academic-figures', 'xlsx'],
  },
  writing: {
    guidance: 'Write for the requested audience and format. Preserve the author’s intent, terminology, figures and citation links. Clearly flag missing evidence and check the draft for internal consistency.',
    skills: ['scientific-writing', 'academic-writing', 'academic-writing-refiner', 'citation-management', 'docx'],
  },
}

export function expertiseContext(
  selection: ExpertiseSelection | undefined,
  commands: readonly Candidate[],
  canUseSkills: boolean,
): { expertise?: string } {
  const ids = parseExpertiseSelection(selection)?.ids
  if (!ids?.length) return {}

  const lines = ['Apply the following expertise to this turn where relevant, respecting the user’s requested scope and format.']
  const preferred = new Set<string>()
  for (const id of ids) {
    const definition = definitions[id]
    lines.push(`[${id}] ${definition.guidance}`)
    for (const skill of definition.skills) preferred.add(skill)
  }

  if (includesPaperReproduction(ids)) {
    lines.push('When reproducing a paper, identify the target figure or table, dataset and split, code revision, environment, seeds and metric. Compare published and observed values side by side, note deviations and list missing inputs for any step you could not run.')
  }

  if (canUseSkills) {
    const available = new Set<string>()
    for (const command of commands) {
      if (command.type !== 'prompt' || command.disableModelInvocation || command.source === 'builtin') continue
      // Plugin skills need explicit metadata to appear in the Skill tool inventory.
      if (command.loadedFrom === 'plugin' && !command.hasUserSpecifiedDescription && !command.whenToUse) continue
      if (command.loadedFrom !== 'skills' && command.loadedFrom !== 'bundled' && command.loadedFrom !== 'plugin') continue
      // Preserve a plugin's namespace when suggesting its skills. Descriptions and
      // skill bodies are loaded only through the normal discovery/invocation path.
      if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(command.name)) continue
      const name = command.name.slice(command.name.lastIndexOf(':') + 1)
      if (preferred.has(name)) available.add(command.name)
      if (available.size === 8) break
    }
    if (available.size) lines.push(`Consider these available skills when applicable: ${[...available].join(', ')}.`)
  }
  return { expertise: lines.join('\n') }
}
