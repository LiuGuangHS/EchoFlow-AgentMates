import { expect, test } from 'bun:test'
import { execSyncWithDefaults_DEPRECATED as run } from './execFileNoThrowPortable.js'

test('sync shell calls preserve captured output and respect ignored stdout', () => {
  expect(run('echo fixture')).toBe('fixture')
  expect(run('echo fixture', { stdio: ['ignore', 'ignore', 'pipe'] })).toBeNull()
  const readInput = `"${process.execPath}" --no-env-file --no-install -e "console.log(await Bun.stdin.text())"`
  expect(run(readInput, {
    input: '  fixture input  ',
    stdio: ['pipe', 'pipe', 'ignore'],
  })).toBe('fixture input')
})

test('sync shell calls do not stringify object-mode output', () => {
  const lines: unknown[] = []
  const output = {
    objectMode: true,
    *transform(line: unknown) {
      lines.push(line)
      yield { line }
    },
  }
  expect(run('echo fixture', { stdio: ['ignore', output, 'ignore'] })).toBeNull()
  expect(lines).toEqual(['fixture'])
})

test('both sync shell signatures propagate cancellation before spawning', () => {
  const signal = AbortSignal.abort(new Error('already cancelled'))
  expect(() => run('echo fixture', signal, 1000)).toThrow('already cancelled')
  expect(() => run('echo fixture', { abortSignal: signal })).toThrow('already cancelled')
})
