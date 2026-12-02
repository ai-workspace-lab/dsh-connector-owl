export interface OwlConnectorConfig {
  readonly dshHome?: string
  readonly owlBinary?: string
  readonly vaultScope?: string
  readonly owlWorkspace?: string
  readonly vaultPath?: string
  readonly vaultBaseUrl?: string
  readonly vaultNamespace?: string
  readonly vaultToken?: string
  readonly owlEndpoint?: string
  readonly timeoutMs?: number
  readonly reportsDir?: string
}

export interface OwlPersistedConfig {
  readonly owlBinary?: string
  readonly vaultScope?: string
  readonly owlWorkspace?: string
  readonly vaultPath?: string
  readonly vaultBaseUrl?: string
  readonly vaultNamespace?: string
  readonly owlEndpoint?: string
  readonly timeoutMs?: number
  readonly reportsDir?: string
}

export interface OwlConfigView {
  readonly owlBinary: string
  readonly vaultScope: string
  readonly owlWorkspace: string
  readonly vaultPath: string
  readonly vaultBaseUrl?: string
  readonly vaultNamespace?: string
  readonly owlEndpoint?: string
  readonly timeoutMs: number
  readonly reportsDir: string
  readonly directTokenConfigured: boolean
}

export interface OwlConfigUpdateInput {
  readonly owlBinary?: string
  readonly vaultScope?: string
  readonly owlWorkspace?: string
  readonly vaultPath?: string
  readonly vaultBaseUrl?: string
  readonly vaultNamespace?: string
  readonly owlEndpoint?: string
  readonly owlToken?: string
  readonly clearDirectToken?: boolean
  readonly timeoutMs?: number
  readonly reportsDir?: string
}

export type OwlCredentialSource = 'connector' | 'vault' | 'cli-profile' | 'none'

export interface OwlProfileStatus {
  readonly configured: boolean
  readonly profileName?: string
  readonly error?: string
}

export interface OwlVaultConfig {
  readonly baseUrl?: string
  readonly namespace?: string
  readonly token?: string
  readonly vaultPath?: string
  readonly scope?: string
  readonly workspace?: string
}

export interface ResolvedVaultConnection {
  readonly configured: boolean
  readonly baseUrl?: string
  readonly namespace?: string
  readonly token?: string
  readonly vaultPath: string
  readonly authSource?: string
  readonly warning?: string
}

export interface OwlVaultCredentials {
  readonly token: string
  readonly endpoint: string
  readonly endpointHost: string
  readonly vaultPath: string
  readonly namespace?: string
}

export interface OwlCliDetectionResult {
  readonly detected: boolean
  readonly binaryPath: string
  readonly version?: string
  readonly error?: string
}

export interface OwlToolSummary {
  readonly name: string
  readonly category?: string
  readonly description?: string
  readonly readonly: boolean
}

export interface OwlSyncResult {
  readonly ok: boolean
  readonly syncedCount: number
  readonly tools: readonly OwlToolSummary[]
  readonly rawOutput: string
  readonly syncedAt: string
}

export interface OwlExecResult {
  readonly success: true
  readonly toolName: string
  readonly data: unknown
  readonly rawOutput: string
}

export interface OwlStatusResponse {
  readonly owlCliDetected: boolean
  readonly owlVersion?: string
  readonly owlBinary?: string
  readonly vaultConfigured: boolean
  readonly vaultPath: string
  readonly vaultBaseUrl?: string
  readonly credentialsReady: boolean
  readonly credentialSource: OwlCredentialSource
  readonly directTokenConfigured?: boolean
  readonly credentialWarning?: string
  readonly endpointHost?: string
  readonly owlEndpoint?: string
  readonly reportsDir?: string
  readonly timeoutMs?: number
  readonly cachedToolsCount: number
  readonly lastSyncedAt?: string
}

export interface OwlSyncResponse {
  readonly ok: boolean
  readonly syncedCount: number
  readonly tools: readonly OwlToolSummary[]
  readonly vaultPath: string
  readonly endpointHost?: string
  readonly syncedAt: string
}

export interface OwlMarkdownReport {
  readonly title?: string
  readonly filename?: string
  readonly absoluteTimeRange: string
  readonly dataDomainAndToolsUsed: string | readonly string[]
  readonly overallConclusion: string
  readonly evidenceSummary: string | readonly string[]
  readonly inferences: string | readonly string[]
  readonly nextSteps: string | readonly string[]
  readonly secretsToRedact?: readonly (string | undefined)[]
  readonly createdAt?: string
}

export interface McpJsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id?: string | number | null
  readonly method: string
  readonly params?: Record<string, unknown>
}

export interface McpJsonRpcResponse {
  readonly jsonrpc: '2.0'
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: {
    readonly code: number
    readonly message: string
    readonly data?: unknown
  }
}
