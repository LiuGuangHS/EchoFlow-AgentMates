import type { ConnectorCatalogEntry, ConnectorSections as Sections } from '../../../src/shared/connectorCatalog'

export {
  connectorNeedsAttention,
  connectorSections,
  isServiceConnector,
  isVisibleConnector,
  SUGGESTED_CONNECTOR_IDS,
  SUGGESTED_CONNECTOR_LIMIT,
} from '../../../src/shared/connectorCatalog'
export { isPluginIdVisible } from './capabilityVisibility'

/** 手机拿到的一个连接器：服务端对远程请求已经裁掉授权链接、错误原文和安装细节。 */
export type Connector = ConnectorCatalogEntry & {
  displayName?: string
  description?: string
  category?: string
  enabled?: boolean
  accountLabel?: string
  custom?: boolean
}

export type ConnectorSections = Sections<Connector>

const text = (value: unknown) => (typeof value === 'string' ? value : undefined)
const flag = (value: unknown) => (typeof value === 'boolean' ? value : undefined)

/** 电脑端对这三个原生连接器不发名称（桌面端用多语言文案显示），手机端用同样的中文名。 */
const nativeNames: Record<string, { name: string; description: string }> = {
  feishu: { name: '飞书', description: '管理飞书文档、日历与办公协作。' },
  dingtalk: { name: '钉钉', description: '连接钉钉的日程与团队办公服务。' },
  wecom: { name: '企业微信', description: '使用企业微信开展团队协作。' },
}

/** `/api/connectors` 的返回体：不是 `{ items: [...] }`（接口不存在、被拦截后的错误体）就当作不可用。 */
export function normalizeConnectors(value: unknown): Connector[] | null {
  if (!value || typeof value !== 'object') return null
  const list = (value as Record<string, unknown>).items
  if (!Array.isArray(list)) return null
  const connectors: Connector[] = []
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    const raw = entry as Record<string, unknown>
    const id = text(raw.id)
    if (!id) continue
    const operation =
      raw.operation && typeof raw.operation === 'object'
        ? { kind: text((raw.operation as Record<string, unknown>).kind), phase: text((raw.operation as Record<string, unknown>).phase) }
        : undefined
    connectors.push({
      id,
      ...(raw.source === 'custom' || /^custom-[a-f0-9]{24}$/.test(id) ? { custom: true } : {}),
      displayName: text(raw.displayName) ?? nativeNames[id]?.name,
      description: text(raw.description) ?? nativeNames[id]?.description,
      category: text(raw.category),
      transport: text(raw.transport),
      collection: text(raw.collection),
      pluginId: text(raw.pluginId),
      status: text(raw.status),
      connection: text(raw.connection),
      supported: flag(raw.supported),
      installed: flag(raw.installed),
      enabled: flag(raw.enabled),
      accountLabel: text(raw.accountLabel),
      ...(operation ? { operation } : {}),
    })
  }
  return connectors
}
