import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Image, Platform, View } from 'react-native'
import { useFocusEffect } from 'expo-router'
import { fetch as expoFetch } from 'expo/fetch'
import { Directory, File as NativeFile, Paths } from 'expo-file-system'
import * as Sharing from 'expo-sharing'
import { randomUUID } from 'expo-crypto'
import { useConnection } from '../state/AppContext'
import { phoneId } from '../core/localRuntime'
import { FocusedRequests } from '../core/focusedRequests'
import type { Host } from '../core/types'
import { useFocusedResource } from '../core/useFocusedResource'
import { saveFocusedWorkspaceFile } from '../core/workspaceSave'
import { shareFocusedWorkspaceFile } from '../core/workspaceShare'
import { downloadWorkspaceFile, type DownloadFetch } from '../core/workspaceDownload'
import { fetchCredentials } from '../state/api'
import { saveInBrowser } from '../ui/files/browserDownload'
import { useFileRouteParams } from '../ui/files/useFileRouteParams'
import {
  errorMessage,
  formatBytes,
  parentDir,
  previewFallback,
  splitPath,
} from '../core/changesView'
import {
  Callout,
  EmptyState,
  IconButton,
  InlineError,
  Loading,
  Mono,
  Spinner,
  TextButton,
  Toast,
  useColors,
} from '../ui/kit'
import { ReaderScreen, SubtitleLine } from '../ui/results/parts'
import { CodeView } from '../ui/results/CodeView'
import { languageFor } from '../ui/results/highlight'

type WorkspaceFile = {
  state: string
  path?: string
  content?: string
  dataUrl?: string
  previewType?: string
  language?: string
  size?: number
  truncated?: boolean
  error?: string
}

/** 只读文件预览：文本带行号和轻量高亮，图片按比例显示。 */
export default function FilePreview() {
  const { id, host, path } = useFileRouteParams()
  return <FilePage key={`${host}:${id}:${path}`} hostId={host} id={id} path={path} />
}

const DOWNLOAD_TIMEOUT_MS = 30000
const RASTER_URI = /^data:image\/(?:apng|avif|gif|jpe?g|png|webp);base64,[a-z0-9+/]+={0,2}$/i
const MEDIA_FILE = /\.(?:mp3|wav|m4a|flac|aac|ogg|opus|mp4|mov|m4v|webm|mkv|avi)$/i

async function downloadOriginal(host: Host, credential: string, id: string, path: string, signal: AbortSignal) {
  const adapter = (Platform.OS === 'web' ? fetch : expoFetch) as DownloadFetch
  let expectedBytes: number | undefined
  const fetchFile: DownloadFetch = async (url, init) => {
    const response = await adapter(url, init)
    if (signal.aborted || response.status === 206 || (response.ok && response.headers.get('content-range'))) {
      void response.body?.cancel().catch(() => {})
      throw new Error('文件下载不完整，请重试。')
    }
    // Only this download's uncompressed length describes the exported bytes. The preview can be older.
    const encoding = response.headers.get('content-encoding')
    const length = response.headers.get('content-length')
    if (length !== null && (!encoding || encoding === 'identity')) expectedBytes = Number(length)
    return response
  }
  const result = await downloadWorkspaceFile(host, credential, id, path, fetchFile, signal, fetchCredentials)
  if (expectedBytes !== undefined && result.bytes.byteLength !== expectedBytes)
    throw new Error('文件下载不完整，请重试。')
  return result
}

function releaseShareCopy(directory: Directory) {
  try {
    directory.delete()
  } catch {
    // The system may already have reclaimed this cache directory.
  }
}

