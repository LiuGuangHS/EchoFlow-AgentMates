// Desktop and mobile leave these two SDKs external. Describe the control
// operations used by the CLI when a user installs the optional clients.
declare module '@aws-sdk/client-sts' {
  export class GetCallerIdentityCommand {
    constructor(input: Record<string, never>)
  }

  export class STSClient {
    send(command: GetCallerIdentityCommand): Promise<unknown>
    destroy(): void
  }
}

declare module '@aws-sdk/client-bedrock' {
  type ListProfilesInput = { typeEquals: 'SYSTEM_DEFINED'; nextToken?: string }
  type GetProfileInput = { inferenceProfileIdentifier: string }

  export class ListInferenceProfilesCommand {
    constructor(input: ListProfilesInput)
    readonly input: ListProfilesInput
  }

  export class GetInferenceProfileCommand {
    constructor(input: GetProfileInput)
    readonly input: GetProfileInput
  }

  export class BedrockClient {
    constructor(config: import('@aws-sdk/client-bedrock-runtime').BedrockRuntimeClientConfig)
    send(command: ListInferenceProfilesCommand): Promise<{
      inferenceProfileSummaries?: { inferenceProfileId?: string }[]
      nextToken?: string
    }>
    send(command: GetInferenceProfileCommand): Promise<{ models?: { modelArn?: string }[] }>
    destroy(): void
  }
}
