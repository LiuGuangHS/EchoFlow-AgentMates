import { adapterMigrationLifecycle } from '../common/migration-lifecycle.js'
import { SPEECH_LIMIT, synthesizeSpeech } from './media-tools.js'

type SendSpeech = (chat: string, audio: Buffer, signal: AbortSignal, current: () => boolean) => Promise<void>

export class WechatSpeech {
  private enabled = new Map<string, string>()
  private drafts = new Map<string, string>()
  private jobs = new Map<string, AbortController>()

  constructor(
    private session: (chat: string) => string | null,
    private allowed: (chat: string) => boolean,
    private notice: (chat: string, text: string) => Promise<void>,
    private send: SendSpeech,
  ) {}

  cancel(chat: string) {
    const active = this.jobs.get(chat)
    const pending = this.drafts.delete(chat)
    active?.abort()
    return !!active || pending
  }

  clear(chat: string) {
    this.cancel(chat)
    this.enabled.delete(chat)
  }

  private automatic(chat: string) {
    return this.enabled.get(chat) === this.session(chat)
  }

  append(chat: string, text: string) {
    if (!this.automatic(chat)) return
    const previous = this.drafts.get(chat) ?? ''
    this.drafts.set(chat, Array.from(previous + text).slice(0, SPEECH_LIMIT + 1).join(''))
  }

  finish(chat: string) {
    const text = this.drafts.get(chat)
    this.drafts.delete(chat)
    if (text && this.automatic(chat)) {
      void adapterMigrationLifecycle.track(this.start(chat, text).catch(() => {}))
    }
  }

  async command(chat: string, input: string, background: (job: Promise<void>) => void): Promise<boolean> {
    const match = /^\/(voice|speak)(?:\s+([\s\S]*))?$/i.exec(input)
    if (!match) return false
    const argument = match[2]?.trim() ?? ''
    if (match[1]!.toLowerCase() === 'speak') {
      if (!argument || Array.from(argument).length > SPEECH_LIMIT) {
        await this.notice(chat, '请发送 /speak <文字>，最多 ' + SPEECH_LIMIT + ' 字。')
      } else background(this.start(chat, argument))
      return true
    }
    const sessionId = this.session(chat)
    switch (argument.toLowerCase()) {
      case 'on':
        if (!sessionId) {
          await this.notice(chat, '请先用 /new 建立会话，再发送 /voice on。')
          return true
        }
        this.enabled.set(chat, sessionId)
        break
      case 'off':
        this.clear(chat)
        break
    }
    await this.notice(chat, '当前会话语音回复已' + (this.automatic(chat) ? '开启' : '关闭') +
      '。/voice on 开启，/voice off 关闭。保留文字，另发 WAV 音频，最多朗读前 ' + SPEECH_LIMIT + ' 字。')
    return true
  }

  private async start(chat: string, text: string) {
    const sessionId = this.session(chat)
    if (!this.allowed(chat) || adapterMigrationLifecycle.isQuiescing) return
    if (this.jobs.has(chat)) {
      return this.notice(chat, '正在合成语音，可发送 /cancel 取消。')
    }
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, adapterMigrationLifecycle.signal, AbortSignal.timeout(45_000)])
    this.jobs.set(chat, controller)
    const bound = () => !controller.signal.aborted && !adapterMigrationLifecycle.isQuiescing &&
      this.session(chat) === sessionId && this.allowed(chat)
    const current = () => !signal.aborted && bound()
    let generated = false
    try {
      const audio = await synthesizeSpeech(Array.from(text).slice(0, SPEECH_LIMIT).join(''), signal)
      generated = true
      if (current()) await this.send(chat, audio, signal, current)
    } catch {
      if (!bound()) return
      const reason = signal.aborted ? '语音处理超时。'
        : generated ? '语音投递未确认。' : '语音合成失败，请检查 eSpeak NG 和对应语言包。'
      await this.notice(chat, reason + (generated ? '请先用 /delivery 核对。' : '文字对话仍可使用。'))
    } finally {
      this.jobs.delete(chat)
    }
  }
}
