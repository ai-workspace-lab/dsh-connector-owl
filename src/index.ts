import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  loadPersistedOwlConfig,
  resolveOwlConfigStorePath,
  sanitizePersistedOwlConfig,
  savePersistedOwlConfig,
} from './config-store.js'
import { callOwlMcpTool, OWL_MCP_TOOLS, type OwlMcpRuntime } from './mcp-server.js'
import {
  detectOwlCli,
  detectOwlProfile,
  execReadonly,
  listDataFiles,
  listTools,
  resolveOwlBinaryPath,
  showDataFile,
  showTool,
  syncTools,
} from './owl-cli.js'
import { applyOwlConnectorRoutes, type OwlRouteService } from './routes.js'
import type {
  OwlCliDetectionResult,
  OwlConfigUpdateInput,
  OwlConfigView,
  OwlConnectorConfig,
  OwlCredentialSource,
  OwlExecResult,
  OwlPersistedConfig,
  OwlStatusResponse,
  OwlSyncResponse,
  OwlToolSummary,
  OwlVaultCredentials,
} from './types.js'
import {
  assertNoOwlTempCode,
  buildOwlVaultLogicalPath,
  DEFAULT_OWL_WORKSPACE,
  DEFAULT_VAULT_SCOPE,
  OWL_CONNECTOR_ID,
  OWL_CREDENTIAL_KEY,
  OwlVaultError,
  parseVaultKv2LogicalPath,
  readDirectOwlCredentials,
  readOwlCredentialsFromVault,
  redactSecret,
  resolveVaultConnectorConfig,
  validateOwlEndpointUrl,
  VAULT_CONNECTOR_ID,
} from './vault-kv.js'

export * from './types.js'
export * from './config-store.js'
export * from './vault-kv.js'
export * from './owl-cli.js'
export * from './mcp-server.js'
export * from './routes.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    connectorOwl: OwlConnectorService
  }
}

export const name = '@ai-workspace-lab/dsh-connector-owl'
export const inject: string[] = []

export const Config = z.object({
  dshHome: z.string().default(''),
  owlBinary: z.string().default('owl'),
  vaultScope: z.string().default(''),
  owlWorkspace: z.string().default('hk-commercial'),
  vaultPath: z.string().default(''),
  vaultBaseUrl: z.string().default(''),
  vaultNamespace: z.string().default(''),
  vaultToken: z.string().default(''),
  owlEndpoint: z.string().default(''),
  timeoutMs: z.number().default(30_000),
  reportsDir: z.string().default('./owl-reports'),
})

interface ConnectorPackageLike {
  readonly packageName: string
  readonly connectors: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly shortDescEn: string
    readonly shortDescZh: string
    readonly category: 'cloud'
    readonly source: 'package'
    readonly authMethods: readonly ['token']
    readonly defaultEnvRef?: string
    readonly docsUrl?: string
    readonly fields: ReadonlyArray<{
      readonly key: 'baseUrl' | 'namespace' | 'envRef'
      readonly labelKey: string
      readonly placeholder?: string
      readonly required?: boolean
    }>
    readonly supportsMcp: boolean
  }>
}

interface ConnectorsRegistryLike {
  registerPackage?(pkg: ConnectorPackageLike): () => void
  updateInstanceSettings?(
    id: string,
    patch: {
      readonly enabled?: boolean
      readonly baseUrl?: string
      readonly namespace?: string
      readonly envRef?: string
    },
  ): Promise<unknown>
}

interface CredentialsRegistryLike {
  saveToken?(key: string, token: string): Promise<void>
  delete?(key: string): Promise<void>
}

interface ToolOutputBlock {
  type: string
  [key: string]: unknown
}

interface ToolDefinitionLike {
  name: string
  description?: string
  parameters?: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: Record<string, unknown>, value: unknown) => ToolOutputBlock[]
  }
  execute: (input: Record<string, unknown>, execution?: unknown) => Promise<unknown>
}

interface ToolsRegistryLike {
  register?(definition: ToolDefinitionLike): () => void
}

export interface OwlConnectorServiceDeps {
  readonly fetchFn?: typeof fetch
  readonly detectCliFn?: typeof detectOwlCli
}

const REGISTERED_DSH_TOOL_NAMES = new Set([
  'owl_sync',
  'owl_show',
  'owl_exec_readonly',
  'owl_data_show',
])