function FilePage({ hostId, id, path }: { hostId: string; id: string; path: string }) {
  const colors = useColors()
  const local = hostId === phoneId
  const canSave = Platform.OS === 'android'
  const { host, client, credential, error: connectionError } = useConnection(hostId)
  const root = `/api/sessions/${encodeURIComponent(id)}/workspace`
  const resource = useFocusedResource(
    useCallback(
      async (signal: AbortSignal) => {
        if (!client) return null
        const file = await client.get<WorkspaceFile>(`${root}/file?path=${encodeURIComponent(path)}`, {
          signal,
        })
        // Older hosts omit the path. Never pass a URL or a different file to the native image loader.
        if (file?.previewType === 'image' && (
          file.truncated || typeof file.dataUrl !== 'string' || !RASTER_URI.test(file.dataUrl) ||
          (file.path !== undefined && (typeof file.path !== 'string' || file.path.normalize() !== path.normalize()))
        )) return { ...file, dataUrl: undefined }
        return file
      },
      [client, root, path]
    )
  )
  // Retain only the state setter across focus changes, not the previous file payload.
  const setFile = useRef(resource.setValue).current
  const transfers = useMemo(() => client && new FocusedRequests(), [client])
  const locked = useRef(false)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')
  const [saved, setSaved] = useState('')
  useEffect(() => {
    if (!saved) return
    const timer = setTimeout(() => setSaved(''), 3000)
    return () => clearTimeout(timer)
  }, [saved])
  useFocusEffect(
    useCallback(() => {
      locked.current = false
      setExporting(false)
      setSaved('')
      setExportError('')
      if (!transfers) return
      transfers.focus()
      return () => {
        transfers.blur()
        setFile(null)
      }
    }, [transfers, setFile])
  )

  async function exportFile(action: 'save' | 'share') {
    if (!host || credential === undefined || !transfers || locked.current) return
    const request = transfers.begin()
    if (!request) return
    locked.current = true
    setExporting(true)
    setExportError('')
    setSaved('')
    const download = (signal: AbortSignal) => {
      const timeout = setTimeout(() => {
        if (!request.isCurrent()) return
        setExportError('文件下载超时，请重试')
        locked.current = false
        setExporting(false)
        transfers.invalidate()
      }, DOWNLOAD_TIMEOUT_MS)
      const clearTimer = () => clearTimeout(timeout)
      signal.addEventListener('abort', clearTimer, { once: true })
      return downloadOriginal(host, credential, id, path, signal).finally(() => {
        signal.removeEventListener('abort', clearTimer)
        clearTimer()
      })
    }
    let shareCopy: Directory | undefined
    try {
      if (action === 'save') {
        const message = await saveFocusedWorkspaceFile(request, download)
        if (message && request.isCurrent()) setSaved(message)
        return
      }
      if (Platform.OS === 'web') {
        // 浏览器没有系统分享面板：直接下载到手机。
        const result = await download(request.signal)
        if (request.isCurrent()) saveInBrowser(result.bytes, result.name, result.mimeType)
        return
      }
      await shareFocusedWorkspaceFile(request, {
        download,
        available: Sharing.isAvailableAsync,
        async write(result) {
          const directory = new Directory(Paths.cache, 'agentmates-exports', randomUUID())
          directory.create({ intermediates: true })
          shareCopy = directory
          const target = new NativeFile(directory, result.name)
          await target.write(result.bytes)
          const size = target.size
          if (typeof size === 'number' && size !== result.bytes.byteLength)
            throw new Error('文件写入不完整，请重试。')
          return target.uri
        },
        async share(uri, result) {
          // The host returns generic binary bytes for audio/video. Let the system infer these by name.
          const inferType = result.mimeType === 'application/octet-stream' && MEDIA_FILE.test(result.name)
          await Sharing.shareAsync(uri, {
            mimeType: inferType ? undefined : result.mimeType,
            dialogTitle: '存储或分享文件',
          })
          // Android's chooser can return before the receiving app opens the URI.
          if (Platform.OS === 'android' && shareCopy?.exists) {
            setTimeout(releaseShareCopy, 60_000, shareCopy)
            shareCopy = undefined
          }
        },
      })
    } catch (error) {
      if (request.isCurrent()) setExportError(errorMessage(error))
    } finally {
      if (shareCopy) releaseShareCopy(shareCopy)
      if (request.isCurrent()) {
        locked.current = false
        setExporting(false)
      }
    }
  }

  const file = resource.value
  const { name } = splitPath(path)
  const dir = parentDir(path)
  const size = file?.state === 'ok' || (file?.size ?? 0) > 0 ? formatBytes(file?.size) : ''
  const error = connectionError || exportError || resource.error
  const fallback = file ? previewFallback(file) : null
  const disabled = !host || credential === undefined || !transfers
  const shareButton = (
    <IconButton
      icon="share"
      label={Platform.OS === 'web' ? '下载文件' : '存储或分享文件'}
      iconSize={20}
      color={colors.ink2}
      disabled={disabled}
      onPress={() => void exportFile('share')}
    />
  )

  let body: ReactNode
  if (!file) body = error ? null : <Loading />
  else if (fallback) {
    const nativeExport = Platform.OS !== 'web' && ['ok', 'binary', 'too_large'].includes(file.state)
    let detail = fallback.detail
    if (nativeExport) {
      detail = canSave
        ? '点右上角「另存为」保存到手机文件夹，或分享给其他应用。'
        : '可点右上角的分享按钮，用其他应用打开文件。'
    }
    body = (
      <EmptyState
        icon="file"
        title={local || nativeExport ? '暂时无法预览' : fallback.title}
        detail={detail}
      />
    )
  } else if (file.previewType === 'image' && file.dataUrl)
    body = (
      <View style={{ flex: 1, padding: 16 }}>
        <Image
          accessibilityLabel={name}
          source={{ uri: file.dataUrl }}
          onError={() => setFile(current => current === file ? { ...file, dataUrl: undefined } : current)}
          resizeMode="contain"
          style={{ flex: 1, width: '100%' }}
        />
      </View>
    )
  else body = <CodeView content={file.content ?? ''} language={languageFor(path, file.language)} />

  return (
    <ReaderScreen
      title={name || '文件'}
      subtitle={
        dir || size ? (
          <SubtitleLine>
            <Mono style={{ fontSize: 12, color: colors.ink3 }}>
              {[dir, size].filter(Boolean).join(' · ')}
            </Mono>
          </SubtitleLine>
        ) : undefined
      }
      right={
        exporting ? (
          <View style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}>
            <Spinner size={18} color={colors.ink2} track={colors.fill} />
          </View>
        ) : canSave ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <TextButton title="另存为" disabled={disabled} onPress={() => void exportFile('save')} />
            {shareButton}
          </View>
        ) : shareButton
      }
    >
      {saved ? <Toast text={saved} top={8} /> : null}
      {error ? <InlineError text={error} style={{ margin: 16, marginBottom: file ? 0 : 16 }} /> : null}
      {file?.truncated && file.previewType !== 'image' ? (
        <Callout style={{ marginHorizontal: 16, marginTop: 12 }}>文件较大，只显示前面一部分。</Callout>
      ) : null}
      {body}
    </ReaderScreen>
  )
}
