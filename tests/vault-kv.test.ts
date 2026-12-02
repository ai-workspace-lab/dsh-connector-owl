import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import {
  assertNoOwlTempCode,
  buildOwlVaultLogicalPath,
  buildVaultKv2ReadUrl,
  OwlVaultError,
  readOwlCredentialsFromVault,
  redactSecret,
  resolveVaultConnectorConfig,
  validateVaultBaseUrl,
} from '../src/vault-kv.js'

describe('vault-kv', () => {
  it('enforces HTTPS for non-loopback Vault URLs and allows loopback HTTP for tests', () => {
    expect(validateVaultBaseUrl('https://vault.internal:8200/')).toBe('https://vault.internal:8200')
    expect(validateVaultBaseUrl('http://127.0.0.1:8200/')).toBe('http://127.0.0.1:8200')
    expect(validateVaultBaseUrl('http://localhost:8200')).toBe('http://localhost:8200')

    expect(() => validateVaultBaseUrl('http://vault.internal:8200')).toThrowError(OwlVaultError)
    expect(() => validateVaultBaseUrl('ftp://vault.internal:8200')).toThrowError(OwlVaultError)
  })

  it('builds canonical Vault KV v2 logical path and API read URL', () => {
    const defaultLogical = buildOwlVaultLogicalPath()
    expect(defaultLogical).toBe('kv/observability/datakit/hk-commercial')
    expect(buildVaultKv2ReadUrl('https://vault.example.com:8200', defaultLogical)).toBe(
      'https://vault.example.com:8200/v1/kv/data/observability/datakit/hk-commercial',
    )

    const logicalPath = buildOwlVaultLogicalPath({ scope: 'prod', workspace: 'core-obs' })
    expect(logicalPath).toBe('kv/prod/observability/datakit/core-obs')

    const apiUrl = buildVaultKv2ReadUrl('https://vault.example.com:8200', logicalPath)
    expect(apiUrl).toBe(
      'https://vault.example.com:8200/v1/kv/data/prod/observability/datakit/core-obs',
    )
  })

  it('fetches Owl credentials from Vault KV v2 API using connectors + api-key credential', async () => {
    let requestedUrl = ''
    let requestedHeaders: Record<string, string> = {}
    const vaultToken = 'hvs.CAESIFakeVaultToken9999'
    const owlToken = 'owl_secret_token_abc123'

    const mockCtx = {
      get(serviceName: string) {
        if (serviceName === 'connectors') {
          return {
            getInstanceSettings(id: string) {
              if (id === 'vault-server') {
                return {
                  enabled: true,
                  baseUrl: 'https://vault.svc.plus:8200',
                  namespace: 'admin/prod',
                }
              }
              return undefined
            },
          }
        }
        if (serviceName === 'credentials') {
          return {
            async readRecord(key: string) {
              if (key === 'connectors/vault-server') {
                return { kind: 'api-key', key: vaultToken }
              }
              return undefined
            },
          }
        }
        return undefined
      },
    } as unknown as Context

    const mockFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requestedUrl = String(url)
      requestedHeaders = (init?.headers ?? {}) as Record<string, string>
      return new Response(
        JSON.stringify({
          data: {
            data: {
              OWL_TOKEN: owlToken,
              OWL_REGISTRY_ENDPOINT: 'https://owl.guance.example.com',
            },
          },
        }),
        { status: 200 },
      )
    }) as typeof fetch

    const creds = await readOwlCredentialsFromVault({
      ctx: mockCtx,
      config: { workspace: 'hk-commercial' },
      fetchFn: mockFetch,
    })

    expect(requestedUrl).toBe(
      'https://vault.svc.plus:8200/v1/kv/data/observability/datakit/hk-commercial',
    )
    expect(requestedHeaders['X-Vault-Token']).toBe(vaultToken)
    expect(requestedHeaders['X-Vault-Namespace']).toBe('admin/prod')
    expect(creds).toEqual({
      token: owlToken,
      endpoint: 'https://owl.guance.example.com',
      endpointHost: 'owl.guance.example.com',
      vaultPath: 'kv/observability/datakit/hk-commercial',
      namespace: 'admin/prod',
    })
  })

  it('supports grant records from DSH credentials', async () => {
    const mockCtx = {
      get(serviceName: string) {
        if (serviceName === 'connectors') {
          return {
            getInstanceSettings: () => ({
              enabled: true,
              baseUrl: 'http://127.0.0.1:8200',
            }),
          }
        }
        if (serviceName === 'credentials') {
          return {
            async readRecord(key: string) {
              if (key === 'connectors/vault-server') {
                return { kind: 'grant', payload: { accessToken: 'grant-vault-token-xyz' } }
              }
              return undefined
            },
          }
        }
        return undefined
      },
    } as unknown as Context

    const resolved = await resolveVaultConnectorConfig(mockCtx)
    expect(resolved.configured).toBe(true)
    expect(resolved.token).toBe('grant-vault-token-xyz')
    expect(resolved.authSource).toBe('dsh-credentials:grant')
  })

  it('rejects OWL_TEMP_CODE in Vault secret payloads and cache checks', async () => {
    expect(() =>
      assertNoOwlTempCode({ OWL_TEMP_CODE: 'temp-1234', OWL_TOKEN: 'ok' }, 'cache'),
    ).toThrowError(/OWL_TEMP_CODE/)

    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
          data: {
            data: {
              OWL_TOKEN: 'owl-token-12345',
              OWL_REGISTRY_ENDPOINT: 'https://owl.example.com',
              OWL_TEMP_CODE: 'forbidden-temp-code',
            },
          },
        }),
        { status: 200 },
      )) as typeof fetch

    await expect(
      readOwlCredentialsFromVault({
        config: { baseUrl: 'https://vault.example.com', token: 'vault-token-1234' },
        fetchFn: mockFetch,
      }),
    ).rejects.toMatchObject({
      code: 'forbidden_owl_temp_code',
    })
  })

  it('redacts secret tokens from error messages and outputs', async () => {
    const vaultToken = 'hvs.SuperSecretVaultToken9876'
    const mockFetch = (async () =>
      new Response(`permission denied for token ${vaultToken}`, { status: 403 })) as typeof fetch

    try {
      await readOwlCredentialsFromVault({
        config: { baseUrl: 'https://vault.example.com', token: vaultToken },
        fetchFn: mockFetch,
      })
      expect.unreachable('should have thrown')
    } catch (err) {
      const msg = (err as Error).message
      expect(msg).not.toContain(vaultToken)
      expect(msg).toContain('***')
    }

    expect(redactSecret('OWL_TOKEN=my-secret-value-123', 'my-secret-value-123')).toBe(
      'OWL_TOKEN=***',
    )
  })

  it('supports OWL_API_KEY and df_api_key aliases from Vault KV v2', async () => {
    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
          data: {
            data: {
              df_api_key: 'df-alias-secret-key-001',
              OWL_REGISTRY_ENDPOINT: 'https://cn6-owl-api.guance.one',
            },
          },
        }),
        { status: 200 },
      )) as typeof fetch

    const creds = await readOwlCredentialsFromVault({
      config: { baseUrl: 'https://vault.example.com', token: 'vault-token-1234' },
      fetchFn: mockFetch,
    })
    expect(creds.token).toBe('df-alias-secret-key-001')
    expect(creds.endpoint).toBe('https://cn6-owl-api.guance.one')
  })
})
