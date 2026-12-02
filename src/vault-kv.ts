import type { Context } from '@deepseek-ai/cordis'
import type {
  OwlVaultConfig,
  OwlVaultCredentials,
  ResolvedVaultConnection,
} from './types.js'

export class OwlVaultError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(message: string, statusCode = 400, code = 'owl_vault_error') {
    super(message)
    this.name = 'OwlVaultError'
    this.statusCode = statusCode
    this.code = code
  }
}

interface ConnectorsServiceLike {
  getInstanceSettings?(id: string): {
    readonly enabled?: boolean
    readonly baseUrl?: string
    readonly namespace?: string
    readonly envRef?: string
    readonly authMethod?: string
  } | undefined
}

interface CredentialRecordLike {
  readonly kind?: string
  readonly key?: string
  readonly env?: Readonly<Record<string, string>>
  readonly payload?: {
    readonly accessToken?: string
    readonly tokenType?: string
    readonly accountLabel?: string
  }
}

interface CredentialsServiceLike {
  readRecord?(key: string): Promise<CredentialRecordLike | undefined>
  resolve?(ref: string): Promise<{ readonly value?: string; readonly source?: string } | undefined>
}

export const VAULT_CONNECTOR_ID = 'vault-server'
export const VAULT_CREDENTIAL_KEY = 'connectors/vault-server'
export const OWL_CONNECTOR_ID = 'guance-owl'
export const OWL_CREDENTIAL_KEY = 'connectors/guance-owl'
export const DEFAULT_VAULT_SCOPE = ''
export const DEFAULT_OWL_WORKSPACE = 'hk-commercial'
export const OWL_VAULT_SUBPATH = 'observability/datakit'
const ENV_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/

/**
 * Scrubs any known secret values (minimum length 4) and common token header assignments from text.
 */
export function redactSecret(
  message: string,
  secret?: string | readonly (string | undefined)[],
): string {
  let out = message
  const secrets = Array.isArray(secret) ? secret : [secret]
  for (const item of secrets) {
    if (typeof item === 'string' && item.length >= 4) {
      out = out.split(item).join('***')
    }
  }
  out = out.replace(
    /\b(OWL_API_KEY|OWL_TOKEN|OWL_TEMP_CODE|X-Vault-Token|VAULT_TOKEN|DATAWAY_TOKEN|OTEL_TOKEN|DF_API_KEY)\s*([=:])\s*([^\s"',;]+)/gi,
    '$1$2***',
  )
  out = out.replace(/\btkn_[A-Za-z0-9]{8,}\b/g, '***')
  return out
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return (
    lower === '127.0.0.1' ||
    lower === 'localhost' ||
    lower === '::1' ||
    lower === '[::1]'
  )
}

/**
 * Enforces HTTPS for Vault URLs; http:// is permitted only for local loopback hosts in tests/local dev.
 */
export function validateVaultBaseUrl(rawUrl: string): string {
  const candidate = rawUrl.trim()
  if (!candidate) {
    throw new OwlVaultError('Vault baseUrl is required', 400, 'missing_vault_url')
  }
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new OwlVaultError(`Invalid Vault baseUrl: ${candidate}`, 400, 'invalid_vault_url')
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname))) {
    throw new OwlVaultError(
      'Vault baseUrl must use HTTPS (http is permitted only for 127.0.0.1 / localhost)',
      400,
      'insecure_vault_url',
    )
  }
  return parsed.toString().replace(/\/+$/, '')
}

/**
 * Validates Owl registry endpoint URL (HTTPS required, loopback HTTP permitted for local testing).
 */
export function validateOwlEndpointUrl(rawUrl: string): { endpoint: string; host: string } {
  const candidate = rawUrl.trim()
  if (!candidate) {
    throw new OwlVaultError('Owl endpoint (OWL_REGISTRY_ENDPOINT) is required', 400, 'missing_owl_endpoint')
  }
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new OwlVaultError(`Invalid Owl endpoint URL: ${candidate}`, 400, 'invalid_owl_endpoint')
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname))) {
    throw new OwlVaultError(
      'Owl registry endpoint must use HTTPS (http is permitted only for 127.0.0.1 / localhost)',
      400,
      'insecure_owl_endpoint',
    )
  }
  return {
    endpoint: parsed.toString().replace(/\/+$/, ''),
    host: parsed.host,
  }
}

