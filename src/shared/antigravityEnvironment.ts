import { driverEnvironment } from './driverEnvironment.js'

export function antigravityEnvironment(source: NodeJS.ProcessEnv) {
  return driverEnvironment('antigravity', source)
}
