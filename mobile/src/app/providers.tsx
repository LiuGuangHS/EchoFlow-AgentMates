import { Redirect } from 'expo-router'

// Older standalone links used a separate provider route.
export default function Providers() {
  return <Redirect href="/models" />
}
