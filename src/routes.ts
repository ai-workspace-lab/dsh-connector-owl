import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { OwlCliError } from './owl-cli.js'
import type { OwlStatusResponse, OwlSyncResponse } from './types.js'
import { OwlVaultError, redactSecret } from './vault-kv.js'

interface WebRouteLike {
  readonly kind: 'exact'
  readonly path: string
  readonly handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
}

interface WebServerLike {
  register?(route: WebRouteLike): () => void
  verifyDesktop?(req: IncomingMessage): Promise<boolean>
}

export interface OwlRouteService {
  getStatus(): Promise<OwlStatusResponse>
  sync(): Promise<OwlSyncResponse>
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.statusCode = statusCode
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

function sendError(res: ServerResponse, error: unknown): void {
  if (error instanceof OwlCliError || error instanceof OwlVaultError) {
    sendJson(res, error.statusCode, {
      error: redactSecret(error.message),
      code: error.code,
    })
    return
  }
  const message = error instanceof Error ? error.message : String(error)
  sendJson(res, 500, {
    error: redactSecret(message),
  })
}

export function applyOwlConnectorRoutes(
  ctx: Context,
  service: OwlRouteService,
): () => void {
  const server = (ctx as unknown as { get?: (k: string) => unknown }).get?.('webServer') as
    | WebServerLike
    | undefined
  if (!server || typeof server.register !== 'function') {
    return () => {}
  }

  const verify = async (req: IncomingMessage): Promise<boolean> => {
    if (typeof server.verifyDesktop === 'function') {
      return server.verifyDesktop(req)
    }
    const host = (req.headers.host ?? '').toLowerCase()
    return host.startsWith('127.0.0.1') || host.startsWith('localhost')
  }

  const guard =
    (handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) =>
    async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      if (!(await verify(req))) {
        sendJson(res, 403, { error: 'Forbidden' })
        return
      }
      try {
        await handler(req, res)
      } catch (error) {
        sendError(res, error)
      }
    }

  const disposers: Array<() => void> = []

  disposers.push(
    server.register({
      kind: 'exact',
      path: '/plugins/connector-owl/status',
      handler: guard(async (req, res) => {
        if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
          sendJson(res, 405, { error: 'Method Not Allowed' })
          return
        }
        const status = await service.getStatus()
        sendJson(res, 200, status)
      }),
    }),
  )

  disposers.push(
    server.register({
      kind: 'exact',
      path: '/plugins/connector-owl/sync',
      handler: guard(async (req, res) => {
        if ((req.method ?? 'POST').toUpperCase() !== 'POST') {
          sendJson(res, 405, { error: 'Method Not Allowed' })
          return
        }
        const synced = await service.sync()
        sendJson(res, 200, synced)
      }),
    }),
  )

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // Best-effort route cleanup
      }
    }
  }
}
