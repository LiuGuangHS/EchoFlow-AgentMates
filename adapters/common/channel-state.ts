import type { WechatChannelStatus } from '../../src/server/services/remoteHostProtocol.js'

let publish: ((status: WechatChannelStatus) => void) | undefined

export function observeChannel(listener: (status: WechatChannelStatus) => void) {
  publish = listener
  return () => {
    if (publish === listener) publish = undefined
  }
}

export function reportChannelState(state: WechatChannelStatus['state'], details?: WechatChannelStatus) {
  publish?.({ ...details, state })
}
