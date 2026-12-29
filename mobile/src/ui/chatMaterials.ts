import { Platform } from 'react-native'
import * as ImagePicker from 'expo-image-picker'
import * as DocumentPicker from 'expo-document-picker'
import { File, Paths } from 'expo-file-system'
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator'
import {
  FILE_MAX_BYTES,
  IMAGE_MAX_EDGE,
  attachmentFromBase64,
  formatBytes,
  type ComposerAttachment,
} from '../core/chatComposer'
import { PRODUCT_NAME } from '../config/productIdentity.generated'

export async function pickChatMaterial(
  kind: 'camera' | 'photos' | 'file',
  signal?: AbortSignal,
): Promise<ComposerAttachment[]> {
  if (signal?.aborted) return []
  if (kind === 'file') {
    const result = await DocumentPicker.getDocumentAsync({
      copyToCacheDirectory: true,
      multiple: false,
      base64: true,
    })
    if (result.canceled) return []
    return Promise.all(
      result.assets.map(async (asset) => {
        if ((asset.size ?? 0) > FILE_MAX_BYTES)
          throw new Error(`文件超过 ${formatBytes(FILE_MAX_BYTES)}，请拆分后发送。`)
        // web 端的 uri 是 blob: 地址，内容在 base64（data URL）里。
        const base64 =
          Platform.OS === 'web'
            ? (asset.base64 ?? asset.uri)
            : await new File(asset.uri).base64()
        if (Platform.OS === 'web' && !base64.startsWith('data:'))
          throw new Error('浏览器未提供文件内容，请重新选择。')
        return attachmentFromBase64({
          name: asset.name,
          mimeType: asset.mimeType ?? 'application/octet-stream',
          base64,
          uri: asset.uri,
        })
      })
    )
  }
  if (kind === 'camera' && Platform.OS !== 'web') {
    const permission = await ImagePicker.requestCameraPermissionsAsync()
    if (signal?.aborted) return []
    if (!permission.granted) {
      const error = new Error(
        `相机权限未开启。可以选择相册，或到系统设置允许 ${PRODUCT_NAME} 使用相机。`
      )
      error.name = 'NotAllowedError'
      throw error
    }
  }
  const result =
    kind === 'camera'
      ? await ImagePicker.launchCameraAsync({
          mediaTypes: ['images'],
          quality: 1,
          exif: false,
        })
      : await ImagePicker.launchImageLibraryAsync({
          mediaTypes: ['images'],
          allowsMultipleSelection: true,
          // 一次最多选 10 张；可以分多次继续添加。
          selectionLimit: 10,
          quality: 1,
          exif: false,
        })
  if (result.canceled || signal?.aborted) return []
  // Decode one full-resolution original at a time on the phone.
  const images: ComposerAttachment[] = []
  for (const asset of result.assets) {
    images.push(await preparePhoto(asset))
    if (signal?.aborted) return []
  }
  return images
}

async function preparePhoto(asset: ImagePicker.ImagePickerAsset) {
  const context = ImageManipulator.manipulate(asset.uri)
  let rendered: Awaited<ReturnType<typeof context.renderAsync>> | undefined
  let temporary: string | undefined
  try {
    if (Math.max(asset.width, asset.height) > IMAGE_MAX_EDGE) {
      context.resize(asset.width >= asset.height ? { width: IMAGE_MAX_EDGE } : { height: IMAGE_MAX_EDGE })
    }
    rendered = await context.renderAsync()
    const result = await rendered.saveAsync({ format: SaveFormat.JPEG, compress: 0.72, base64: true })
    if (Platform.OS === 'android' && result.uri !== asset.uri &&
        result.uri.startsWith(Paths.cache.uri.replace(/\/?$/, '/') + 'ImageManipulator/')) {
      temporary = result.uri
    }
    return attachmentFromBase64({
      name: `${(asset.fileName ?? '照片').replace(/\.[^.]+$/, '')}.jpg`,
      mimeType: 'image/jpeg',
      base64: result.base64 ?? '',
      uri: temporary ? undefined : result.uri,
    })
  } finally {
    rendered?.release()
    context.release()
    if (temporary) {
      try { new File(temporary).delete() } catch { /* Android may already have reclaimed the cache file. */ }
    }
  }
}
