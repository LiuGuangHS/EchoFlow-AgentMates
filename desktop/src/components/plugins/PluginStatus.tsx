import { Badge } from '@/components/ui/Badge'
import { useTranslation } from '@/i18n'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import type { PluginSummary } from '@/types/plugin'

export function canMutatePlugin(plugin: PluginSummary) {
  return !plugin.isBuiltin && (plugin.scope === 'user' || plugin.scope === 'project' || plugin.scope === 'local')
}

export function PluginStatus({ plugin }: { plugin: Pick<PluginSummary, 'enabled' | 'hasErrors'> }) {
  const t = useTranslation()
  // Phone responses retain the health flag but omit diagnostic text.
  return (
    <>
      {plugin.hasErrors && <Badge tone="danger">{t('settings.plugins.status.attention')}</Badge>}
      {(!plugin.hasErrors || getPhoneWorkspace()) && (
        <Badge tone={plugin.enabled ? 'success' : 'neutral'}>
          {t(plugin.enabled ? 'settings.plugins.status.enabled' : 'settings.plugins.status.disabled')}
        </Badge>
      )}
    </>
  )
}
