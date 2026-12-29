import { useLocalSearchParams, useRoute } from 'expo-router'

export function useFileRouteParams() {
  const params = useLocalSearchParams<{ id: string; host: string; source?: string; target?: string }>()
  // SDK 58 已解析查询串，setParams 也直接写入原文。useLocalSearchParams
  // 会再解码一次，把文件名中的字面量 %20、%2F 变成空格和目录分隔符。
  const route = useRoute()
  const path = route.params && 'path' in route.params ? route.params.path : undefined
  return { ...params, path: typeof path === 'string' ? path : '' }
}
