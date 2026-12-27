import { useApp } from '../state/AppContext'
import { Dashboard } from '../ui/home/Dashboard'
import { goHome } from '../ui/navigation'
import { Redirect } from 'expo-router'

export default function DashboardRoute() {
  return useApp().workspaceAvailable ? <Dashboard onBack={goHome} /> : <Redirect href="/" />
}
