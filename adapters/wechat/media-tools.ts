import { readResponseBytes } from '../common/transport.js'

export async function runMediaTool(
  tool: 'ffmpeg' | 'ffprobe' | 'espeak-ng',
  args: string[],
  signal: AbortSignal,
  maxBytes: number,
  input?: string,
): Promise<Buffer> {
  signal.throwIfAborted()
  const child = Bun.spawn([tool, ...args], {
    stdin: input ? Buffer.from(input) : 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
    windowsHide: true,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  })
  const stop = () => {
    if (child.exitCode === null) child.kill('SIGKILL')
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    const output = await readResponseBytes(new Response(child.stdout), signal, maxBytes)
    const code = await child.exited
    signal.throwIfAborted()
    if (code !== 0 || !output.length) throw Error('Media conversion failed')
    return output
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
    await child.exited
  }
}

export const SPEECH_LIMIT = 500

export async function synthesizeSpeech(text: string, signal: AbortSignal): Promise<Buffer> {
  const voice = /\p{Script=Hiragana}|\p{Script=Katakana}/u.test(text) ? 'ja'
    : /\p{Script=Hangul}/u.test(text) ? 'ko' : /\p{Script=Han}/u.test(text) ? 'cmn' : 'en'
  const output = await runMediaTool('espeak-ng', ['--stdin', '--stdout', '-b', '1', '-v', voice],
    signal, 8 * 1024 * 1024, text)
  if (output.length <= 44 || output.toString('ascii', 0, 4) !== 'RIFF' ||
      output.toString('ascii', 8, 16) !== 'WAVEfmt ' || output.toString('ascii', 36, 40) !== 'data') {
    throw Error('Invalid speech audio')
  }
  output.writeUInt32LE(output.length - 8, 4)
  output.writeUInt32LE(output.length - 44, 40)
  return output
}
