import { api } from '@/api/client'
import type { ConnectorAction, ConnectorActionOptions, ConnectorDto, ConnectorId } from '@/types/connector'

export const connectorsApi = {
  async list(signal?: AbortSignal) {
    const result = await api.get<{ items: ConnectorDto[] }>('/api/connectors', { signal })
    if (!Array.isArray(result?.items)) throw new Error('Invalid connector catalog')
    return result
  },
  detail: (id: ConnectorId, signal?: AbortSignal) => api.get<{ connector: ConnectorDto }>(`/api/connectors/${encodeURIComponent(id)}`, { signal }),
  action: (id: ConnectorId, action: ConnectorAction, options: ConnectorActionOptions = {}) =>
    api.post<{ connector: ConnectorDto }>(`/api/connectors/${encodeURIComponent(id)}/${action}`, options),
}