function createDefaultToolOutput() {
  return {
    schema: {},
    render: (_args: Record<string, unknown>, value: unknown): ToolOutputBlock[] => {
      if (typeof value === 'string') {
        return [{ type: 'text', text: redactSecret(value) }]
      }
      if (value === null || value === undefined) {
        return [{ type: 'text', text: '' }]
      }
      try {
        return [{ type: 'text', text: redactSecret(JSON.stringify(value, null, 2)) }]
      } catch {
        return [{ type: 'text', text: redactSecret(String(value)) }]
      }
    },
  }
}

function getContextService<T>(ctx: Context, serviceName: string): T | undefined {
  const getter = (ctx as unknown as { get?: (key: string) => unknown }).get
  if (typeof getter !== 'function') return undefined
  return getter.call(ctx, serviceName) as T | undefined
}

export class OwlConnectorService extends Service implements OwlMcpRuntime, OwlRouteService {
  private readonly pluginConfig: OwlConnectorConfig
  private readonly storePath?: string
  private persistedConfig: OwlPersistedConfig
  private readonly fetchFn?: typeof fetch
  private readonly detectCliFn: typeof detectOwlCli
  private cachedTools: OwlToolSummary[] = []
  private lastSyncedAt?: string
  private lastEndpointHost?: string

  constructor(
    ctx: Context,
    config: Partial<OwlConnectorConfig> = {},
    deps: OwlConnectorServiceDeps = {},
  ) {
    super(ctx, 'connectorOwl')
    this.pluginConfig = config
    this.fetchFn = deps.fetchFn
    this.detectCliFn = deps.detectCliFn ?? detectOwlCli

    const hasExplicitOrEnvHome = Boolean(
      config.dshHome?.trim() || process.env.DSH_HOME?.trim() || process.env.XWORKMATE_DSH_HOME?.trim(),
    )
    if (hasExplicitOrEnvHome || !process.env.VITEST) {
      this.storePath = resolveOwlConfigStorePath(config.dshHome)
      this.persistedConfig = loadPersistedOwlConfig(this.storePath)
    } else {
      this.persistedConfig = {}
    }
  }

  private getEffectiveConfig(): OwlConnectorConfig {
    return {
      ...this.pluginConfig,
      ...this.persistedConfig,
    }
  }

  private getVaultConfig() {
    const cfg = this.getEffectiveConfig()
    return {
      baseUrl: cfg.vaultBaseUrl || undefined,
      namespace: cfg.vaultNamespace || undefined,
      token: cfg.vaultToken || undefined,
      vaultPath: cfg.vaultPath || undefined,
      scope: cfg.vaultScope?.trim() ?? DEFAULT_VAULT_SCOPE,
      workspace: cfg.owlWorkspace || DEFAULT_OWL_WORKSPACE,
      fallbackEndpoint: cfg.owlEndpoint || undefined,
    }
  }

  private resolveConfiguredVaultPath(): string {
    const cfg = this.getEffectiveConfig()
    if (cfg.vaultPath?.trim()) {
      return parseVaultKv2LogicalPath(cfg.vaultPath).normalizedPath
    }
    return buildOwlVaultLogicalPath({
      scope: cfg.vaultScope,
      workspace: cfg.owlWorkspace,
    })
  }

  private async resolveOwlCredentials(
    opts: { readonly throwOnVaultError?: boolean } = {},
  ): Promise<{
    readonly source: OwlCredentialSource
    readonly directTokenConfigured: boolean
    readonly owlEndpoint?: string
    readonly credentials?: OwlVaultCredentials
    readonly warning?: string
  }> {
    const cfg = this.getEffectiveConfig()
    const vaultPath = this.resolveConfiguredVaultPath()

    const direct = await readDirectOwlCredentials({
      ctx: this.ctx,
      owlEndpoint: cfg.owlEndpoint,
      vaultPath,
    })
    if (direct.credentials) {
      this.lastEndpointHost = direct.credentials.endpointHost
      return {
        source: 'connector',
        directTokenConfigured: true,
        owlEndpoint: direct.credentials.endpoint,
        credentials: direct.credentials,
      }
    }

    const vaultConn = await resolveVaultConnectorConfig(this.ctx, this.getVaultConfig())
    let vaultWarning: string | undefined
    if (vaultConn.configured) {
      try {
        const creds = await readOwlCredentialsFromVault({
          ctx: this.ctx,
          config: this.getVaultConfig(),
          fetchFn: this.fetchFn,
          timeoutMs: cfg.timeoutMs,
        })
        this.lastEndpointHost = creds.endpointHost
        return {
          source: 'vault',
          directTokenConfigured: direct.tokenConfigured,
          owlEndpoint: creds.endpoint,
          credentials: creds,
        }
      } catch (err) {
        if (opts.throwOnVaultError) {
          throw err
        }
        vaultWarning = redactSecret(
          err instanceof Error ? err.message : String(err),
          [vaultConn.token, cfg.vaultToken],
        )
      }
    }

    const cliProfile = await detectOwlProfile({
      binaryPath: resolveOwlBinaryPath(cfg.owlBinary),
      timeoutMs: cfg.timeoutMs,
    })
    const effectiveEndpoint = direct.owlEndpoint ?? cfg.owlEndpoint?.trim()
    if (cliProfile.configured) {
      let host: string | undefined
      if (effectiveEndpoint) {
        try {
          host = validateOwlEndpointUrl(effectiveEndpoint).host
          this.lastEndpointHost = host
        } catch {
          // Endpoint optional when local profile owns config.yaml
        }
      }
      return {
        source: 'cli-profile',
        directTokenConfigured: direct.tokenConfigured,
        owlEndpoint: effectiveEndpoint,
        ...(host ? { credentials: { token: '', endpoint: effectiveEndpoint!, endpointHost: host, vaultPath } } : {}),
      }
    }

    return {
      source: 'none',
      directTokenConfigured: direct.tokenConfigured,
      owlEndpoint: effectiveEndpoint,
      warning: direct.warning ?? vaultWarning ?? vaultConn.warning ?? cliProfile.error,
    }
  }

