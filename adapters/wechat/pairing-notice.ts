import { ECHOFLOW_PRODUCT_NAME } from '../common/brand.js'
import { PAIRING_SUCCESS } from '../common/pairing-notice.js'

// Copy the adapter sends when an unpaired sender writes to the bot.
export function buildWechatPairingNotice(success: boolean): string {
  return success
    ? PAIRING_SUCCESS
    : `未授权。请先在 ${ECHOFLOW_PRODUCT_NAME} 桌面端完成微信扫码绑定，再生成 IM 配对码后发送给我。`
}