/**
 * Rejects any payload or cache structure attempting to store OWL_TEMP_CODE.
 */
export function assertNoOwlTempCode(
  payload: Readonly<Record<string, unknown>>,
  contextLabel = 'Vault/cache payload',
): void {
  for (const key of Object.keys(payload)) {
    const normalized = key.trim().toLowerCase()
    if (
      normalized === 'owl_temp_code' ||
      normalized === 'temp_code' ||
      normalized === 'tempcode'
    ) {
      throw new OwlVaultError(
        `Storing OWL_TEMP_CODE in ${contextLabel} is strictly forbidden`,
        400,
        'forbidden_owl_temp_code',
      )
    }
  }
}

function sanitizePathSegment(value: string, label: string): string {
  const trimmed = value.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..' || !SEGMENT_PATTERN.test(trimmed)) {
    throw new OwlVaultError(`Invalid ${label} segment: ${value}`, 400, 'invalid_vault_path')
  }
  return trimmed
}

/**
 * Builds the canonical Vault KV v2 logical path:
 * kv/observability/datakit/<workspace> (or kv/<scope>/observability/datakit/<workspace> when scope is non-empty)
 */
export function buildOwlVaultLogicalPath(options: {
  readonly scope?: string
  readonly workspace?: string
} = {}): string {
  const rawScope = options.scope !== undefined ? options.scope.trim() : DEFAULT_VAULT_SCOPE
  const scope = rawScope ? sanitizePathSegment(rawScope, 'vault scope') : ''
  const workspace = sanitizePathSegment(options.workspace || DEFAULT_OWL_WORKSPACE, 'owl workspace')
  return scope
    ? `kv/${scope}/${OWL_VAULT_SUBPATH}/${workspace}`
    : `kv/${OWL_VAULT_SUBPATH}/${workspace}`
}

/**
 * Parses a Vault KV v2 logical path into `<mount>` and `<subpath>`.
 */
export function parseVaultKv2LogicalPath(logicalPath: string): {
  readonly mount: string
  readonly subpath: string
  readonly normalizedPath: string
} {
  const cleaned = logicalPath.trim().replace(/^\/+|\/+$/g, '')
  if (!cleaned) {
    throw new OwlVaultError('Vault logical path is required', 400, 'invalid_vault_path')
  }
  const parts = cleaned.split('/').filter(Boolean)
  if (parts.length < 2 || parts.some((p) => p === '.' || p === '..')) {
    throw new OwlVaultError(`Invalid Vault KV v2 logical path: ${logicalPath}`, 400, 'invalid_vault_path')
  }
  const [mount, ...rest] = parts
  return {
    mount,
    subpath: rest.join('/'),
    normalizedPath: parts.join('/'),
  }
}

/**
 * Maps a Vault KV v2 logical path (`kv/<scope>/...`) to the HTTP API read URL
 * `<baseUrl>/v1/<mount>/data/<subpath>`.
 */
export function buildVaultKv2ReadUrl(baseUrl: string, logicalPath: string): string {
  const normalizedBase = validateVaultBaseUrl(baseUrl)
  const { mount, subpath } = parseVaultKv2LogicalPath(logicalPath)
  const encodedSubpath = subpath.split('/').map((s) => encodeURIComponent(s)).join('/')
  return `${normalizedBase}/v1/${encodeURIComponent(mount)}/data/${encodedSubpath}`
}

function getContextService<T>(ctx: Context | undefined, name: string): T | undefined {
  if (!ctx) return undefined
  const getter = (ctx as unknown as { get?: (key: string) => unknown }).get
  if (typeof getter !== 'function') return undefined
  return getter.call(ctx, name) as T | undefined
}

/**
 * Resolves Vault connection metadata & token from optional DSH `connectors` + `credentials`
 * services, or explicit config overrides (for tests / standalone invocations).
 */
