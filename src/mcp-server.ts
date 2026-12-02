import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import {
  detectOwlCli,
  execReadonly,
  listDataFiles,
  listTools,
  OwlCliError,
  showDataFile,
  showTool,
  syncTools,
} from './owl-cli.js'
import type {
  McpJsonRpcRequest,
  McpJsonRpcResponse,
  OwlConnectorConfig,
  OwlExecResult,
  OwlSyncResult,
  OwlToolSummary,
} from './types.js'
import {
  assertNoOwlTempCode,
  OwlVaultError,
  readOwlCredentialsFromVault,
  redactSecret,
  validateOwlEndpointUrl,
} from './vault-kv.js'

export interface OwlMcpRuntime {
  sync(): Promise<OwlSyncResult | { readonly ok: boolean; readonly syncedCount: number; readonly tools: readonly OwlToolSummary[]; readonly syncedAt: string }>
  listTools(options?: { readonly category?: string }): Promise<{ readonly tools: readonly OwlToolSummary[]; readonly rawOutput?: string }>
  showTool(toolName: string): Promise<{ readonly toolName: string; readonly schema: unknown; readonly rawOutput?: string }>
  execReadonly(toolName: string, params?: Readonly<Record<string, unknown>>): Promise<OwlExecResult>
  listDataFiles(): Promise<{ readonly files: unknown; readonly rawOutput?: string }>
  showDataFile(fileId: string): Promise<{ readonly fileId: string; readonly data: unknown; readonly rawOutput?: string }>
}

export interface McpToolSpec {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

export const OWL_MCP_TOOLS: readonly McpToolSpec[] = [
  {
    name: 'owl_sync',
    description: 'Sync available Guance Owl tools and catalog metadata via `owl sync`.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'owl_list',
    description: 'List Guance Owl CLI tools, optionally filtered by category.',
    inputSchema: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          description: 'Optional Owl tool category filter (e.g. logging, metric, apm, data).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'owl_show',
    description: 'Show schema and parameter documentation for a specific Guance Owl tool.',
    inputSchema: {
      type: 'object',
      properties: {
        toolName: {
          type: 'string',
          description: 'Owl tool name, e.g. owl.data.query or owl.logging.list.',
        },
      },
      required: ['toolName'],
      additionalProperties: false,
    },
  },
  {
    name: 'owl_exec_readonly',
    description:
      'Execute an allowlisted read-only Guance Owl tool with owl-diagnostics DQL and 7-day 13-digit ms timestamp validation.',
    inputSchema: {
      type: 'object',
      properties: {
        toolName: {
          type: 'string',
          description: 'Read-only allowlisted Owl tool name (e.g. owl.data.query, owl.logging.list).',
        },
        params: {
          type: 'object',
          description: 'JSON parameter object passed via --params to `owl exec`.',
          additionalProperties: true,
        },
      },
      required: ['toolName'],
      additionalProperties: false,
    },
  },
  {
    name: 'owl_data_show',
    description: 'List Owl saved data files or inspect a specific data file by fileId.',
    inputSchema: {
      type: 'object',
      properties: {
        fileId: {
          type: 'string',
          description: 'Optional data file ID. When omitted, lists available Owl data files.',
        },
      },
      additionalProperties: false,
    },
  },
]

export function createStandaloneOwlMcpRuntime(config: OwlConnectorConfig = {}): OwlMcpRuntime {
  const resolveCredentials = async () => {
    const baseUrl = config.vaultBaseUrl ?? process.env.VAULT_ADDR
    const token = config.vaultToken ?? process.env.VAULT_TOKEN
    const namespace = config.vaultNamespace ?? process.env.VAULT_NAMESPACE

    if (baseUrl && token) {
      return readOwlCredentialsFromVault({
        config: {
          baseUrl,
          token,
          namespace,
          vaultPath: config.vaultPath,
          scope: config.vaultScope,
          workspace: config.owlWorkspace,
        },
        timeoutMs: config.timeoutMs,
      })
    }

    assertNoOwlTempCode(process.env, 'process environment')
    const envEndpoint = process.env.OWL_REGISTRY_ENDPOINT?.trim()
    const envToken = process.env.OWL_TOKEN?.trim()
    if (envEndpoint && envToken) {
      const { endpoint, host } = validateOwlEndpointUrl(envEndpoint)
      return {
        token: envToken,
        endpoint,
        endpointHost: host,
        vaultPath: config.vaultPath || 'env',
        namespace,
      }
    }

    return undefined
  }

  const runOpts = async () => {
    const creds = await resolveCredentials()
    return {
      binaryPath: config.owlBinary,
      endpoint: creds?.endpoint,
      token: creds?.token,
      timeoutMs: config.timeoutMs,
      secretsToRedact: [creds?.token, config.vaultToken, process.env.VAULT_TOKEN, process.env.OWL_TOKEN],
    }
  }

  return {
    async sync() {
      return syncTools(await runOpts())
    },
    async listTools(options) {
      return listTools({ ...(await runOpts()), category: options?.category })
    },
    async showTool(toolName) {
      return showTool(toolName, await runOpts())
    },
    async execReadonly(toolName, params) {
      return execReadonly(toolName, params, await runOpts())
    },
    async listDataFiles() {
      return listDataFiles(await runOpts())
    },
    async showDataFile(fileId) {
      return showDataFile(fileId, await runOpts())
    },
  }
}

function makeSuccess(id: string | number | null, result: unknown): McpJsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    result,
  }
}

