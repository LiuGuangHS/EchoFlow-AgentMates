import { useApp } from '../state/AppContext'
import { Dashboard } from '../ui/home/Dashboard'

export default function Home() {
  const { registry } = useApp()
  return <Dashboard key={registry.selectedId} />
}
