import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SKILL_FILES as apiFiles, SKILL_PROMPT } from './claudeApiContent.js'
import { IMAGEGEN_SKILL_MD } from './imagegenContent.js'
import { SKILL_FILES as verifyFiles, SKILL_MD } from './verifyContent.js'

test('bundled skill prompts and examples preserve the Markdown source text', () => {
  const skills = {
    'claude-api': { 'SKILL.md': SKILL_PROMPT, ...apiFiles },
    imagegen: { 'SKILL.md': IMAGEGEN_SKILL_MD },
    verify: { 'SKILL.md': SKILL_MD, ...verifyFiles },
  }
  for (const [skill, files] of Object.entries(skills)) {
    for (const [file, contents] of Object.entries(files)) {
      expect(contents).toBe(readFileSync(join(import.meta.dir, skill, file), 'utf8'))
    }
  }
})
