import { useCallback, useEffect, useState, type FormEvent, type ReactElement } from 'react'
import type { OwlConfigView, OwlStatusResponse, OwlSyncResponse } from '../types.js'

const STATUS_ENDPOINT = '/plugins/connector-owl/status'
const SYNC_ENDPOINT = '/plugins/connector-owl/sync'
const CONFIG_ENDPOINT = '/plugins/connector-owl/config'

export interface OwlStatusCardProps {
  readonly initialStatus?: OwlStatusResponse | null
  readonly defaultConfigOpen?: boolean
  readonly fetchFn?: typeof fetch
}

interface OwlConfigDraft {
  readonly owlBinary: string
  readonly vaultPath: string
  readonly vaultBaseUrl: string
  readonly owlEndpoint: string
  readonly owlToken: string
  readonly reportsDir: string
  readonly timeoutMs: string
}

function scrubClientErrorText(raw: string): string {
  return raw
    .replace(
      /\b(OWL_TOKEN|OWL_TEMP_CODE|X-Vault-Token|VAULT_TOKEN|DATAWAY_TOKEN|OTEL_TOKEN)\s*([=:])\s*([^\s"',;]+)/gi,
      '$1$2***',
    )
    .replace(/\bhvs\.[A-Za-z0-9._-]{4,}\b/g, '***')
    .replace(/\btkn_[A-Za-z0-9]{8,}\b/g, '***')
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

function draftFromStatus(status: OwlStatusResponse | null, config?: OwlConfigView): OwlConfigDraft {
  return {
    owlBinary: config?.owlBinary ?? status?.owlBinary ?? 'owl',
    vaultPath: config?.vaultPath ?? status?.vaultPath ?? 'kv/observability/datakit/hk-commercial',
    vaultBaseUrl: config?.vaultBaseUrl ?? status?.vaultBaseUrl ?? '',
    owlEndpoint: config?.owlEndpoint ?? status?.owlEndpoint ?? '',
    owlToken: '',
    reportsDir: config?.reportsDir ?? status?.reportsDir ?? './owl-reports',
    timeoutMs: String(config?.timeoutMs ?? status?.timeoutMs ?? 30_000),
  }
}

export function OwlStatusCard({
  initialStatus,
  defaultConfigOpen = false,
  fetchFn,
}: OwlStatusCardProps): ReactElement {
  const [status, setStatus] = useState<OwlStatusResponse | null>(initialStatus ?? null)
  const [loading, setLoading] = useState<boolean>(initialStatus === undefined)
  const [syncing, setSyncing] = useState<boolean>(false)
  const [savingConfig, setSavingConfig] = useState<boolean>(false)
  const [configOpen, setConfigOpen] = useState<boolean>(defaultConfigOpen)
  const [draft, setDraft] = useState<OwlConfigDraft>(() => draftFromStatus(initialStatus ?? null))
  const [syncNotice, setSyncNotice] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const loadStatus = useCallback(async () => {
    setLoading(true)
    setErrorMessage(null)
    try {
      const next = await requestJson<OwlStatusResponse>(STATUS_ENDPOINT, { method: 'GET' }, fetchFn)
      setStatus(next)
      setDraft((prev) => ({
        ...draftFromStatus(next),
        owlToken: prev.owlToken,
      }))
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      setErrorMessage(scrubClientErrorText(msg))
    } finally {
      setLoading(false)
    }
  }, [fetchFn])

  const openConfigPanel = useCallback(async () => {
    if (configOpen) {
      setConfigOpen(false)
      return
    }
    setConfigOpen(true)
    setErrorMessage(null)
    try {
      const payload = await requestJson<{
        readonly config: OwlConfigView
        readonly status: OwlStatusResponse
      }>(CONFIG_ENDPOINT, { method: 'GET' }, fetchFn)
      setStatus(payload.status)
      setDraft(draftFromStatus(payload.status, payload.config))
    } catch {
      setDraft((prev) => ({
        ...draftFromStatus(status),
        owlToken: prev.owlToken,
      }))
    }
  }, [configOpen, fetchFn, status])

  const handleSaveConfig = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      setSavingConfig(true)
      setErrorMessage(null)
      setSyncNotice(null)
      try {
        const timeoutParsed = Number(draft.timeoutMs.trim())
        const payload = await requestJson<{
          readonly ok: true
          readonly config: OwlConfigView
          readonly status: OwlStatusResponse
        }>(
          CONFIG_ENDPOINT,
          {
            method: 'POST',
            body: JSON.stringify({
              owlBinary: draft.owlBinary.trim() || 'owl',
              vaultPath: draft.vaultPath.trim(),
              vaultBaseUrl: draft.vaultBaseUrl.trim(),
              owlEndpoint: draft.owlEndpoint.trim(),
              ...(draft.owlToken.trim() ? { owlToken: draft.owlToken.trim() } : {}),
              reportsDir: draft.reportsDir.trim() || './owl-reports',
              ...(Number.isFinite(timeoutParsed) ? { timeoutMs: timeoutParsed } : {}),
            }),
          },
          fetchFn,
        )
        setStatus(payload.status)
        setDraft(draftFromStatus(payload.status, payload.config))
        setSyncNotice('Owl 配置已保存（Token 仅写入 DSH 加密凭据存储，不落明文文件）')
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        setErrorMessage(scrubClientErrorText(msg))
      } finally {
        setSavingConfig(false)
      }
    },
    [draft, fetchFn],
  )

  const handleClearDirectToken = useCallback(async () => {
    setSavingConfig(true)
    setErrorMessage(null)
    setSyncNotice(null)
    try {
      const payload = await requestJson<{
        readonly ok: true
        readonly config: OwlConfigView
        readonly status: OwlStatusResponse
      }>(
        CONFIG_ENDPOINT,
        {
          method: 'POST',
          body: JSON.stringify({
            owlBinary: draft.owlBinary.trim() || 'owl',
            vaultPath: draft.vaultPath.trim(),
            vaultBaseUrl: draft.vaultBaseUrl.trim(),
            owlEndpoint: draft.owlEndpoint.trim(),
            clearDirectToken: true,
            reportsDir: draft.reportsDir.trim() || './owl-reports',
          }),
        },
        fetchFn,
      )
      setStatus(payload.status)
      setDraft(draftFromStatus(payload.status, payload.config))
      setSyncNotice('已清除直连 OWL_TOKEN 凭据')
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      setErrorMessage(scrubClientErrorText(msg))
    } finally {
      setSavingConfig(false)
    }
  }, [draft, fetchFn])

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
      if (typeof result.syncedCount === 'number' || result.tools.length > 0) {
        setStatus((prev) => ({
          owlCliDetected: prev?.owlCliDetected ?? true,
          owlVersion: prev?.owlVersion,
          owlBinary: prev?.owlBinary,
          vaultConfigured: prev?.vaultConfigured ?? true,
          vaultPath: result.vaultPath || prev?.vaultPath || '',
          vaultBaseUrl: prev?.vaultBaseUrl,
          credentialsReady: prev?.credentialsReady ?? false,
          credentialSource: prev?.credentialSource ?? 'none',
          directTokenConfigured: prev?.directTokenConfigured,
          credentialWarning: prev?.credentialWarning,
          endpointHost: result.endpointHost ?? prev?.endpointHost,
          owlEndpoint: prev?.owlEndpoint,
          cachedToolsCount: result.syncedCount ?? result.tools.length,
          lastSyncedAt: result.syncedAt,
        }))
      }
      setSyncNotice(`同步完成：已缓存 ${result.syncedCount} 个只读工具`)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      setErrorMessage(scrubClientErrorText(msg))
      try {
        const refreshed = await requestJson<OwlStatusResponse>(
          STATUS_ENDPOINT,
          { method: 'GET' },
          fetchFn,
        )
        setStatus(refreshed)
      } catch {
        // Keep primary sync error visible
      }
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
        ? 'Vault 已连接'
        : 'Vault 未配置'

  const credsReady = status?.credentialsReady === true
  const credsTone = status === null ? 'muted' : credsReady ? 'success' : 'warning'
  const credsLabel =
    status === null
      ? '待检查'
      : credsReady
        ? status.credentialSource === 'connector'
          ? '已就绪 (直连凭据)'
          : status.credentialSource === 'cli-profile'
            ? '已就绪 (本机 Owl Profile / DPoP)'
            : '已就绪 (Vault KV v2)'
        : '未就绪'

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
          <span className="owl-meta-label">Owl 凭据</span>
          <span className="owl-pill" data-tone={credsTone} data-owl-creds-badge="true">
            <span className="owl-pill-dot" aria-hidden="true" />
            <span>{credsLabel}</span>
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

      {configOpen && (
        <form className="owl-config-panel" data-owl-config-form="true" onSubmit={(e) => void handleSaveConfig(e)}>
          <div className="owl-config-grid">
            <label className="owl-field">
              <span className="owl-field-label">owl CLI 路径</span>
              <input
                type="text"
                className="owl-input"
                data-owl-input="owl-binary"
                placeholder="owl 或 ~/.local/bin/owl"
                value={draft.owlBinary}
                onChange={(e) => setDraft((prev) => ({ ...prev, owlBinary: e.target.value }))}
              />
            </label>

            <label className="owl-field">
              <span className="owl-field-label">Vault KV v2 路径</span>
              <input
                type="text"
                className="owl-input"
                data-owl-input="vault-path"
                placeholder="kv/observability/datakit/hk-commercial"
                value={draft.vaultPath}
                onChange={(e) => setDraft((prev) => ({ ...prev, vaultPath: e.target.value }))}
              />
            </label>

            <label className="owl-field">
              <span className="owl-field-label">Vault 地址（可选覆写）</span>
              <input
                type="url"
                className="owl-input"
                data-owl-input="vault-base-url"
                placeholder="https://vault.svc.plus"
                value={draft.vaultBaseUrl}
                onChange={(e) => setDraft((prev) => ({ ...prev, vaultBaseUrl: e.target.value }))}
              />
            </label>

            <label className="owl-field">
              <span className="owl-field-label">观测云 Owl Endpoint</span>
              <input
                type="url"
                className="owl-input"
                data-owl-input="owl-endpoint"
                placeholder="https://cn6-owl-api.guance.one"
                value={draft.owlEndpoint}
                onChange={(e) => setDraft((prev) => ({ ...prev, owlEndpoint: e.target.value }))}
              />
            </label>

            <label className="owl-field owl-field-full">
              <span className="owl-field-label">
                OWL_TOKEN（直连加密保存，{status?.directTokenConfigured ? '已保存，留空不修改' : '未设置'}）
              </span>
              <div className="owl-token-row">
                <input
                  type="password"
                  className="owl-input"
                  data-owl-input="owl-token"
                  placeholder={status?.directTokenConfigured ? '••••••••（留空保持不变）' : '输入长期 OWL_TOKEN'}
                  value={draft.owlToken}
                  onChange={(e) => setDraft((prev) => ({ ...prev, owlToken: e.target.value }))}
                />
                {status?.directTokenConfigured && (
                  <button
                    type="button"
                    className="owl-btn"
                    data-owl-action="clear-token"
                    disabled={savingConfig}
                    onClick={() => void handleClearDirectToken()}
                  >
                    清除凭据
                  </button>
                )}
              </div>
            </label>

            <label className="owl-field">
              <span className="owl-field-label">报告输出目录</span>
              <input
                type="text"
                className="owl-input"
                data-owl-input="reports-dir"
                placeholder="./owl-reports"
                value={draft.reportsDir}
                onChange={(e) => setDraft((prev) => ({ ...prev, reportsDir: e.target.value }))}
              />
            </label>

            <label className="owl-field">
              <span className="owl-field-label">执行超时 (ms)</span>
              <input
                type="number"
                className="owl-input"
                data-owl-input="timeout-ms"
                min={1000}
                max={300000}
                value={draft.timeoutMs}
                onChange={(e) => setDraft((prev) => ({ ...prev, timeoutMs: e.target.value }))}
              />
            </label>
          </div>

          <div className="owl-help-box">
            <p>
              <strong>如何获取 OWL_TOKEN：</strong>观测云 Studio → 集成 / AI / Owl CLI 获取
              <code>OWL_REGISTRY_ENDPOINT</code> 与一次性 <code>OWL_TEMP_CODE</code>（30 分钟有效），在本机执行{' '}
              <code>owl login --dpop</code>（或 <code>owl profile add</code>）换取长期 Token。
            </p>
            <p>
              写入共享 Vault：
              <code>
                vault kv patch -mount="kv" "observability/datakit/hk-commercial" OWL_REGISTRY_ENDPOINT="..." OWL_TOKEN="..."
              </code>
              ，或直接填入上方表单保存至 DSH 加密凭据。
            </p>
          </div>

          <div className="owl-actions">
            <button
              type="button"
              className="owl-btn"
              disabled={savingConfig}
              onClick={() => setConfigOpen(false)}
            >
              收起
            </button>
            <button
              type="submit"
              className="owl-btn owl-btn-primary"
              data-owl-action="save-config"
              disabled={savingConfig}
            >
              {savingConfig ? '保存中…' : '保存配置'}
            </button>
          </div>
        </form>
      )}

      {syncNotice && (
        <div className="owl-notice" data-kind="success" role="status">
          {syncNotice}
        </div>
      )}

      {errorMessage ? (
        <div className="owl-notice" data-kind="error" role="alert">
          {errorMessage}
        </div>
      ) : status?.credentialWarning ? (
        <div className="owl-notice" data-kind="warning" role="status">
          {status.credentialWarning}
        </div>
      ) : null}

      <footer className="owl-actions">
        <button
          type="button"
          className="owl-btn"
          data-owl-action="refresh"
          disabled={loading || syncing || savingConfig}
          onClick={() => void loadStatus()}
        >
          {loading ? '刷新中…' : '刷新'}
        </button>
        <button
          type="button"
          className="owl-btn"
          data-owl-action="toggle-config"
          disabled={loading || syncing || savingConfig}
          onClick={() => void openConfigPanel()}
        >
          {configOpen ? '收起配置' : '配置'}
        </button>
        <button
          type="button"
          className="owl-btn owl-btn-primary"
          data-owl-action="sync"
          disabled={loading || syncing || savingConfig}
          onClick={() => void handleSync()}
        >
          {syncing ? '同步中…' : '同步 Owl 目录'}
        </button>
      </footer>
    </article>
  )
}
