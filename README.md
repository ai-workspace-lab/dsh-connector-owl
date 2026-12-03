# @ai-workspace-lab/dsh-connector-owl

Optional standalone **Guance Owl (观测云 Owl)** connector plugin for **DeepSeek Harness (`dsh`)** and **XWorkmate**.


## Screenshots

![Guance Owl Connector status card in XWorkmate](assets/screenshot-1.jpg)

## Quick Prompt（C+V 直接执行）

```text
用观测云 Owl 连接器查询最近 1 小时 APM 错误率最高与 P99 最慢的 5 个接口，结合对应错误日志输出根因排查摘要。
```

## TL;DR 快速配置

当 **Bot 团队** 卡片显示 `未检测到 owl CLI` 或 `Vault 未配置` 时，按下面 3 步完成配置：

### 1. 本机安装 `owl` CLI（解决 `未检测到 owl CLI`）

先在观测云控制台获取授权地址与**一次性授权码（`OWL_TEMP_CODE`）**，然后执行官方安装（注意 `OWL_REGISTRY_ENDPOINT` 不要带 `/api/v1` 后缀）：

```bash
export OWL_INSTALL_BASE_URL="https://static.guance.com/owl"
export OWL_REGISTRY_ENDPOINT="https://<your-owl-registry>"
export OWL_TEMP_CODE="<one-time-temp-code>"

bash -c "$(curl -fsSL "${OWL_INSTALL_BASE_URL}/install.sh")" -- --yes

# 验证安装并同步工具目录
owl --version
owl sync
```

### 2. 配置 XWorkmate Vault Server 连接器（解决 `Vault 未配置`）

打开 XWorkmate **设置 → 连接器 → Vault Server**（`id: vault-server` / 凭据键 `connectors/vault-server`）：

- `baseUrl`：Vault 服务地址（强制 HTTPS；本地调试可用 `http://127.0.0.1:8200` 或 `http://localhost:8200`）
- `namespace`：可选（仅 Vault Enterprise / HCP Cloud 需要）
- 凭据：填入 Vault Token（`api-key` 或 `grant`），或在 `envRef` 中指定环境变量名（默认 `VAULT_TOKEN`）

### 3. 写入 Vault KV v2 密钥

默认读取逻辑路径：`kv/observability/datakit/hk-commercial`（`vault kv get -mount="kv" "observability/datakit/hk-commercial"`）  
对应 KV v2 API：`<baseUrl>/v1/kv/data/observability/datakit/hk-commercial`

若需向该共享 Secret 补充 Owl 换绑凭据（保留原有 `DATAWAY_*` / `OTEL_*` 字段），使用 `vault kv patch`：

```bash
vault kv patch -mount="kv" "observability/datakit/hk-commercial" \
  OWL_REGISTRY_ENDPOINT="https://<your-owl-registry>" \
  OWL_TOKEN="<long-term-owl-token>"
```

支持的字段名（代码按顺序读取以下别名）：

| 字段 | 别名 | 说明 |
| --- | --- | --- |
| `OWL_REGISTRY_ENDPOINT` | `owl_registry_endpoint` / `endpoint` / `registry_endpoint` | **必填**，Owl 服务地址（远端强制 HTTPS，不含 `/api/v1`） |
| `OWL_TOKEN` | `owl_token` / `token` | **必填**，换绑后的长期 `OWL_TOKEN` |

> [!CAUTION]
> **严禁**将一次性授权码 `OWL_TEMP_CODE`（以及 `temp_code` / `tempcode`）写入 Vault 或本地缓存，插件检测到该字段会直接拒绝读取。

### 4. 在线配置与验证

- 在 XWorkmate **Bot 团队** 面板点击 **观测云 Owl 连接器** 卡片上的 **「配置」** 按钮（或调用 `GET` / `POST /plugins/connector-owl/config`）：
  - **支持两种凭据模式**：
    1. **Vault KV v2 托管**（默认）：读取 `vaultPath`（默认 `kv/observability/datakit/hk-commercial`，支持自定义覆盖或填写 `vaultBaseUrl`）；
    2. **直连 DSH 加密凭据**：直接在配置面板填写 **观测云 Owl Endpoint**（`owlEndpoint`）与长期 **`OWL_TOKEN`**，Token 仅加密写入 `dsh-credentials`（`connectors/guance-owl`），非敏感参数持久化至 `$DSH_HOME/storages/connector-owl.json`。
  - **可调运行时参数**：`owlBinary`（默认 `owl`，支持 `~/...` 路径）、`vaultPath`、`vaultBaseUrl`、`vaultScope`、`owlWorkspace`（默认 `hk-commercial`）、`timeoutMs`（默认 `30000`）、`reportsDir`（默认 `./owl-reports`）。
