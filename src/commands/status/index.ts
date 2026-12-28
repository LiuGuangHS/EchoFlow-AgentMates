import { PRODUCT_NAME } from '../../utils/productIdentity.generated.js'
import type { Command } from '../../commands.js'

const status = {
  type: 'local-jsx',
  name: 'status',
  description:
    `Show ${PRODUCT_NAME} status including version, model, account, API connectivity, and tool statuses`,
  immediate: true,
  load: () => import('./status.js'),
} satisfies Command

export default status
