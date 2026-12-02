import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import os from 'node:os'
import path from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apply as applyConnectorOwl } from '../src/index.js'

const MOCK_OWL_SCRIPT = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('owl 2.0.0-test');
  process.exit(0);
}
if (args[0] === 'sync') {
  console.log(JSON.stringify({
    success: true,
    syncedCount: 3,
    tools: [
      { name: 'owl.data.query', category: 'data' },
      { name: 'owl.logging.list', category: 'logging' },
      { name: 'owl.metric.list', category: 'metric' }
    ]
  }));
  process.exit(0);
}
if (args[0] === 'show') {
  console.log(JSON.stringify({ name: args[1], readonly: true }));
  process.exit(0);
}
process.exit(0);
`

function createMockRes() {
  let statusCode = 0
  let rawBody = ''
  const res = {
    setHeader() {},
    end(chunk?: string) {
      rawBody = chunk ?? ''
    },
    get statusCode() {
      return statusCode
    },
    set statusCode(code: number) {
      statusCode = code
    },
  } as unknown as ServerResponse
  return {
    res,
    read: () => ({ statusCode, body: rawBody ? JSON.parse(rawBody) : null, rawBody }),
  }
}

describe('dsh-connector-owl Cordis plugin', () => {
  let tmpDir = ''
  let mockBin = ''

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'owl-plugin-test-'))
    mockBin = path.join(tmpDir, 'owl')
    await writeFile(mockBin, MOCK_OWL_SCRIPT, 'utf8')
    await chmod(mockBin, 0o755)
  })

  afterAll(async () => {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('registers connector package, tools, and verifyDesktop-guarded HTTP routes via Cordis Context', async () => {
    const ctx = new Context()
    const routes = new Map<
      string,
      (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
    >()
    const registeredPackages: Array<{ packageName: string; connectors: Array<{ id: string; name: string; category: string; supportsMcp: boolean }> }> = []
    const registeredTools = new Map<string, { name: string; output: { render: (a: unknown, v: unknown) => unknown }; execute: (input: Record<string, unknown>) => Promise<unknown> }>()

    let allowDesktop = true
    const vaultToken = 'hvs.PluginTestVaultToken555'
    const owlToken = 'owl_plugin_secret_token_777'

    class MockWebServer extends Service {
      constructor(c: Context) {
        super(c, 'webServer')
      }

      register(route: {
        kind: 'exact'
        path: string
        handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
      }) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      }

      async verifyDesktop() {
        return allowDesktop
      }
    }

    class MockConnectors extends Service {
      constructor(c: Context) {
        super(c, 'connectors')
      }

      registerPackage(pkg: {
        packageName: string
        connectors: Array<{ id: string; name: string; category: string; supportsMcp: boolean }>
      }) {
        registeredPackages.push(pkg)
        return () => {}
      }

      getInstanceSettings(id: string) {
        if (id === 'vault-server') {
          return {
            enabled: true,
            baseUrl: 'https://vault.internal:8200',
            namespace: 'prod',
          }
        }
        return { enabled: false }
      }
    }

    class MockCredentials extends Service {
      constructor(c: Context) {
        super(c, 'credentials')
      }

      async readRecord(key: string) {
        if (key === 'connectors/vault-server') {
          return { kind: 'api-key', key: vaultToken }
        }
        return undefined
      }
    }

    class MockTools extends Service {
      constructor(c: Context) {
        super(c, 'tools')
      }

      register(def: {
        name: string
        output: { schema: Record<string, unknown>; render: (a: unknown, v: unknown) => unknown }
        execute: (input: Record<string, unknown>) => Promise<unknown>
      }) {
        if (!def.output || typeof def.output.render !== 'function') {
          throw new TypeError(`Tool ${def.name} missing output.render`)
        }
        registeredTools.set(def.name, def)
        return () => registeredTools.delete(def.name)
      }
    }

    ctx.plugin(MockWebServer)
    ctx.plugin(MockConnectors)
    ctx.plugin(MockCredentials)
    ctx.plugin(MockTools)

    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
          data: {
            data: {
              OWL_TOKEN: owlToken,
              OWL_REGISTRY_ENDPOINT: 'https://owl.guance.svc.plus',
            },
          },
        }),
        { status: 200 },
      )) as typeof fetch

    applyConnectorOwl(
      ctx,
      {
        owlBinary: mockBin,
      },
      { fetchFn: mockFetch },
    )

    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(ctx.connectorOwl).toBeDefined()
    expect(registeredPackages).toHaveLength(1)
    expect(registeredPackages[0]?.connectors[0]).toMatchObject({
      id: 'guance-owl',
      name: '观测云 Owl (Guance)',
      category: 'cloud',
      supportsMcp: true,
    })

    expect(Array.from(registeredTools.keys())).toEqual([
      'owl_sync',
      'owl_show',
      'owl_exec_readonly',
      'owl_data_show',
    ])

    const statusHandler = routes.get('/plugins/connector-owl/status')
    const syncHandler = routes.get('/plugins/connector-owl/sync')
    expect(statusHandler).toBeTypeOf('function')
    expect(syncHandler).toBeTypeOf('function')

    // 200 OK when verifyDesktop passes and zero tokens in payload
    const statusRes = createMockRes()
    await statusHandler!(
      { method: 'GET', url: '/plugins/connector-owl/status', headers: { host: '127.0.0.1' } } as IncomingMessage,
      statusRes.res,
    )
    const statusOut = statusRes.read()
    expect(statusOut.statusCode).toBe(200)
    expect(statusOut.body).toMatchObject({
      owlCliDetected: true,
      vaultConfigured: true,
      vaultPath: 'kv/observability/datakit/hk-commercial',
      endpointHost: 'owl.guance.svc.plus',
      cachedToolsCount: 0,
    })
    expect(statusOut.rawBody).not.toContain(vaultToken)
    expect(statusOut.rawBody).not.toContain(owlToken)

    // POST /plugins/connector-owl/sync runs owl sync and updates cachedToolsCount
    const syncRes = createMockRes()
    await syncHandler!(
      { method: 'POST', url: '/plugins/connector-owl/sync', headers: { host: '127.0.0.1' } } as IncomingMessage,
      syncRes.res,
    )
    const syncOut = syncRes.read()
    expect(syncOut.statusCode).toBe(200)
    expect(syncOut.body).toMatchObject({
      ok: true,
      syncedCount: 3,
      endpointHost: 'owl.guance.svc.plus',
    })
    expect(syncOut.rawBody).not.toContain(vaultToken)
    expect(syncOut.rawBody).not.toContain(owlToken)

    const statusAfterSync = createMockRes()
    await statusHandler!(
      { method: 'GET', url: '/plugins/connector-owl/status', headers: { host: '127.0.0.1' } } as IncomingMessage,
      statusAfterSync.res,
    )
    expect((statusAfterSync.read().body as { cachedToolsCount: number }).cachedToolsCount).toBe(3)

    // 403 Forbidden when verifyDesktop fails
    allowDesktop = false
    const forbiddenRes = createMockRes()
    await statusHandler!(
      { method: 'GET', url: '/plugins/connector-owl/status', headers: { host: 'evil.example' } } as IncomingMessage,
      forbiddenRes.res,
    )
    expect(forbiddenRes.read().statusCode).toBe(403)
  })

  it('boots cleanly without optional services (connectors, tools, webServer)', async () => {
    const ctx = new Context()
    applyConnectorOwl(ctx, { owlBinary: '/nonexistent/owl-binary-xyz' })
    await new Promise((resolve) => setTimeout(resolve, 0))

    const status = await ctx.connectorOwl.getStatus()
    expect(status.owlCliDetected).toBe(false)
    expect(status.vaultConfigured).toBe(false)
    expect(status.credentialsReady).toBe(false)
    expect(status.credentialSource).toBe('none')
    expect(status.cachedToolsCount).toBe(0)
  })

  it('persists non-secret config, saves direct OWL_TOKEN only in credentials, and distinguishes Vault connection from missing OWL_TOKEN', async () => {
    const dshHome = await mkdtemp(path.join(os.tmpdir(), 'owl-dsh-home-'))
    try {
      const ctx = new Context()
      const routes = new Map<
        string,
        (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
      >()
      const instanceSettings = new Map<string, Record<string, unknown>>([
        ['vault-server', { enabled: true, baseUrl: 'https://vault.internal:8200' }],
      ])
      const storedCreds = new Map<string, Record<string, unknown>>([
        ['connectors/vault-server', { kind: 'api-key', key: 'hvs.VaultOnlyToken123' }],
      ])

      class MockWebServer extends Service {
        constructor(c: Context) {
          super(c, 'webServer')
        }
        register(route: {
          kind: 'exact'
          path: string
          handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
        }) {
          routes.set(route.path, route.handler)
          return () => routes.delete(route.path)
        }
        async verifyDesktop() {
          return true
        }
      }

      class MockConnectors extends Service {
        constructor(c: Context) {
          super(c, 'connectors')
        }
        registerPackage() {
          return () => {}
        }
        getInstanceSettings(id: string) {
          return instanceSettings.get(id) ?? { enabled: false }
        }
        async updateInstanceSettings(id: string, patch: Record<string, unknown>) {
          const prev = instanceSettings.get(id) ?? { enabled: false }
          const next = { ...prev, ...patch }
          instanceSettings.set(id, next)
          return next
        }
      }

      class MockCredentials extends Service {
        constructor(c: Context) {
          super(c, 'credentials')
        }
        async readRecord(key: string) {
          return storedCreds.get(key)
        }
        async saveToken(key: string, token: string) {
          storedCreds.set(key, { kind: 'api-key', key: token })
        }
        async delete(key: string) {
          storedCreds.delete(key)
        }
      }

      ctx.plugin(MockWebServer)
      ctx.plugin(MockConnectors)
      ctx.plugin(MockCredentials)

      // Vault responds with DataWay/OTLP fields only (no OWL_TOKEN yet)
      const fetchMissingOwl = (async () =>
        new Response(
          JSON.stringify({
            data: {
              data: {
                DATAWAY_URL: 'https://cn6-openway.guance.com?token=tkn_abc123456789',
                OTEL_TOKEN: 'tkn_abc123456789',
              },
            },
          }),
          { status: 200 },
        )) as typeof fetch

      applyConnectorOwl(ctx, { dshHome }, { fetchFn: fetchMissingOwl })
      await new Promise((resolve) => setTimeout(resolve, 0))

      const statusRes = createMockRes()
      await routes.get('/plugins/connector-owl/status')!(
        { method: 'GET', url: '/plugins/connector-owl/status', headers: { host: '127.0.0.1' } } as IncomingMessage,
        statusRes.res,
      )
      const missingStatus = statusRes.read()
      expect(missingStatus.statusCode).toBe(200)
      expect(missingStatus.body).toMatchObject({
        vaultConfigured: true,
        credentialsReady: false,
        credentialSource: 'none',
        vaultPath: 'kv/observability/datakit/hk-commercial',
      })
      expect((missingStatus.body as { credentialWarning?: string }).credentialWarning).toContain(
        'missing OWL_TOKEN',
      )

      // Save non-secret config + direct OWL_TOKEN via POST /plugins/connector-owl/config
      const directSecret = 'owl_direct_secret_987654'
      const bodyJson = JSON.stringify({
        owlBinary: mockBin,
        vaultPath: 'kv/observability/datakit/custom-ws',
        vaultBaseUrl: 'https://vault.svc.plus',
        owlEndpoint: 'https://cn6-owl-api.guance.com',
        owlToken: directSecret,
        reportsDir: './custom-owl-reports',
        timeoutMs: 45_000,
      })
      const postReq = Object.assign(Readable.from([bodyJson]), {
        method: 'POST',
        url: '/plugins/connector-owl/config',
        headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      }) as unknown as IncomingMessage
      const postRes = createMockRes()
      await routes.get('/plugins/connector-owl/config')!(postReq, postRes.res)
      const postOut = postRes.read()
      expect(postOut.statusCode).toBe(200)
      expect(postOut.rawBody).not.toContain(directSecret)
      expect(postOut.body).toMatchObject({
        ok: true,
        config: {
          owlBinary: mockBin,
          vaultPath: 'kv/observability/datakit/custom-ws',
          vaultBaseUrl: 'https://vault.svc.plus',
          owlEndpoint: 'https://cn6-owl-api.guance.com',
          reportsDir: './custom-owl-reports',
          timeoutMs: 45_000,
          directTokenConfigured: true,
        },
        status: {
          owlCliDetected: true,
          vaultConfigured: true,
          credentialsReady: true,
          credentialSource: 'connector',
          endpointHost: 'cn6-owl-api.guance.com',
          directTokenConfigured: true,
        },
      })

      // Non-secret config written to storages/connector-owl.json; zero secrets on disk
      const persistedText = await readFile(
        path.join(dshHome, 'storages', 'connector-owl.json'),
        'utf8',
      )
      expect(persistedText).toContain('kv/observability/datakit/custom-ws')
      expect(persistedText).toContain('https://cn6-owl-api.guance.com')
      expect(persistedText).not.toContain(directSecret)
      expect(storedCreds.get('connectors/guance-owl')).toMatchObject({
        kind: 'api-key',
        key: directSecret,
      })

      // Reloading plugin in a fresh Context restores persisted non-secret config
      const ctx2 = new Context()
      ctx2.plugin(MockConnectors)
      ctx2.plugin(MockCredentials)
      applyConnectorOwl(ctx2, { dshHome }, { fetchFn: fetchMissingOwl })
      await new Promise((resolve) => setTimeout(resolve, 0))
      const reloadedStatus = await ctx2.connectorOwl.getStatus()
      expect(reloadedStatus).toMatchObject({
        owlCliDetected: true,
        vaultPath: 'kv/observability/datakit/custom-ws',
        credentialsReady: true,
        credentialSource: 'connector',
        endpointHost: 'cn6-owl-api.guance.com',
      })

      // Catalog sync succeeds using local CLI/endpoint even when Vault has no OWL_TOKEN and no direct token is saved
      const ctxCatalog = new Context()
      ctxCatalog.plugin(MockWebServer)
      ctxCatalog.plugin(MockConnectors)
      ctxCatalog.plugin(MockCredentials)
      storedCreds.delete('connectors/guance-owl')
      applyConnectorOwl(
        ctxCatalog,
        { owlBinary: mockBin, owlEndpoint: 'https://cn6-owl-api.guance.one' },
        { fetchFn: fetchMissingOwl },
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
      const catalogSyncRes = createMockRes()
      await routes.get('/plugins/connector-owl/sync')!(
        { method: 'POST', url: '/plugins/connector-owl/sync', headers: { host: '127.0.0.1' } } as IncomingMessage,
        catalogSyncRes.res,
      )
      expect(catalogSyncRes.read().statusCode).toBe(200)
      expect((catalogSyncRes.read().body as { syncedCount: number }).syncedCount).toBe(3)

      // Active local Owl profile/DPoP makes credentialsReady: true & execReadonly work without Vault OWL_TOKEN
      const dpopBin = path.join(tmpDir, 'owl-dpop')
      await writeFile(
        dpopBin,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('owl version v1.10.0');
  process.exit(0);
}
if (args[0] === 'profile' && args[1] === 'list') {
  console.log(JSON.stringify({ profiles: [{ name: 'hk-dpop', configured: true, active: true }] }));
  process.exit(0);
}
if (args[0] === 'exec') {
  console.log(JSON.stringify({ success: true, tool: args[1], namespace: 'L' }));
  process.exit(0);
}
process.exit(0);
`,
        'utf8',
      )
      await chmod(dpopBin, 0o755)
      const ctxDpop = new Context()
      ctxDpop.plugin(MockConnectors)
      ctxDpop.plugin(MockCredentials)
      applyConnectorOwl(
        ctxDpop,
        { owlBinary: dpopBin, owlEndpoint: 'https://cn6-owl-api.guance.one' },
        { fetchFn: fetchMissingOwl },
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
      const dpopStatus = await ctxDpop.connectorOwl.getStatus()
      expect(dpopStatus).toMatchObject({
        owlCliDetected: true,
        credentialsReady: true,
        credentialSource: 'cli-profile',
        endpointHost: 'cn6-owl-api.guance.one',
      })
      const execOut = await ctxDpop.connectorOwl.execReadonly('owl.data.show_dql_namespace', {})
      expect(execOut.success).toBe(true)
    } finally {
      await rm(dshHome, { recursive: true, force: true })
    }
  })
})
