import { PAIRING_REQUIRED, PAIRING_SUCCESS } from '../common/pairing-notice.js'

// Copy the adapter sends when an unpaired sender writes to the bot.
export function buildWhatsAppPairingNotice(success: boolean): string {
  return success ? PAIRING_SUCCESS : PAIRING_REQUIRED
}
