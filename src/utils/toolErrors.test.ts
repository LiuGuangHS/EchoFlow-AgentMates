import { expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { formatZodValidationError } from './toolErrors.js'

test('tool validation lists missing, unexpected and mistyped inputs in order with full paths', () => {
  const schema = z.strictObject({
    items: z.array(z.object({ name: z.string(), count: z.number() })),
  })
  const result = schema.safeParse({ items: [{ count: 'two' }], extra: true })
  if (result.success) throw new Error('Expected invalid tool input')

  expect(formatZodValidationError('Fixture', result.error)).toBe([
    'Fixture failed due to the following issues:',
    'The required parameter `items[0].name` is missing',
    'An unexpected parameter `extra` was provided',
    'The parameter `items[0].count` type is expected as `number` but provided as `string`',
  ].join('\n'))
})

test('tool validation preserves the original error when no parameter summary applies', () => {
  const result = z.string().min(2, 'Too short').safeParse('x')
  if (result.success) throw new Error('Expected a length violation')
  expect(formatZodValidationError('Fixture', result.error)).toBe(result.error.message)
})
