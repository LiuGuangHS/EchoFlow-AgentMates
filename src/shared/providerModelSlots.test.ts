import { expect, test } from 'bun:test'
import { mappedProviderModels } from './providerModelSlots'

test('model pickers preserve context variants, legacy suffixes and the display order of shared aliases', () => {
  const { mapping, byId } = mappedProviderModels({
    models: { main: ' large:1m ', haiku: 'fast', sonnet: 'fast', opus: 'large[1m]', fable: 'other:1m' },
    model1mSupport: { main: true, opus: false },
  }, slot => slot === 'haiku' ? 'sonnet' : slot)
  expect([...byId.values()]).toEqual([
    { id: 'large[1m]', labels: ['main'] },
    { id: 'other:1m', labels: ['fable'] },
    { id: 'fast', labels: ['sonnet'] },
    { id: 'large', labels: ['opus'] },
  ])
  expect(mapping.opus).toBe('large')
  const legacy = mappedProviderModels({ models: { main: 'one', opus: 'one' } }, slot => slot)
  expect([...legacy.byId.values()]).toEqual([{ id: 'one', labels: ['main', 'opus'] }])
})
