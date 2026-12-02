import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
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
        vaultScope: 'prod',
        owlWorkspace: 'default',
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
      vaultPath: 'kv/prod/svc.plus/services/sre-agent-loop/integrations/owl/default',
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
    expect(status.cachedToolsCount).toBe(0)
  })
})
