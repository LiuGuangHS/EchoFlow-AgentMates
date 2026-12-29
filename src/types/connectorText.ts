export type ConnectorTextBlock = {
  type: 'connector_text'
  connector_text: string
  signature?: string
}

export type ConnectorTextDelta = {
  type: 'connector_text_delta'
  connector_text: string
}

// Signature stripping must recognize the tag even when an older transcript
// omits the payload. Rendering validates the text separately.
export function isConnectorTextBlock(value: unknown): value is Pick<ConnectorTextBlock, 'type'> {
  return typeof value === 'object' && value !== null && 'type' in value &&
    value.type === 'connector_text'
}

export function readConnectorText(value: unknown): string | undefined {
  if (!isConnectorTextBlock(value)) return undefined
  if ('connector_text' in value) {
    return typeof value.connector_text === 'string' ? value.connector_text : undefined
  }
  return 'text' in value && typeof value.text === 'string' ? value.text : undefined
}

// The public SDK's delta union omits this gated wire event.
export function readConnectorTextDelta(delta: { type: string }): string | undefined {
  if (delta.type !== 'connector_text_delta') return undefined
  if (!('connector_text' in delta) || typeof delta.connector_text !== 'string') {
    throw new Error('Invalid connector_text delta')
  }
  return delta.connector_text
}
