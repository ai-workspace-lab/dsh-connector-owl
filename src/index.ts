import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { callOwlMcpTool, OWL_MCP_TOOLS, type OwlMcpRuntime } from './mcp-server.js'
import {
  detectOwlCli,
  execReadonly,
  listDataFiles,
  listTools,
  showDataFile,
  showTool,
  syncTools,
} from './owl-cli.js'
import { applyOwlConnectorRoutes, type OwlRouteService } from './routes.js'
import type {
  OwlCliDetectionResult,
  OwlConnectorConfig,
  OwlExecResult,
  OwlStatusResponse,
  OwlSyncResponse,
  OwlToolSummary,
  OwlVaultCredentials,
} from './types.js'
import {
  buildOwlVaultLogicalPath,
  parseVaultKv2LogicalPath,
  readOwlCredentialsFromVault,
  redactSecret,
  resolveVaultConnectorConfig,
} from './vault-kv.js'

export * from './types.js'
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
  owlBinary: z.string().default('owl'),
  vaultScope: z.string().default(''),
  owlWorkspace: z.string().default('hk-commercial'),
  vaultPath: z.string().default(''),
  vaultBaseUrl: z.string().default(''),
  vaultNamespace: z.string().default(''),
  vaultToken: z.string().default(''),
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
  }

  private getVaultConfig() {
    return {
      baseUrl: this.pluginConfig.vaultBaseUrl || undefined,
      namespace: this.pluginConfig.vaultNamespace || undefined,
      token: this.pluginConfig.vaultToken || undefined,
      vaultPath: this.pluginConfig.vaultPath || undefined,
      scope: this.pluginConfig.vaultScope?.trim() ?? '',
      workspace: this.pluginConfig.owlWorkspace || undefined,
    }
  }

  private resolveConfiguredVaultPath(): string {
    if (this.pluginConfig.vaultPath?.trim()) {
      return parseVaultKv2LogicalPath(this.pluginConfig.vaultPath).normalizedPath
    }
    return buildOwlVaultLogicalPath({
      scope: this.pluginConfig.vaultScope,
      workspace: this.pluginConfig.owlWorkspace,
    })
  }

  private async resolveOptionalOwlCredentials(): Promise<OwlVaultCredentials | undefined> {
    const conn = await resolveVaultConnectorConfig(this.ctx, this.getVaultConfig())
    if (!conn.configured) {
      return undefined
    }
    const creds = await readOwlCredentialsFromVault({
      ctx: this.ctx,
      config: this.getVaultConfig(),
      fetchFn: this.fetchFn,
      timeoutMs: this.pluginConfig.timeoutMs,
    })
    this.lastEndpointHost = creds.endpointHost
    return creds
  }

  private async buildCliOptions() {
    const conn = await resolveVaultConnectorConfig(this.ctx, this.getVaultConfig())
    const creds = conn.configured
      ? await readOwlCredentialsFromVault({
          ctx: this.ctx,
          config: this.getVaultConfig(),
          fetchFn: this.fetchFn,
          timeoutMs: this.pluginConfig.timeoutMs,
        })
      : undefined
    if (creds) {
      this.lastEndpointHost = creds.endpointHost
    }
    return {
      binaryPath: this.pluginConfig.owlBinary || 'owl',
      endpoint: creds?.endpoint,
      token: creds?.token,
      timeoutMs: this.pluginConfig.timeoutMs,
      secretsToRedact: [creds?.token, conn.token, this.pluginConfig.vaultToken],
    }
  }

  async detectCli(): Promise<OwlCliDetectionResult> {
    return this.detectCliFn({
      binaryPath: this.pluginConfig.owlBinary || 'owl',
      timeoutMs: this.pluginConfig.timeoutMs,
    })
  }

  async getStatus(): Promise<OwlStatusResponse> {
    const [cli, vaultConn] = await Promise.all([
      this.detectCli(),
      resolveVaultConnectorConfig(this.ctx, this.getVaultConfig()),
    ])

    let endpointHost = this.lastEndpointHost
    if (!endpointHost && vaultConn.configured) {
      try {
        const creds = await this.resolveOptionalOwlCredentials()
        endpointHost = creds?.endpointHost
      } catch {
        // Status endpoint stays resilient if Vault is momentarily unreachable
      }
    }

    return {
      owlCliDetected: cli.detected,
      owlVersion: cli.version,
      vaultConfigured: vaultConn.configured,
      vaultPath: vaultConn.vaultPath,
      endpointHost,
      cachedToolsCount: this.cachedTools.length,
      lastSyncedAt: this.lastSyncedAt,
    }
  }

  async sync(): Promise<OwlSyncResponse> {
    const opts = await this.buildCliOptions()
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
    const opts = await this.buildCliOptions()
    const res = await listTools({ ...opts, category: options.category })
    if (!options.category && res.tools.length > 0) {
      this.cachedTools = [...res.tools]
    }
    return res
  }

  async showTool(toolName: string) {
    const opts = await this.buildCliOptions()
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
