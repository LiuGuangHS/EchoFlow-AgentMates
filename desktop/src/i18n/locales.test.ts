import { describe, expect, it } from 'vitest'
import { translate, type Locale } from './index'
import { en } from './locales/en'
import { jp } from './locales/jp'
import { kr } from './locales/kr'
import { zh } from './locales/zh'
import { zh as zhTW } from './locales/zh-TW'

const LOCALES = { en, jp, kr, zh, 'zh-TW': zhTW }

it.each(Object.keys(LOCALES) as Locale[])('preserves translation parameters in %s', locale => {
  const parameters = (text: string) => [...new Set(text.match(/\{\w+\}/g))].sort().join(' ')
  const mismatches = (Object.keys(en) as (keyof typeof en)[]).filter(key =>
    parameters(LOCALES[locale][key]) !== parameters(en[key]))
  expect(mismatches).toEqual([])
  expect(translate(locale, 'configImport.providers', { count: 0 })).toContain('(0)')
})

it.each(Object.keys(LOCALES) as Locale[])('uses the full product name in session and settings copy in %s', (locale) => {
  expect(LOCALES[locale]['slashCmd.init.description']).not.toMatch(/claude/i)
  for (const key of [
    'settings.runtime.discovery.echoflow',
    'settings.runtime.managed',
    'settings.runtime.claude.title',
    'settings.adapters.description',
    'settings.skills.description',
    'settings.memory.description',
    'settings.computerUse.enableRiskSummary',
    'permission.planPreviewTitle',
    'question.needsInput',
    'mobile.approval.questionTitle',
    'empty.subtitle',
    'empty.heroSubtitle',
    'chat.placeholder',
    'settings.computerUse.description',
    'permMode.autoModeDesc',
    'settings.general.responseLangDescription',
    'settings.general.outputStyleBuiltin.default.description',
    'settings.agents.description',
    'settings.agents.form.modelDefaultDescription',
  ] as const) {
    expect(translate(locale, key), key).toContain('EchoFlow AgentMates')
  }
  const invalidNames = Object.entries(LOCALES[locale]).filter(([, text]) =>
    /EchoFlow AgentMates.*EchoFlow AgentMates|EchoFlow(?! AgentMates| SiHub|-AgentMates)|(?<!EchoFlow[ -])AgentMates/.test(text),
  )
  expect(invalidNames).toEqual([])
})

describe('voice vocabulary product copy', () => {
  it.each(Object.keys(LOCALES) as Locale[])('uses EchoFlow AgentMates examples and interpolates session counts in %s', (locale) => {
    const example = translate(locale, 'voice.settings.vocabulary.bulk.placeholder')
    expect(example.split(' = ')[0]).toBe('EchoFlow AgentMates')
    expect(example).not.toContain('cc-haha')
    const sessions = translate(locale, 'voice.settings.vocabulary.history.sessionsWithHaha', { days: 37, count: 12 })
    expect(sessions).toContain('EchoFlow AgentMates')
    expect(sessions).toContain('37')
    expect(sessions).toContain('12')
    expect(sessions).not.toMatch(/cc-haha|\{days\}|\{count\}/)
  })
})

describe('EchoFlow SiHub copy', () => {
  it('discloses the dedicated channel API key before sign-in in every locale', () => {
    for (const [name, locale] of Object.entries(LOCALES)) {
      expect(locale['echoflowsihub.permissions'], name).toMatch(/API (Key|key|キー|키|金鑰|密钥)/)
    }
  })

  it('names both SiHub channels and keeps their account actions concise in every locale', () => {
    for (const [name, locale] of Object.entries(LOCALES)) {
      expect(locale['echoflowApiOfficialLogin.endpointDedicated'], name).toContain('EchoFlow SiHub')
      expect(locale['echoflowsihub.sihubName'], name).toBe('EchoFlow SiHub')
      expect(locale['echoflowsihub.expressName'], name).toMatch(/^EchoFlow SiHub .+/)
      expect(locale['echoflowsihub.main'], name).toMatch(/^EchoFlow SiHub .+/)
      expect(locale['echoflowsihub.expressName'], name).not.toBe(locale['echoflowsihub.main'])
      expect(locale['echoflowsihub.selfTokenDefaultName'], name).toMatch(/^EchoFlow SiHub .+/)
      for (const action of ['echoflowsihub.signIn', 'echoflowsihub.logout', 'echoflowsihub.switchAccount'] as const) {
        expect(locale[action].trim(), name).not.toBe('')
        expect(locale[action], name).not.toMatch(/echoflow|sihub/i)
      }
    }
  })

  it('presents the API business as recommended access, never as official or region-locked', () => {
    for (const [name, locale] of Object.entries(LOCALES)) {
      const text = `${locale['settings.providers.echoflowAPIOfficialName']} ${locale['settings.providers.echoflowAPIOfficialDesc']}`

      expect(text.replace(/EchoFlow SiHub/g, 'EchoFlowSiHub'), name).toContain('EchoFlowSiHub')
      expect(text, name).not.toMatch(/官方|official|공식|公式|清雲|청운|国内|中国|china/i)
    }
  })

  it('states the legal-region limit in every locale', () => {
    for (const [name, locale] of Object.entries(LOCALES)) {
      expect(locale['settings.providers.echoflowAPIOfficialDisclaimer'], name)
        .toMatch(/法律|law|법률|法令/)
    }
  })
})

describe('trace product copy', () => {
  it.each(Object.keys(LOCALES) as Locale[])('names EchoFlow AgentMates in %s', (locale) => {
    expect(translate(locale, 'settings.general.traceHintOn')).toContain('EchoFlow AgentMates')
    expect(translate(locale, 'settings.general.traceHintOn')).not.toContain('cc-haha')
  })
})


describe('data directory descriptions', () => {
  it.each(Object.keys(LOCALES) as Locale[])('avoids hardcoded legacy locations in %s', (locale) => {
    for (const key of ['settings.providers.settingsJsonDesc', 'settings.pets.folderDescription'] as const) {
      expect(translate(locale, key)).not.toMatch(/cc-haha|~\/\.claude|CLAUDE_CONFIG_DIR/)
    }
    expect(translate(locale, 'settings.diagnostics.doctorSafeKeys', { keys: 'agentmates-open-tabs' })).toContain('agentmates-open-tabs')
  })
})