function makeError(
  id: string | number | null,
  code: number,
  message: string,
): McpJsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message },
  }
}

function formatToolText(value: unknown): string {
  if (typeof value === 'string') return value
  return JSON.stringify(value, null, 2)
}

export async function callOwlMcpTool(
  runtime: OwlMcpRuntime,
  name: string,
  args: Readonly<Record<string, unknown>> = {},
): Promise<unknown> {
  switch (name) {
    case 'owl_sync':
      return runtime.sync()
    case 'owl_list': {
      const category = typeof args.category === 'string' ? args.category : undefined
      return runtime.listTools(category ? { category } : {})
    }
    case 'owl_show': {
      const toolName = typeof args.toolName === 'string' ? args.toolName : ''
      if (!toolName.trim()) {
        throw new OwlCliError('toolName is required', 400, 'invalid_params')
      }
      return runtime.showTool(toolName)
    }
    case 'owl_exec_readonly': {
      const toolName = typeof args.toolName === 'string' ? args.toolName : ''
      if (!toolName.trim()) {
        throw new OwlCliError('toolName is required', 400, 'invalid_params')
      }
      const params =
        args.params && typeof args.params === 'object' && !Array.isArray(args.params)
          ? (args.params as Record<string, unknown>)
          : {}
      return runtime.execReadonly(toolName, params)
    }
    case 'owl_data_show': {
      const fileId = typeof args.fileId === 'string' ? args.fileId.trim() : ''
      if (fileId) {
        return runtime.showDataFile(fileId)
      }
      return runtime.listDataFiles()
    }
    default:
      throw new OwlCliError(`Unknown MCP tool: ${name}`, 404, 'unknown_tool')
  }
}

export async function handleMcpJsonRpc(
  request: McpJsonRpcRequest,
  runtime: OwlMcpRuntime,
): Promise<McpJsonRpcResponse | null> {
  if (!request || typeof request !== 'object' || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return makeError(null, -32600, 'Invalid Request')
  }

  const hasId = request.id !== undefined
  const id = request.id ?? null

  if (request.method === 'notifications/initialized' || request.method.startsWith('notifications/')) {
    return null
  }

  if (request.method === 'initialize') {
    if (!hasId) return null
    return makeSuccess(id, {
      protocolVersion: '2025-03-26',
      capabilities: {
        tools: {},
      },
      serverInfo: {
        name: 'dsh-connector-owl',
        version: '0.1.0',
      },
    })
  }

  if (request.method === 'ping') {
    return hasId ? makeSuccess(id, {}) : null
  }

  if (request.method === 'tools/list') {
    if (!hasId) return null
    return makeSuccess(id, {
      tools: OWL_MCP_TOOLS,
    })
  }

  if (request.method === 'tools/call') {
    if (!hasId) return null
    const params = request.params ?? {}
    const toolName = typeof params.name === 'string' ? params.name : ''
    if (!toolName || !OWL_MCP_TOOLS.some((t) => t.name === toolName)) {
      return makeError(id, -32602, `Unknown tool: ${toolName}`)
    }
    const rawArgs = params.arguments
    const args =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {}

    try {
      const output = await callOwlMcpTool(runtime, toolName, args)
      const text = redactSecret(formatToolText(output))
      return makeSuccess(id, {
        content: [{ type: 'text', text }],
        structuredContent: output,
        isError: false,
      })
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error)
      const message = redactSecret(rawMessage)
      const errorCode =
        error instanceof OwlCliError || error instanceof OwlVaultError ? error.code : 'owl_mcp_error'
      return makeSuccess(id, {
        content: [{ type: 'text', text: `[${errorCode}] ${message}` }],
        isError: true,
      })
    }
  }

  if (!hasId) return null
  return makeError(id, -32601, `Method not found: ${request.method}`)
}

export function createOwlMcpHandler(runtime: OwlMcpRuntime) {
  return (request: McpJsonRpcRequest) => handleMcpJsonRpc(request, runtime)
}

export interface StdioMcpServerHandle {
  readonly close: () => void
  readonly closed: Promise<void>
}

/**
 * Starts a newline-delimited JSON-RPC 2.0 MCP server over stdio (stdin/stdout)
 * so local Gemini / Codex CLIs can attach to Owl directly.
 */
export function startStdioMcpServer(options: {
  readonly runtime?: OwlMcpRuntime
  readonly config?: OwlConnectorConfig
  readonly input?: Readable
  readonly output?: Writable
} = {}): StdioMcpServerHandle {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const runtime = options.runtime ?? createStandaloneOwlMcpRuntime(options.config)

  const rl = createInterface({
    input,
    crlfDelay: Infinity,
  })

  const writeResponse = (response: McpJsonRpcResponse) => {
    output.write(`${JSON.stringify(response)}\n`)
  }

  let pending = Promise.resolve()

  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return

    pending = pending.then(async () => {
      let req: McpJsonRpcRequest
      try {
        req = JSON.parse(trimmed) as McpJsonRpcRequest
      } catch {
        writeResponse(makeError(null, -32700, 'Parse error'))
        return
      }

      const res = await handleMcpJsonRpc(req, runtime)
      if (res !== null) {
        writeResponse(res)
      }
    })
  })

  const closed = new Promise<void>((resolve) => {
    rl.once('close', () => {
      void pending.finally(() => resolve())
    })
  })

  return {
    close: () => {
      rl.close()
    },
    closed,
  }
}

export { detectOwlCli }