export async function resolveVaultConnectorConfig(
  ctx?: Context,
  explicit: OwlVaultConfig = {},
): Promise<ResolvedVaultConnection> {
  const vaultPath = explicit.vaultPath?.trim()
    ? parseVaultKv2LogicalPath(explicit.vaultPath).normalizedPath
    : buildOwlVaultLogicalPath({
        scope: explicit.scope,
        workspace: explicit.workspace,
      })

  const connectors = getContextService<ConnectorsServiceLike>(ctx, 'connectors')
  const credentials = getContextService<CredentialsServiceLike>(ctx, 'credentials')

  const instanceSettings = connectors?.getInstanceSettings?.(VAULT_CONNECTOR_ID)
  const rawBaseUrl = explicit.baseUrl?.trim() || instanceSettings?.baseUrl?.trim()
  const namespace = explicit.namespace?.trim() || instanceSettings?.namespace?.trim() || undefined

  let baseUrl: string | undefined
  let warning: string | undefined
  if (rawBaseUrl) {
    try {
      baseUrl = validateVaultBaseUrl(rawBaseUrl)
    } catch (err) {
      warning = err instanceof Error ? err.message : String(err)
    }
  }

  let token = explicit.token?.trim() || undefined
  let authSource = token ? 'explicit' : undefined

  if (!token && credentials && typeof credentials.readRecord === 'function') {
    const record = await credentials.readRecord(VAULT_CREDENTIAL_KEY).catch(() => undefined)
    if (record?.kind === 'api-key' && record.key?.trim()) {
      token = record.key.trim()
      authSource = 'dsh-credentials:api-key'
    } else if (record?.kind === 'grant' && record.payload?.accessToken?.trim()) {
      token = record.payload.accessToken.trim()
      authSource = 'dsh-credentials:grant'
    }
  }

  if (!token && credentials && typeof credentials.resolve === 'function') {
    const envRef = instanceSettings?.envRef?.trim() || 'VAULT_TOKEN'
    if (ENV_REF_PATTERN.test(envRef)) {
      const resolved = await credentials.resolve(envRef).catch(() => undefined)
      if (resolved?.value?.trim()) {
        token = resolved.value.trim()
        authSource = `dsh-credentials:env:${envRef}`
      }
    }
  }

  return {
    configured: Boolean(baseUrl && token && !warning),
    baseUrl,
    namespace,
    token,
    vaultPath,
    authSource,
    warning,
  }
}

function readStringField(
  data: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = data[key]
    if (typeof val === 'string' && val.trim() !== '') {
      return val.trim()
    }
  }
  return undefined
}

/**
 * Reads direct Guance Owl connector credentials (`connectors/guance-owl` + endpoint).
 * Returns credential readiness and any safe non-secret diagnostic warning.
 */
export async function readDirectOwlCredentials(options: {
  readonly ctx?: Context
  readonly owlEndpoint?: string
  readonly vaultPath?: string
} = {}): Promise<{
  readonly tokenConfigured: boolean
  readonly owlEndpoint?: string
  readonly credentials?: OwlVaultCredentials
  readonly warning?: string
}> {
  const connectors = getContextService<ConnectorsServiceLike>(options.ctx, 'connectors')
  const credentials = getContextService<CredentialsServiceLike>(options.ctx, 'credentials')
  const guanceSettings = connectors?.getInstanceSettings?.(OWL_CONNECTOR_ID)

  let token: string | undefined
  if (credentials && typeof credentials.readRecord === 'function') {
    const record = await credentials.readRecord(OWL_CREDENTIAL_KEY).catch(() => undefined)
    if (record?.kind === 'api-key' && record.key?.trim()) {
      token = record.key.trim()
    } else if (record?.kind === 'grant' && record.payload?.accessToken?.trim()) {
      token = record.payload.accessToken.trim()
    }
  }

  if (!token && credentials && typeof credentials.resolve === 'function') {
    const envRef = guanceSettings?.envRef?.trim() || 'OWL_TOKEN'
    if (ENV_REF_PATTERN.test(envRef)) {
      const resolved = await credentials.resolve(envRef).catch(() => undefined)
      if (resolved?.value?.trim()) {
        token = resolved.value.trim()
      }
    }
  }

  const rawEndpoint = options.owlEndpoint?.trim() || guanceSettings?.baseUrl?.trim()
  if (!rawEndpoint) {
    return {
      tokenConfigured: Boolean(token),
      warning: token ? '已配置直连 OWL_TOKEN，请补充观测云 Owl Endpoint' : undefined,
    }
  }

  let validated: { endpoint: string; host: string }
  try {
    validated = validateOwlEndpointUrl(rawEndpoint)
  } catch (err) {
    return {
      tokenConfigured: Boolean(token),
      warning: err instanceof Error ? err.message : String(err),
    }
  }

  if (!token) {
    return {
      tokenConfigured: false,
      owlEndpoint: validated.endpoint,
    }
  }

  return {
    tokenConfigured: true,
    owlEndpoint: validated.endpoint,
    credentials: {
      token,
      endpoint: validated.endpoint,
      endpointHost: validated.host,
      vaultPath: options.vaultPath || buildOwlVaultLogicalPath(),
      namespace: guanceSettings?.namespace?.trim() || undefined,
    },
  }
}

