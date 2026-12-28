import { spawn } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { FILE_MAX_BYTES, checkAttachmentLimit } from '../common/attachment/attachment-limits.js'
import { inferMimeFromFileName } from '../common/attachment/mime.js'
import type { WechatPayload } from './delivery.js'
import { loadWechatUpload } from './outbound.js'

export type FilePayload = Extract<WechatPayload, { kind: 'media' }>

function inside(root: string, target: string) {
  const name = relative(root, target)
  return name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name)
}

export async function readProjectFile(payload: FilePayload, root: string) {
  try {
    const file = resolve(root, payload.source)
    if (!inside(root, file)) return '只能发送当前项目内的文件。'
    const parts = relative(root, file).split(sep)
    if (parts.some(part => part.startsWith('.') || part.includes(':'))) return '不能发送隐藏文件或隐藏目录中的内容。'
    let path = root
    for (const part of parts) {
      path = resolve(path, part)
      if ((await lstat(path)).isSymbolicLink()) return '不能发送符号链接。'
    }
    const stat = await lstat(file)
    if (!stat.isFile()) return '请选择普通文件，不支持目录。'
    if (!stat.size) return '无法发送空文件。'
    const mime = inferMimeFromFileName(file)
    if (!mime) return '不支持此文件格式。'
    const check = checkAttachmentLimit(mime.startsWith('image/') ? 'image' : 'file', stat.size, mime)
    if (check.ok === false) return check.hint
    if (payload.mode === 'transcode' && !/^(audio|video)\//.test(mime)) return '请选择音频或视频文件。'
    const bytes = await loadWechatUpload(payload, root)
    return bytes ?? '文件已改变或不可读取，请重新选择。'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? '文件不存在。' : '无法读取文件，请检查权限。'
  }
}

export async function transcodeMedia(bytes: Buffer, video: boolean, signal: AbortSignal) {
  signal.throwIfAborted()
  const format = video
    ? ['-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4']
    : ['-vn', '-c:a', 'libmp3lame', '-f', 'mp3']
  const child = spawn('ffmpeg', [
    '-nostdin', '-v', 'error', '-protocol_whitelist', 'pipe', '-i', 'pipe:0',
    '-map_metadata', '-1', '-threads', '2', ...format, 'pipe:1',
  ], { signal, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } })
  const chunks: Buffer[] = []
  let size = 0
  let failed = false
  const done = new Promise<boolean>(resolve => {
    child.on('error', () => { failed = true })
    child.stdin.on('error', () => { failed = true })
    child.stdout.on('error', () => { failed = true })
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > FILE_MAX_BYTES) {
        failed = true
        child.kill('SIGKILL')
      } else chunks.push(chunk)
    })
    child.once('close', code => resolve(!failed && code === 0 && size > 0))
  })
  child.stdin.end(bytes)
  const ok = await done
  signal.throwIfAborted()
  return ok ? Buffer.concat(chunks, size) : null
}
