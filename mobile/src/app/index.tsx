import { useApp } from '../state/AppContext'
import { Dashboard } from '../ui/home/Dashboard'
import { WorkspaceHome } from '../ui/home/WorkspaceHome'

export default function Home() {
  const { ready, registry, workspaceAvailable, error, phoneError } = useApp()
  if (workspaceAvailable && ready && registry.selectedId && !error && !phoneError)
    return <WorkspaceHome key={registry.selectedId} />
  return <Dashboard key={registry.selectedId} />
}
