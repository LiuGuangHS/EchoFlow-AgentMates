// Both Bun's native gate and Vitest exercise the migration code that reads process.env.
export function installXdgPaths(env: NodeJS.ProcessEnv): () => void {
  const { XDG_CONFIG_HOME, XDG_DATA_HOME } = env
  if (!XDG_CONFIG_HOME || !XDG_DATA_HOME) throw new Error('Missing fixture XDG paths')
  const previous = {
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  }
  Object.assign(process.env, { XDG_CONFIG_HOME, XDG_DATA_HOME })
  return () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}
