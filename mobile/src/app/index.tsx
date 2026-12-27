import { useApp } from '../state/AppContext'
import { Dashboard } from '../ui/home/Dashboard'
import { WorkspaceHome } from '../ui/home/WorkspaceHome'

export default function Home() {
  const { workspaceAvailable, registry, phoneError } = useApp()
  if (!workspaceAvailable || !registry.selectedId || phoneError) return <Dashboard />
  return <WorkspaceHome key={registry.selectedId} />
}