  private async buildCatalogCliOptions() {
    const cfg = this.getEffectiveConfig()
    const [vaultConn, resolved] = await Promise.all([
      resolveVaultConnectorConfig(this.ctx, this.getVaultConfig()),
      this.resolveOwlCredentials(),
    ])
    return {
      binaryPath: resolveOwlBinaryPath(cfg.owlBinary),
      endpoint: resolved.credentials?.endpoint ?? resolved.owlEndpoint,
      token: resolved.credentials?.token || undefined,
      timeoutMs: cfg.timeoutMs,
      secretsToRedact: [resolved.credentials?.token, vaultConn.token, cfg.vaultToken],
    }
  }

  private async buildCliOptions() {
    const cfg = this.getEffectiveConfig()
    const vaultConn = await resolveVaultConnectorConfig(this.ctx, this.getVaultConfig())
    const direct = await readDirectOwlCredentials({
      ctx: this.ctx,
      owlEndpoint: cfg.owlEndpoint,
      vaultPath: this.resolveConfiguredVaultPath(),
    })

    let creds = direct.credentials
    if (!creds && vaultConn.configured) {
      try {
        creds = await readOwlCredentialsFromVault({
          ctx: this.ctx,
          config: this.getVaultConfig(),
          fetchFn: this.fetchFn,
          timeoutMs: cfg.timeoutMs,
        })
      } catch (err) {
        const cliProfile = await detectOwlProfile({
          binaryPath: resolveOwlBinaryPath(cfg.owlBinary),
          timeoutMs: cfg.timeoutMs,
        })
        if (!cliProfile.configured) {
          throw err
        }
      }
    } else if (!creds) {
      const cliProfile = await detectOwlProfile({
        binaryPath: resolveOwlBinaryPath(cfg.owlBinary),
        timeoutMs: cfg.timeoutMs,
      })
      if (cliProfile.configured && cfg.owlEndpoint?.trim()) {
        const validated = validateOwlEndpointUrl(cfg.owlEndpoint)
        this.lastEndpointHost = validated.host
        return {
          binaryPath: resolveOwlBinaryPath(cfg.owlBinary),
          endpoint: validated.endpoint,
          timeoutMs: cfg.timeoutMs,
          secretsToRedact: [vaultConn.token, cfg.vaultToken],
        }
      }
    }
    if (creds) {
      this.lastEndpointHost = creds.endpointHost
    }

    return {
      binaryPath: resolveOwlBinaryPath(cfg.owlBinary),
      endpoint: creds?.endpoint ?? (cfg.owlEndpoint?.trim() || undefined),
      token: creds?.token,
      timeoutMs: cfg.timeoutMs,
      secretsToRedact: [creds?.token, vaultConn.token, cfg.vaultToken],
    }
  }

  async detectCli(): Promise<OwlCliDetectionResult> {
    const cfg = this.getEffectiveConfig()
    return this.detectCliFn({
      binaryPath: resolveOwlBinaryPath(cfg.owlBinary),
      timeoutMs: cfg.timeoutMs,
    })
  }

