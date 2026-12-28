import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Image, Platform, View } from 'react-native'
import { useFocusEffect, useLocalSearchParams } from 'expo-router'
import { fetch as expoFetch } from 'expo/fetch'
import { Directory, File as NativeFile, Paths } from 'expo-file-system'
import * as Sharing from 'expo-sharing'
import { randomUUID } from 'expo-crypto'
import { useConnection } from '../state/AppContext'
import { phoneId } from '../core/localRuntime'
import { FocusedRequests } from '../core/focusedRequests'
import { useFocusedResource } from '../core/useFocusedResource'
import { saveFocusedWorkspaceFile } from '../core/workspaceSave'
import { shareFocusedWorkspaceFile } from '../core/workspaceShare'
import { downloadWorkspaceFile, type DownloadFetch } from '../core/workspaceDownload'
import { fetchCredentials } from '../state/api'
import { saveInBrowser } from '../ui/files/browserDownload'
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
  const { id, host, path } = useLocalSearchParams<{ id: string; host: string; path: string }>()
  return <FilePage key={`${host}:${id}:${path}`} hostId={host} id={id} path={path ?? ''} />
}

const DOWNLOAD_TIMEOUT_MS = 30000

function FilePage({ hostId, id, path }: { hostId: string; id: string; path: string }) {
  const colors = useColors()
  const local = hostId === phoneId
  const canSave = local && Platform.OS === 'android'
  const { host, client, credential, error: connectionError } = useConnection(hostId)
  const root = `/api/sessions/${encodeURIComponent(id)}/workspace`
  const resource = useFocusedResource(
    useCallback(
      async (signal: AbortSignal) => {
        if (!client) return null
        return client.get<WorkspaceFile>(`${root}/file?path=${encodeURIComponent(path)}`, {
          signal,
        })
      },
      [client, root, path]
    )
  )
  const [transfers] = useState(() => new FocusedRequests())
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
      if (!host || credential === undefined) return
      transfers.focus()
      return () => transfers.blur()
    }, [transfers, host, credential])
  )

  async function exportFile(action: 'save' | 'share') {
    if (!host || credential === undefined || locked.current) return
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
      const adapter = Platform.OS === 'web' ? fetch : expoFetch
      return downloadWorkspaceFile(
        host, credential, id, path, adapter as DownloadFetch, signal, fetchCredentials
      ).finally(() => clearTimeout(timeout))
    }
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
          directory.create({ idempotent: true, intermediates: true })
          const target = new NativeFile(directory, result.name)
          await target.write(result.bytes)
          return target.uri
        },
        share: (uri, result) =>
          Sharing.shareAsync(uri, {
            mimeType: result.mimeType,
            dialogTitle: '存储或分享文件',
          }),
      })
    } catch (error) {
      if (request.isCurrent()) setExportError(errorMessage(error))
    } finally {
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
  const disabled = !host || credential === undefined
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
    let detail = fallback.detail
    if (canSave && ['ok', 'binary', 'too_large'].includes(file.state))
      detail = '点右上角「另存为」保存到手机文件夹，或分享给其他应用。'
    else if (local && file.state === 'ok')
      detail = '可点右上角的分享按钮，用其他应用打开文件。'
    body = (
      <EmptyState
        icon="file"
        title={local ? '暂时无法预览' : fallback.title}
        detail={detail}
      />
    )
  } else if (file.previewType === 'image' && file.dataUrl)
    body = (
      <View style={{ flex: 1, padding: 16 }}>
        <Image
          accessibilityLabel={name}
          source={{ uri: file.dataUrl }}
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
      {file?.truncated ? (
        <Callout style={{ marginHorizontal: 16, marginTop: 12 }}>文件较大，只显示前面一部分。</Callout>
      ) : null}
      {body}
    </ReaderScreen>
  )
}
