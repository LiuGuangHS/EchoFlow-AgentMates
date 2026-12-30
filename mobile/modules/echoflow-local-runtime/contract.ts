export type LocalConnection = Readonly<{
  instanceId: string
  port: number
  credential: string
  workDir: string
}>

export type LocalRuntime = {
  readonly available: boolean
  readonly workspaceAvailable?: boolean
  // Exclusive starts get a cleanup ID. Sharing revokes it and returns false. Legacy modules omit it.
  start(): Promise<LocalConnection & { readonly startupCleanupId?: string | false }>
  stop(instanceIdOrCleanupId: string): Promise<void>
  getWorkspaceItem?(key: string): Promise<string | null>
  setWorkspaceItem?(key: string, value: string | null): Promise<void>
}