  async getConfig(): Promise<OwlConfigView> {
    const cfg = this.getEffectiveConfig()
    const direct = await readDirectOwlCredentials({
      ctx: this.ctx,
      owlEndpoint: cfg.owlEndpoint,
      vaultPath: this.resolveConfiguredVaultPath(),
    })
    return {
      owlBinary: cfg.owlBinary?.trim() || 'owl',
      vaultScope: cfg.vaultScope?.trim() ?? DEFAULT_VAULT_SCOPE,
      owlWorkspace: cfg.owlWorkspace?.trim() || DEFAULT_OWL_WORKSPACE,
      vaultPath: this.resolveConfiguredVaultPath(),
      vaultBaseUrl: cfg.vaultBaseUrl?.trim() || undefined,
      vaultNamespace: cfg.vaultNamespace?.trim() || undefined,
      owlEndpoint: direct.owlEndpoint ?? (cfg.owlEndpoint?.trim() || undefined),
      timeoutMs: cfg.timeoutMs ?? 30_000,
      reportsDir: cfg.reportsDir?.trim() || './owl-reports',
      directTokenConfigured: direct.tokenConfigured,
    }
  }

  async updateConfig(input: OwlConfigUpdateInput): Promise<{
    readonly ok: true
    readonly config: OwlConfigView
    readonly status: OwlStatusResponse
  }> {
    assertNoOwlTempCode(input as unknown as Record<string, unknown>, 'Owl config request')

    const rawToken = typeof input.owlToken === 'string' ? input.owlToken.trim() : ''
    if (rawToken) {
      assertNoOwlTempCode({ [rawToken]: true }, 'OWL_TOKEN input')
      if (/^owl_temp_/i.test(rawToken)) {
        throw new OwlVaultError(
          'Storing OWL_TEMP_CODE in Owl config is strictly forbidden; exchange it for a long-term OWL_TOKEN first',
          400,
          'forbidden_owl_temp_code',
        )
      }
    }

    const sanitized = sanitizePersistedOwlConfig(input)
    this.persistedConfig = sanitized
    if (this.storePath) {
      savePersistedOwlConfig(this.storePath, sanitized)
    }

    const credentials = getContextService<CredentialsRegistryLike>(this.ctx, 'credentials')
    if (input.clearDirectToken === true) {
      await credentials?.delete?.(OWL_CREDENTIAL_KEY).catch(() => undefined)
    } else if (rawToken) {
      if (!credentials || typeof credentials.saveToken !== 'function') {
        throw new OwlVaultError(
          'DSH credentials service is unavailable to save OWL_TOKEN securely',
          503,
          'credentials_unavailable',
        )
      }
      await credentials.saveToken(OWL_CREDENTIAL_KEY, rawToken)
    }

    const connectors = getContextService<ConnectorsRegistryLike>(this.ctx, 'connectors')
    if (connectors && typeof connectors.updateInstanceSettings === 'function') {
      if (sanitized.owlEndpoint || rawToken || input.clearDirectToken) {
        await connectors
          .updateInstanceSettings(OWL_CONNECTOR_ID, {
            ...(sanitized.owlEndpoint ? { baseUrl: sanitized.owlEndpoint } : {}),
            ...(sanitized.owlWorkspace ? { namespace: sanitized.owlWorkspace } : {}),
            ...(rawToken ? { enabled: true } : {}),
          })
          .catch(() => undefined)
      }
      if (sanitized.vaultBaseUrl) {
        await connectors
          .updateInstanceSettings(VAULT_CONNECTOR_ID, {
            baseUrl: sanitized.vaultBaseUrl,
            ...(sanitized.vaultNamespace ? { namespace: sanitized.vaultNamespace } : {}),
            enabled: true,
          })
          .catch(() => undefined)
      }
    }

    const [config, status] = await Promise.all([this.getConfig(), this.getStatus()])
    return {
      ok: true,
      config,
      status,
    }
  }

  async getStatus(): Promise<OwlStatusResponse> {
    const cfg = this.getEffectiveConfig()
    const [cli, vaultConn, resolved] = await Promise.all([
      this.detectCli(),
      resolveVaultConnectorConfig(this.ctx, this.getVaultConfig()),
      this.resolveOwlCredentials(),
    ])

    const endpointHost = resolved.credentials?.endpointHost ?? this.lastEndpointHost

    return {
      owlCliDetected: cli.detected,
      owlVersion: cli.version,
      owlBinary: cfg.owlBinary?.trim() || 'owl',
      vaultConfigured: vaultConn.configured,
      vaultPath: vaultConn.vaultPath,
      vaultBaseUrl: vaultConn.baseUrl,
      credentialsReady: resolved.source !== 'none',
      credentialSource: resolved.source,
      directTokenConfigured: resolved.directTokenConfigured,
      credentialWarning: resolved.warning,
      endpointHost,
      owlEndpoint: resolved.owlEndpoint,
      reportsDir: cfg.reportsDir?.trim() || './owl-reports',
      timeoutMs: cfg.timeoutMs ?? 30_000,
      cachedToolsCount: this.cachedTools.length,
      lastSyncedAt: this.lastSyncedAt,
    }
  }

