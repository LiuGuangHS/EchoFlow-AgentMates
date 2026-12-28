import { Redirect } from 'expo-router'
import { useApp } from '../state/AppContext'
import { Dashboard } from '../ui/home/Dashboard'

export default function DashboardRoute() {
  const { registry, workspaceAvailable } = useApp()
  return workspaceAvailable ? <Dashboard key={registry.selectedId} /> : <Redirect href="/" />
}