- 若缺少 `OWL_TOKEN`：在观测云 Studio → **集成 / AI / Owl CLI** 生成 `OWL_REGISTRY_ENDPOINT` 与一次性 `OWL_TEMP_CODE`（30 分钟有效），在本机运行 `owl login --dpop`（或 `owl profile add`）换取长期 Token 后，通过 `vault kv patch -mount="kv" "observability/datakit/hk-commercial"` 写入 Vault，或直接在卡片 **「配置」** 面板保存。
- 验证：刷新 XWorkmate **Bot 团队** 面板状态卡片，或调用 `GET /plugins/connector-owl/status` 与 `POST /plugins/connector-owl/sync`。

## Features

- **Optional Standalone Package**: Zero hard dependencies on other optional `@ai-workspace-lab/*` plugins; binds `connectors`, `credentials`, `tools`, and `webServer` strictly via `ctx.inject(...)`.
- **Vault Server KV v2 Integration (`src/vault-kv.ts`)**:
  - Resolves Vault connection (`baseUrl`, `namespace`) and token (`api-key` or `grant`) from `@ai-workspace-lab/dsh-connectors` (`vault-server` / `connectors/vault-server`).
  - Reads Owl credentials from canonical KV v2 logical path `kv/observability/datakit/<workspace>` (default workspace `hk-commercial`, or `kv/<scope>/observability/datakit/<workspace>` when `vaultScope` is set; `<baseUrl>/v1/<mount>/data/<subpath>`).
  - Enforces HTTPS (`http://127.0.0.1` / `localhost` permitted for local tests only).
  - Strictly forbids storing `OWL_TEMP_CODE` in Vault or cache, never passes tokens in CLI `argv`, injects `OWL_REGISTRY_ENDPOINT` and `OWL_TOKEN` via clean child process `env` only, and scrubs secrets from all outputs/errors.
- **Owl CLI Wrapper & `owl-diagnostics` Guards (`src/owl-cli.ts`)**:
  - Wraps `detectOwlCli`, `syncTools`, `listTools`, `listCategories`, `showTool`, `execReadonly`, `listDataFiles`, `showDataFile`.
  - Enforces strict 15-tool read-only allowlist by default (`owl.event.list`, `owl.errors.list`, `owl.logging.list`, `owl.metric.list`, `owl.apm.list`, `owl.rum.list`, `owl.network.list`, `owl.profile.list`, `owl.profiling.get_summary`, `owl.profiling.parse`, `owl.billing.list`, `owl.data.show_dql_namespace`, `owl.data.check_dql`, `owl.data.query`, `owl.data.same_org.trace.query`).
  - Enforces 13-digit millisecond `start_time` / `end_time`, `0 < end_time - start_time <= 7 * 86400_000`, and rejects inline relative windows like `[5m]` in DQL when explicit timestamps are supplied (allowing PromQL metric rate selectors).
  - Treats JSON `{ success: false }` from `owl exec` as failure even on exit code `0`.
  - Provides `saveOwlMarkdownReport(dir, report)` writing sanitized diagnostics reports under `./owl-reports/`.
- **Standard MCP Adapter (`src/mcp-server.ts`)**:
  - JSON-RPC 2.0 handler (`initialize`, `notifications/initialized`, `tools/list`, `tools/call`) + `startStdioMcpServer()` newline-delimited stdio loop exposing `owl_sync`, `owl_list`, `owl_show`, `owl_exec_readonly`, `owl_data_show` for Gemini / Codex CLIs.
- **Host HTTP Routes (`src/routes.ts`)**:
  - `GET /plugins/connector-owl/status`, `POST /plugins/connector-owl/sync`, and `GET` / `POST /plugins/connector-owl/config` guarded by `webServer.verifyDesktop` with zero token exposure (non-secret runtime settings persist to `$DSH_HOME/storages/connector-owl.json`, while `owlToken` is saved strictly via `dsh-credentials`).

## Development

```bash
pnpm install
pnpm run check
```
