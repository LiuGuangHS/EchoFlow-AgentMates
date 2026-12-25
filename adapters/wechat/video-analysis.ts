import { readLegacyProductEnv } from '../../src/shared/brandCompatibility.js'
import { readResponseBytes, withDeadline } from '../common/transport.js'
import type { AttachmentRef } from '../common/ws-bridge.js'
import { runMediaTool } from './media-tools.js'

const SEGMENT_SECONDS = 30
const inputOptions = ['-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov']

function wavBody(pcm: Buffer) {
  if (pcm.length % 2) throw Error('Incomplete audio sample')
  const header = Buffer.alloc(44)
  header.write('RIFF')
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(16_000, 24)
  header.writeUInt32LE(32_000, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

async function transcribe(baseUrl: string, pcm: Buffer, parent: AbortSignal) {
  return withDeadline('WeChat transcription', async signal => {
    const headers = new Headers({ 'Content-Type': 'audio/wav' })
    const token = readLegacyProductEnv('LOCAL_ACCESS_TOKEN')?.trim()
    if (token) headers.set('Authorization', 'Bearer ' + token)
    const response = await fetch(baseUrl + '/api/voice/transcribe', {
      method: 'POST', headers, body: wavBody(pcm), signal, redirect: 'error',
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw Error('Transcription unavailable')
    }
    const bytes = await readResponseBytes(response, signal, 64 * 1024)
    const result: unknown = JSON.parse(bytes.toString('utf8'))
    if (!result || typeof result !== 'object' || !('text' in result) || typeof result.text !== 'string') {
      throw Error('Invalid transcript')
    }
    return result.text.trim().slice(0, 2000)
  }, { signal: parent, timeoutMs: 15_000 })
}

export async function analyzeVideos(files: AttachmentRef[], baseUrl: string, signal: AbortSignal) {
  const videos = files.filter(file => file.mimeType?.startsWith('video/') && file.path)
  const frames: AttachmentRef[] = []
  const notes: string[] = []
  const warnings = new Set<string>()
  if (videos.length > 6) warnings.add('本次仅分析前 6 个视频，其他视频保留原附件。')
  for (const [index, file] of videos.slice(0, 6).entries()) {
    const path = file.path!
    try {
      const raw = await runMediaTool('ffprobe', [
        ...inputOptions, '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', path,
      ], signal, 64 * 1024)
      const info = JSON.parse(raw.toString()) as { format?: { duration?: string }; streams?: { codec_type: string }[] }
      const duration = Number(info.format?.duration)
      if (!Number.isFinite(duration) || duration <= 0 || !info.streams?.some(stream => stream.codec_type === 'video')) {
        throw Error('Invalid video')
      }
      const number = index + 1
      const count = Math.min(Math.ceil(duration / 10), Math.floor(6 / Math.min(videos.length, 6)))
      const extract = (start: number, args: string[], limit: number) => runMediaTool('ffmpeg', [
        '-nostdin', ...inputOptions, '-ss', start.toFixed(3), '-threads', '2', '-i', path,
        '-threads', '2', ...args, 'pipe:1',
      ], signal, limit)
      const timestamps: string[] = []
      for (let frame = 0; frame < count; frame++) {
        const start = duration * (frame + 0.5) / count
        try {
          const image = await extract(start, [
            '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=768:768:force_original_aspect_ratio=decrease',
            '-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2pipe',
          ], 512 * 1024)
          const time = start.toFixed(2)
          frames.push({ type: 'image', name: 'video-' + number + '-' + time + 's.jpg', mimeType: 'image/jpeg', data: image.toString('base64') })
          timestamps.push(time)
        } catch (error) {
          signal.throwIfAborted()
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error
          warnings.add('部分画面抽取失败。')
        }
      }
      notes.push('视频 ' + number + '，时长 ' + duration.toFixed(2) + ' 秒，抽帧时间（秒）' + (timestamps.join('、') || '无'))
      if (!info.streams.some(stream => stream.codec_type === 'audio')) {
        notes.push('无音轨。')
        continue
      }
      const segments = Math.min(Math.ceil(duration / SEGMENT_SECONDS), Math.floor((4 + videos.length - 1 - index) / videos.length))
      if (duration > segments * SEGMENT_SECONDS) warnings.add('音轨超出预算，仅转写选取的片段。')
      for (let part = 0; part < segments; part++) {
        const start = duration > segments * SEGMENT_SECONDS
          ? (part + 0.5) * duration / segments - SEGMENT_SECONDS / 2
          : part * SEGMENT_SECONDS
        try {
          const pcm = await extract(start, [
            '-map', '0:a:0', '-t', String(SEGMENT_SECONDS), '-ac', '1', '-ar', '16000', '-f', 's16le',
          ], SEGMENT_SECONDS * 32_000)
          const text = await transcribe(baseUrl, pcm, signal)
          const end = Math.min(duration, start + pcm.length / 32_000)
          notes.push('[' + start.toFixed(2) + '–' + end.toFixed(2) + ' 秒] ' + (text || '未识别到语音'))
        } catch {
          signal.throwIfAborted()
          warnings.add('部分音轨提取或转写失败，请检查本地语音模型是否就绪。')
        }
      }
    } catch (error) {
      if (signal.aborted && signal.reason?.name !== 'TimeoutError') throw error
      if (signal.aborted) {
        warnings.add('视频分析超时，保留已提取的内容。')
        break
      }
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        warnings.add('未找到 FFmpeg 或 FFprobe，请将两者加入 PATH。已保留原视频。')
        break
      }
      warnings.add('视频无法解析，已保留原附件。')
    }
  }
  return { frames, notes, warnings: [...warnings] }
}
