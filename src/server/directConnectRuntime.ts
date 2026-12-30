import { DirectConnectError } from './createDirectConnectSession.js'
import type { DirectConnectConfig } from './directConnectManager.js'

type Missing = { __stubMissing: true }
type Target = Pick<DirectConnectConfig, 'serverUrl' | 'authToken'>
type PrintRunner = (
  config: DirectConnectConfig, prompt: string, outputFormat: string, interactive: boolean,
) => Promise<void>

function parseTarget(parser: Missing | { parseConnectUrl(url: string): Target }, url: string): Target {
  if ('__stubMissing' in parser || typeof parser.parseConnectUrl !== 'function') {
    throw new DirectConnectError('Direct Connect is unavailable in this build.')
  }
  // A parser error can contain the entire URL, including its bearer token.
  try {
    const target = parser.parseConnectUrl(url)
    if (
      typeof target?.serverUrl === 'string' && URL.canParse(target.serverUrl) &&
      (target.authToken === undefined || typeof target.authToken === 'string')
    ) {
      return { serverUrl: target.serverUrl, authToken: target.authToken }
    }
  } catch {
    // Report the same error for invalid results and rejected inputs.
  }
  throw new DirectConnectError('Invalid Direct Connect URL.')
}

function printRunner(source: Missing | { runConnectHeadless: PrintRunner }) {
  if ('__stubMissing' in source || typeof source.runConnectHeadless !== 'function') {
    throw new DirectConnectError('Direct Connect print mode is unavailable in this build.')
  }
  return source.runConnectHeadless
}

// Remove the credential-bearing URL before Commander can treat it as a
// prompt, option value or parse error. Let Commander own --help and options.
export function rewriteDirectConnect(args: string[], index: number) {
  const url = args[index]
  const printIndex = args.findIndex(arg => arg === '-p' || arg === '--print' || arg.startsWith('--print='))
  const explicit = args[0] === 'open'
  const print = explicit || printIndex !== -1
  const remaining = args.filter((_, i) => i !== index && !(i === 0 && explicit))
  // These commands rewrite their own arguments before Commander runs.
  if (
    remaining.some(arg => arg.startsWith('cc://') || arg.startsWith('cc+unix://')) ||
    ['ssh', 'assistant'].includes(remaining[0]) || remaining.includes('--handle-uri')
  ) {
    throw new DirectConnectError('Direct Connect cannot be combined with another session or startup mode.')
  }
  // Keep leading CLI options in their original scope. Their required values
  // can themselves be option-like strings, such as --system-prompt --help.
  if (print) remaining.splice(explicit ? 0 : Math.min(index, printIndex), 0, 'open', '<target>')
  return {
    print,
    args: remaining,
    async prepare(dangerouslySkipPermissions: boolean, nonInteractive: boolean) {
      const target = parseTarget(await import('./parseConnectUrl.js'), url)
      if (!print && nonInteractive) {
        throw new DirectConnectError('Direct Connect requires an interactive terminal or --print.')
      }
      const runHeadless = print ? printRunner(await import('./connectHeadless.js')) : undefined
      return {
        target: { ...target, dangerouslySkipPermissions },
        runHeadless,
      }
    },
  }
}
