import { useCallback, useEffect, useState, type ReactElement } from 'react'
import type { OwlStatusResponse, OwlSyncResponse } from '../types.js'

const STATUS_ENDPOINT = '/plugins/connector-owl/status'
const SYNC_ENDPOINT = '/plugins/connector-owl/sync'

export interface OwlStatusCardProps {
  readonly initialStatus?: OwlStatusResponse | null
  readonly fetchFn?: typeof fetch
}

function scrubClientErrorText(raw: string): string {
  return raw
    .replace(/\b(OWL_TOKEN|OWL_TEMP_CODE|X-Vault-Token|VAULT_TOKEN)\s*([=:])\s*([^\s"',;]+)/gi, '$1$2***')
    .replace(/\bhvs\.[A-Za-z0-9._-]{4,}\b/g, '***')
}

async function requestJson<T>(
  url: string,
  init?: RequestInit,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<T> {
  if (typeof fetchFn !== 'function') {
    throw new Error('fetch is unavailable in this environment')
  }
  const response = await fetchFn(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  })

  let payload: (T & { readonly error?: string }) | undefined
  try {
    payload = (await response.json()) as T & { readonly error?: string }
  } catch {
    payload = undefined
  }

  if (!response.ok) {
    const message = payload?.error || `请求失败 (${response.status})`
    throw new Error(scrubClientErrorText(message))
  }
  if (!payload) {
    throw new Error('响应数据为空')
  }
  return payload
}

function formatSyncTimestamp(iso: string | undefined): string {
  if (!iso) return '尚未同步'
  try {
    const parsed = new Date(iso)
    if (Number.isNaN(parsed.getTime())) return iso
    return parsed.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  } catch {
    return iso
  }
}

export function OwlStatusCard({
  initialStatus,
  fetchFn,
}: OwlStatusCardProps): ReactElement {
  const [status, setStatus] = useState<OwlStatusResponse | null>(initialStatus ?? null)
  const [loading, setLoading] = useState<boolean>(initialStatus === undefined)
  const [syncing, setSyncing] = useState<boolean>(false)
  const [syncNotice, setSyncNotice] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const loadStatus = useCallback(async () => {
    setLoading(true)
    setErrorMessage(null)
    try {
      const next = await requestJson<OwlStatusResponse>(STATUS_ENDPOINT, { method: 'GET' }, fetchFn)
      setStatus(next)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      setErrorMessage(scrubClientErrorText(msg))
    } finally {
      setLoading(false)
    }
  }, [fetchFn])

  const handleSync = useCallback(async () => {
    setSyncing(true)
    setErrorMessage(null)
    setSyncNotice(null)
    try {
      const result = await requestJson<OwlSyncResponse>(
        SYNC_ENDPOINT,
        { method: 'POST', body: '{}' },
        fetchFn,
      )
      setStatus((prev) => ({
        owlCliDetected: prev?.owlCliDetected ?? true,
        owlVersion: prev?.owlVersion,
        vaultConfigured: prev?.vaultConfigured ?? true,
        vaultPath: result.vaultPath || prev?.vaultPath || '',
        endpointHost: result.endpointHost ?? prev?.endpointHost,
        cachedToolsCount: result.syncedCount ?? result.tools.length,
        lastSyncedAt: result.syncedAt,
      }))
      setSyncNotice(`同步完成：已缓存 ${result.syncedCount} 个只读工具`)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      setErrorMessage(scrubClientErrorText(msg))
    } finally {
      setSyncing(false)
    }
  }, [fetchFn])

  useEffect(() => {
    if (initialStatus !== undefined) {
      return
    }
    void loadStatus()
  }, [initialStatus, loadStatus])

  const cliTone =
    status === null ? 'muted' : status.owlCliDetected ? 'success' : 'warning'
  const cliLabel =
    status === null
      ? loading
        ? '检测中…'
        : '状态未知'
      : status.owlCliDetected
        ? status.owlVersion
          ? `owl CLI 已就绪 (${status.owlVersion})`
          : 'owl CLI 已就绪'
        : '未检测到 owl CLI'

  const vaultTone =
    status === null ? 'muted' : status.vaultConfigured ? 'success' : 'warning'
  const vaultBadgeLabel =
    status === null
      ? '待检查'
      : status.vaultConfigured
        ? 'Vault 已配置'
        : 'Vault 未配置'

  return (
    <article
      className="owl-status-card"
      data-plugin="@ai-workspace-lab/dsh-connector-owl"
      data-owl-status-card="true"
    >
      <header className="owl-card-header">
        <div className="owl-card-title-group">
          <h3 className="owl-card-title">观测云 Owl 连接器</h3>
          <span className="owl-card-pkg">@ai-workspace-lab/dsh-connector-owl</span>
        </div>
        <span className="owl-pill" data-tone={cliTone} data-owl-cli-pill="true">
          <span className="owl-pill-dot" aria-hidden="true" />
          <span>{cliLabel}</span>
        </span>
      </header>

      <div className="owl-meta-list">
        <div className="owl-meta-row">
          <span className="owl-meta-label">Vault 状态</span>
          <span className="owl-pill" data-tone={vaultTone} data-owl-vault-badge="true">
            <span className="owl-pill-dot" aria-hidden="true" />
            <span>{vaultBadgeLabel}</span>
          </span>
        </div>

        <div className="owl-meta-row">
          <span className="owl-meta-label">Vault KV v2 路径</span>
          <code className="owl-code" data-owl-vault-path="true">
            {status?.vaultPath || '—'}
          </code>
        </div>

        <div className="owl-meta-row">
          <span className="owl-meta-label">已缓存工具</span>
          <span className="owl-meta-value" data-owl-cached-count="true">
            {status?.cachedToolsCount ?? 0}
          </span>
        </div>

        {status?.endpointHost && (
          <div className="owl-meta-row">
            <span className="owl-meta-label">观测云 Endpoint</span>
            <span className="owl-meta-value">{status.endpointHost}</span>
          </div>
        )}

        {status?.lastSyncedAt && (
          <div className="owl-meta-row">
            <span className="owl-meta-label">上次同步</span>
            <span className="owl-meta-value">{formatSyncTimestamp(status.lastSyncedAt)}</span>
          </div>
        )}
      </div>

      {syncNotice && (
        <div className="owl-notice" data-kind="success" role="status">
          {syncNotice}
        </div>
      )}

      {errorMessage && (
        <div className="owl-notice" data-kind="error" role="alert">
          {errorMessage}
        </div>
      )}

      <footer className="owl-actions">
        <button
          type="button"
          className="owl-btn"
          data-owl-action="refresh"
          disabled={loading || syncing}
          onClick={() => void loadStatus()}
        >
          {loading ? '刷新中…' : '刷新'}
        </button>
        <button
          type="button"
          className="owl-btn owl-btn-primary"
          data-owl-action="sync"
          disabled={loading || syncing}
          onClick={() => void handleSync()}
        >
          {syncing ? '同步中…' : '同步 Owl 目录'}
        </button>
      </footer>
    </article>
  )
}
