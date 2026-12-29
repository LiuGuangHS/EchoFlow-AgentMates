import { Redirect, useLocalSearchParams } from 'expo-router'

// Older standalone links used a separate provider route.
export default function Providers() {
  const { host } = useLocalSearchParams<{ host?: string }>()
  return <Redirect href={host ? { pathname: '/models', params: { host } } : '/models'} />
}
