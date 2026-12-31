// The desktop and mobile bundles externalize these SDKs. These signatures
// describe only the construction modes and message surface used by the CLI.
declare module '@anthropic-ai/bedrock-sdk' {
  type Options = Omit<import('@anthropic-ai/sdk').ClientOptions, 'apiKey' | 'authToken'> & {
    awsRegion: string
    skipAuth?: boolean
  }
  export const AnthropicBedrock: {
    new (options: Options): import('../services/api/client.js').MessageClient
    new (options: Options & {
      awsAccessKey: string
      awsSecretKey: string
      awsSessionToken?: string
    }): import('../services/api/client.js').MessageClient
  }
}

declare module '@anthropic-ai/foundry-sdk' {
  type Options = Omit<import('@anthropic-ai/sdk').ClientOptions, 'apiKey'> & {
    apiKey?: string
    azureADTokenProvider?: () => Promise<string>
  }
  export const AnthropicFoundry: new (options: Options) => import('../services/api/client.js').MessageClient
}

declare module '@anthropic-ai/vertex-sdk' {
  type Options = Omit<import('@anthropic-ai/sdk').ClientOptions, 'apiKey' | 'authToken'> & {
    region?: string | null
    googleAuth: import('google-auth-library').GoogleAuth
  }
  export const AnthropicVertex: new (options: Options) => import('../services/api/client.js').MessageClient
}

declare module '@azure/identity' {
  export class DefaultAzureCredential {
    getToken(scope: string | string[]): Promise<{ token: string, expiresOnTimestamp: number } | null>
  }
  export function getBearerTokenProvider(
    credential: DefaultAzureCredential,
    scope: string,
  ): () => Promise<string>
}
