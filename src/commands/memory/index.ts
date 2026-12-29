import { PRODUCT_NAME } from '../../utils/productIdentity.generated.js'
import type { Command } from '../../commands.js'

const memory: Command = {
  type: 'local-jsx',
  name: 'memory',
  argumentHint: '[recover | reset]',
  description: `Edit ${PRODUCT_NAME} memory files`,
  load: () => import('./memory.js'),
}

export default memory