/**
 * Fetches Owl runtime credentials (`OWL_TOKEN`, `OWL_REGISTRY_ENDPOINT`) from Vault KV v2.
 */
export async function readOwlCredentialsFromVault(options: {
  readonly ctx?: Context
  readonly config?: OwlVaultConfig & { readonly fallbackEndpoint?: string }
  readonly fetchFn?: typeof fetch
  readonly timeoutMs?: number
} = {}): Promise<OwlVaultCredentials> {
  const conn = await resolveVaultConnectorConfig(options.ctx, options.config)
  if (conn.warning) {
    throw new OwlVaultError(conn.warning, 400, 'insecure_vault_url')
  }
  if (!conn.baseUrl || !conn.token) {
    throw new OwlVaultError(
      'Vault Server connector is not configured (missing baseUrl or token)',
      400,
      'vault_not_configured',
    )
  }

  const readUrl = buildVaultKv2ReadUrl(conn.baseUrl, conn.vaultPath)
  const fetchFn = options.fetchFn ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000)
  timer.unref?.()

  try {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'X-Vault-Token': conn.token,
    }
    if (conn.namespace) {
      headers['X-Vault-Namespace'] = conn.namespace
    }

    const res = await fetchFn(readUrl, {
      method: 'GET',
      headers,
      signal: controller.signal,
    })

    if (!res.ok) {
      const bodyText = redactSecret(await res.text().catch(() => ''), conn.token)
      throw new OwlVaultError(
        `Vault KV v2 read failed (HTTP ${res.status})${bodyText ? `: ${bodyText.slice(0, 200)}` : ''}`,
        res.status === 404 ? 404 : 502,
        'vault_read_failed',
      )
    }

    const json = (await res.json()) as {
      data?: { data?: Record<string, unknown> }
    }
    const secretData = json?.data?.data
    if (!secretData || typeof secretData !== 'object') {
      throw new OwlVaultError(
        `Vault KV v2 response at ${conn.vaultPath} contained no secret data`,
        404,
        'vault_secret_empty',
      )
    }

    assertNoOwlTempCode(secretData, `Vault KV v2 (${conn.vaultPath})`)

    const owlToken = readStringField(secretData, [
      'OWL_API_KEY',
      'owl_api_key',
      'OWL_TOKEN',
      'owl_token',
      'token',
      'DF_API_KEY',
      'df_api_key',
    ])
    if (!owlToken) {
      throw new OwlVaultError(
        `Vault secret at ${conn.vaultPath} is missing OWL_TOKEN`,
        400,
        'missing_owl_token',
      )
    }

    const rawEndpoint =
      readStringField(secretData, [
        'OWL_REGISTRY_ENDPOINT',
        'owl_registry_endpoint',
        'endpoint',
        'registry_endpoint',
      ]) ?? options.config?.fallbackEndpoint?.trim()
    if (!rawEndpoint) {
      throw new OwlVaultError(
        `Vault secret at ${conn.vaultPath} is missing OWL_REGISTRY_ENDPOINT`,
        400,
        'missing_owl_endpoint',
      )
    }

    const { endpoint, host } = validateOwlEndpointUrl(rawEndpoint)

    return {
      token: owlToken,
      endpoint,
      endpointHost: host,
      vaultPath: conn.vaultPath,
      namespace: conn.namespace,
    }
  } catch (error) {
    if (error instanceof OwlVaultError) {
      throw new OwlVaultError(
        redactSecret(error.message, conn.token),
        error.statusCode,
        error.code,
      )
    }
    const rawMsg = error instanceof Error ? error.message : String(error)
    throw new OwlVaultError(
      `Vault KV v2 request error: ${redactSecret(rawMsg, conn.token)}`,
      502,
      'vault_request_error',
    )
  } finally {
    clearTimeout(timer)
  }
}
