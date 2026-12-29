import type { CustomAgentDefinition } from '../../../tools/AgentTool/loadAgentsDir.js'
import type { WizardContextValue } from '../../wizard/types.js'
import type { generateAgent } from '../generateAgent.js'

export type AgentWizardData = {
  location?: CustomAgentDefinition['source']
  method?: 'generate' | 'manual'
  generationPrompt?: string
  isGenerating?: boolean
  wasGenerated?: boolean
  generatedAgent?: Awaited<ReturnType<typeof generateAgent>>
  agentType?: string
  whenToUse?: string
  systemPrompt?: string
  // An omitted selection inherits all tools. An empty list disables them.
  selectedTools?: CustomAgentDefinition['tools']
  selectedModel?: CustomAgentDefinition['model']
  selectedColor?: CustomAgentDefinition['color']
  selectedMemory?: CustomAgentDefinition['memory']
  finalAgent?: CustomAgentDefinition
}

export type AgentStepProps = WizardContextValue<AgentWizardData>
