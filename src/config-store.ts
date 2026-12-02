import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { OwlConfigUpdateInput, OwlPersistedConfig } from './types.js'
import {
  buildOwlVaultLogicalPath,
  OwlVaultError,
  parseVaultKv2LogicalPath,
  validateOwlEndpointUrl,
  validateVaultBaseUrl,
} from './vault-kv.js'

const PERSISTED_KEYS = [
  'owlBinary',
  'vaultScope',
  'owlWorkspace',
  'vaultPath',
  'vaultBaseUrl',
  'vaultNamespace',
  'owlEndpoint',
  'timeoutMs',
  'reportsDir',
] as const

/**
 * Resolves the active DSH home directory, honoring explicit config or env overrides.
 */
export function resolveDshHomeDir(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate = explicit?.trim() || env.DSH_HOME?.trim() || env.XWORKMATE_DSH_HOME?.trim()
  if (candidate) {
    return candidate
  }
  return path.join(os.homedir(), '.dsh')
}

export function resolveOwlConfigStorePath(explicitDshHome?: string): string {
  return path.join(resolveDshHomeDir(explicitDshHome), 'storages', 'connector-owl.json')
}

function sanitizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function sanitizeTimeoutMs(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num) || num < 1000 || num > 300_000) {
    throw new OwlVaultError(
      'timeoutMs must be between 1000 and 300000 milliseconds',
      400,
      'invalid_timeout_ms',
    )
  }
  return Math.round(num)
}

/**
 * Validates and strips any unknown or secret-bearing fields before persisting config on disk.
 */
export function sanitizePersistedOwlConfig(
  input: OwlConfigUpdateInput | Record<string, unknown>,
): OwlPersistedConfig {
  const next: Record<string, unknown> = {}

  const owlBinary = sanitizeOptionalString(input.owlBinary)
  if (owlBinary) next.owlBinary = owlBinary

  if (typeof input.vaultScope === 'string') {
    const scope = input.vaultScope.trim()
    if (scope) {
      buildOwlVaultLogicalPath({ scope })
      next.vaultScope = scope
    }
  }

  const owlWorkspace = sanitizeOptionalString(input.owlWorkspace)
  if (owlWorkspace) {
    buildOwlVaultLogicalPath({ workspace: owlWorkspace })
    next.owlWorkspace = owlWorkspace
  }

  const vaultPath = sanitizeOptionalString(input.vaultPath)
  if (vaultPath) {
    next.vaultPath = parseVaultKv2LogicalPath(vaultPath).normalizedPath
  }

  const vaultBaseUrl = sanitizeOptionalString(input.vaultBaseUrl)
  if (vaultBaseUrl) {
    next.vaultBaseUrl = validateVaultBaseUrl(vaultBaseUrl)
  }

  const vaultNamespace = sanitizeOptionalString(input.vaultNamespace)
  if (vaultNamespace) next.vaultNamespace = vaultNamespace

  const owlEndpoint = sanitizeOptionalString(input.owlEndpoint)
  if (owlEndpoint) {
    next.owlEndpoint = validateOwlEndpointUrl(owlEndpoint).endpoint
  }

  const timeoutMs = sanitizeTimeoutMs(input.timeoutMs)
  if (timeoutMs !== undefined) next.timeoutMs = timeoutMs

  const reportsDir = sanitizeOptionalString(input.reportsDir)
  if (reportsDir) next.reportsDir = reportsDir

  return next as OwlPersistedConfig
}

/**
 * Loads non-secret Owl connector configuration from `$DSH_HOME/storages/connector-owl.json`.
 */
export function loadPersistedOwlConfig(storePath: string): OwlPersistedConfig {
  if (!existsSync(storePath)) {
    return {}
  }
  try {
    const raw = readFileSync(storePath, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    const clean: Record<string, unknown> = {}
    for (const key of PERSISTED_KEYS) {
      if (parsed[key] !== undefined) {
        clean[key] = parsed[key]
      }
    }
    return sanitizePersistedOwlConfig(clean)
  } catch {
    return {}
  }
}

/**
 * Persists strictly non-secret Owl configuration fields with owner-only file mode (`0600`).
 */
export function savePersistedOwlConfig(storePath: string, config: OwlPersistedConfig): OwlPersistedConfig {
  const sanitized = sanitizePersistedOwlConfig(config)
  mkdirSync(path.dirname(storePath), { recursive: true, mode: 0o700 })
  writeFileSync(storePath, `${JSON.stringify(sanitized, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
  return sanitized
}
