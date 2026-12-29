/**
 * 流式消息缓冲
 *
 * 将 content_delta 累积后按时间窗口或字符数批量 flush。
 * 用于 Telegram editMessage / 飞书流式卡片更新。
 */

export type FlushCallback = (text: string, isComplete: boolean) => void | Promise<void>

const DEFAULT_INTERVAL_MS = 500
const DEFAULT_CHAR_THRESHOLD = 200

export class MessageBuffer {
  private buffer = ''
  private timer: ReturnType<typeof setTimeout> | null = null
  private flushing = false
  private pendingComplete = false
  private activeFlush: Promise<void> | null = null

  constructor(
    private onFlush: FlushCallback,
    private intervalMs = DEFAULT_INTERVAL_MS,
    private charThreshold = DEFAULT_CHAR_THRESHOLD,
    // Streaming parsers can retain an unfinished line after consuming the last delta.
    private options?: { flushEmptyOnComplete?: boolean },
  ) {}

  /** Append text delta. Triggers flush if threshold reached. */
  append(text: string): void {
    this.buffer += text
    if (this.buffer.length >= this.charThreshold) {
      this.scheduleFlush()
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(false), this.intervalMs)
    }
  }

  /** Immediately flush all remaining content (called on message_complete). */
  async complete(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.flushing) {
      // A flush is in-flight; mark pending so it fires after current flush finishes
      this.pendingComplete = true
      await this.activeFlush
      return
    }
    await this.flush(true)
  }

  /** Reset the buffer for a new message. */
  reset(): void {
    this.buffer = ''
    this.pendingComplete = false
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  /** Detach only deltas that have never entered the flush callback. */
  takePending(): string {
    const pending = this.buffer
    this.reset()
    return pending
  }

  private scheduleFlush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    queueMicrotask(() => this.flush(false))
  }

  private async flush(isComplete: boolean): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.flushing) {
      await this.activeFlush
      return
    }
    if (!this.buffer.length && !(isComplete && this.options?.flushEmptyOnComplete)) return

    this.flushing = true
    const text = this.buffer
    this.buffer = ''
    this.activeFlush = (async () => {
      try {
        await this.onFlush(text, isComplete)
      } catch (err) {
        console.error('[MessageBuffer] Flush error:', err)
      } finally {
        this.flushing = false
        this.activeFlush = null
        // If complete() was called while we were flushing, do the final flush now.
        if (this.pendingComplete) {
          this.pendingComplete = false
          await this.flush(true)
        }
      }
    })()
    await this.activeFlush
  }
}
