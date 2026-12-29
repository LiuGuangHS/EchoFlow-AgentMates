import { useMobileViewport } from '@/hooks/useMobileViewport'
import { isDesktopRuntime } from '@/lib/desktopRuntime'
import { isPhoneWorkspaceMode } from '@/lib/phoneWorkspace'

export function useTaskTouchLayout() {
  const mobile = useMobileViewport()
  return isPhoneWorkspaceMode() || (mobile && !isDesktopRuntime())
}
