export type LocalConnection = Readonly<{
  instanceId: string
  port: number
  credential: string
  workDir: string
}>

export type LocalRuntime = {
  readonly available: boolean
  readonly workspaceAvailable?: boolean
  start(): Promise<LocalConnection>
  stop(instanceId: string): Promise<void>
  getWorkspaceItem?(key: string): Promise<string | null>
  setWorkspaceItem?(key: string, value: string | null): Promise<void>
}