  async sync(): Promise<OwlSyncResponse> {
    const opts = await this.buildCatalogCliOptions()
    const result = await syncTools(opts)
    this.cachedTools = [...result.tools]
    this.lastSyncedAt = result.syncedAt

    return {
      ok: result.ok,
      syncedCount: result.syncedCount,
      tools: this.cachedTools,
      vaultPath: this.resolveConfiguredVaultPath(),
      endpointHost: this.lastEndpointHost,
      syncedAt: result.syncedAt,
    }
  }

  async listTools(options: { readonly category?: string } = {}) {
    const opts = await this.buildCatalogCliOptions()
    const res = await listTools({ ...opts, category: options.category })
    if (!options.category && res.tools.length > 0) {
      this.cachedTools = [...res.tools]
    }
    return res
  }

  async showTool(toolName: string) {
    const opts = await this.buildCatalogCliOptions()
    return showTool(toolName, opts)
  }

  async execReadonly(
    toolName: string,
    params: Readonly<Record<string, unknown>> = {},
  ): Promise<OwlExecResult> {
    const opts = await this.buildCliOptions()
    return execReadonly(toolName, params, opts)
  }

  async listDataFiles() {
    const opts = await this.buildCliOptions()
    return listDataFiles(opts)
  }

  async showDataFile(fileId: string) {
    const opts = await this.buildCliOptions()
    return showDataFile(fileId, opts)
  }
}

export function apply(
  ctx: Context,
  config: Partial<OwlConnectorConfig> = {},
  deps: OwlConnectorServiceDeps = {},
): void {
  const service = new OwlConnectorService(ctx, config, deps)
  const injectFn = (ctx as unknown as {
    inject?: (services: string[], cb: (c: Context) => void) => void
  }).inject

  if (typeof injectFn !== 'function') {
    return
  }

  injectFn.call(ctx, ['connectors'], (connectorCtx: Context) => {
    const connectors = getContextService<ConnectorsRegistryLike>(connectorCtx, 'connectors')
    if (!connectors || typeof connectors.registerPackage !== 'function') {
      return
    }
    const disposePkg = connectors.registerPackage({
      packageName: name,
      connectors: [
        {
          id: 'guance-owl',
          name: '观测云 Owl (Guance)',
          shortDescEn:
            'Guance Cloud Owl observability CLI & read-only DQL, logging, metrics, and APM diagnostics via Vault KV v2.',
          shortDescZh:
            '通过 Vault KV v2 凭据与本地 owl CLI 接入观测云 (Guance) 只读诊断、DQL 查询、日志、指标与 APM 链路分析。',
          category: 'cloud',
          source: 'package',
          authMethods: ['token'],
          defaultEnvRef: 'OWL_TOKEN',
          docsUrl: 'https://docs.guance.com/',
          fields: [
            { key: 'baseUrl', labelKey: 'fieldBaseUrl', placeholder: 'https://openapi.guance.com' },
            { key: 'namespace', labelKey: 'fieldNamespace', placeholder: 'default' },
            { key: 'envRef', labelKey: 'fieldEnvRef', placeholder: 'OWL_TOKEN' },
          ],
          supportsMcp: true,
        },
      ],
    })
    connectorCtx.effect(() => disposePkg, 'dsh-connector-owl: connectors')
  })

  injectFn.call(ctx, ['tools'], (toolsCtx: Context) => {
    const registry = getContextService<ToolsRegistryLike>(toolsCtx, 'tools')
    if (!registry || typeof registry.register !== 'function') {
      return
    }
    const disposers: Array<() => void> = []
    for (const spec of OWL_MCP_TOOLS) {
      if (!REGISTERED_DSH_TOOL_NAMES.has(spec.name)) continue
      const dispose = registry.register({
        name: spec.name,
        description: spec.description,
        parameters: spec.inputSchema,
        output: createDefaultToolOutput(),
        execute: async (input) => callOwlMcpTool(service, spec.name, input),
      })
      disposers.push(dispose)
    }
    toolsCtx.effect(
      () => () => {
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {
            // Best-effort tool cleanup
          }
        }
      },
      'dsh-connector-owl: tools',
    )
  })

  injectFn.call(ctx, ['webServer'], (serverCtx: Context) => {
    const dispose = applyOwlConnectorRoutes(serverCtx, service)
    serverCtx.effect(() => dispose, 'dsh-connector-owl: webServer')
  })
}
