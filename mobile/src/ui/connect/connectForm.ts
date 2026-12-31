import { parseConnectionInput, type ParsedConnection } from '../../core/connection'
import { connectionCopy } from './connectionErrors'
import { connectLabels } from './connectLabels'

/** 手动连接面板顶部的两种方式。真正走哪条协议仍由地址本身决定。 */
export type ConnectMode = 'lan' | 'remote'

function parse(value: string): ParsedConnection | null {
  try {
    return parseConnectionInput(value)
  } catch {
    // The field can be incomplete while the user is typing.
    return null
  }
}

/** 输入框里的地址能解析出什么；解析不了时返回 null（还在输入中）。 */
export function inspectAddress(value: string) {
  const parsed = parse(value)
  if (!parsed) return null
  return {
    auth: parsed.auth,
    hostname: new URL(parsed.url).hostname,
    pairing: Boolean(parsed.pairSecret),
    embeddedCredential: Boolean(parsed.credential),
  }
}

/**
 * 地址变化后面板应切到哪种方式：带 #pair= 的配对链接切到公网，
 * 带局域网凭据的二维码切回局域网，其余保持用户当前的选择。
 */
export function modeForAddress(value: string, current: ConnectMode): ConnectMode {
  const info = inspectAddress(value)
  if (info?.pairing) return 'remote'
  if (info?.embeddedCredential) return 'lan'
  return current
}

/** 扫码或粘贴进来的内容：解析失败直接抛出原有的错误文案。 */
export function receivedConnection(value: string) {
  const parsed = parseConnectionInput(value)
  return {
    address: value,
    name: new URL(parsed.url).hostname,
    mode: (parsed.auth === 'remote' ? 'remote' : 'lan') as ConnectMode,
  }
}

/** 只有普通主机地址明文显示。含凭据的链接即使尚未填完、键名编码或校验失败也要打码。 */
export function shouldMaskAddress(value: string) {
  return /[?#@]/.test(value) || value.includes('h5Token=') || value.trimStart().startsWith('{')
}

/** 局域网且链接里没带凭据时，才需要手动填访问令牌。 */
export function needsToken(mode: ConnectMode, value: string) {
  return mode === 'lan' && !inspectAddress(value)?.embeddedCredential
}

/** 用户选的方式和地址对不上时，先在本地说明，不去联系电脑。 */
export function connectionMismatch(mode: ConnectMode, value: string) {
  const info = inspectAddress(value)
  if (!info) return ''
  if (mode === 'remote' && info.auth === 'lan') return 'lanAddress'
  if (mode === 'lan' && info.pairing) return 'remoteAddress'
  return ''
}

export function connectionBlocker(mode: ConnectMode, value: string, copy = connectionCopy('zh')): string {
  const mismatch = connectionMismatch(mode, value)
  return mismatch ? copy[mismatch] : ''
}

export function formFootnote(mode: ConnectMode, value: string, copy = connectLabels('zh')) {
  if (mode === 'remote') return copy.remoteHint
  const parsed = parse(value)
  if (parsed?.url.startsWith('http:')) return copy.http(parsed.credential ? copy.embedded : copy.tokenHint)
  return parsed?.credential ? copy.embedded : copy.lanHint
}

export const addressPlaceholder = (mode: ConnectMode) =>
  mode === 'remote' ? 'https://xxxx.trycloudflare.com/remote#pair=…' : 'http://192.168.1.10:3456'

export const primaryTitle = (mode: ConnectMode, copy = connectLabels('zh')) =>
  mode === 'remote' ? copy.request : copy.connect

/** 等电脑批准页上的等宽胶囊。 */
export function remoteBadge(value: string | { hostname?: string }, copy = connectLabels('zh')) {
  const hostname = typeof value === 'string' ? inspectAddress(value)?.hostname : value.hostname
  return hostname ? `${copy.badge} · ${hostname}` : copy.remote
}

/** 连接页的两个入口：默认先开扫码；欢迎页的「手动输入地址」带 `mode=manual` 直接开表单。 */
export type ConnectStage = 'scan' | 'form'

export function initialStage(mode?: string | string[]): ConnectStage {
  const value = Array.isArray(mode) ? mode[0] : mode
  return value === 'manual' ? 'form' : 'scan'
}
