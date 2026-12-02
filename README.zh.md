# @ai-workspace-lab/dsh-connector-owl

适用于 **DeepSeek Harness (`dsh`)** 与 **XWorkmate** 的独立可选 **观测云 Owl (Guance Owl)** 连接器插件。

## 核心能力

- **独立可选插件契约**：对其他 `@ai-workspace-lab/*` 可选插件零硬依赖，严格通过 `ctx.inject(...)` 可选绑定 `connectors`、`credentials`、`tools` 与 `webServer`。
- **Vault Server KV v2 集成 (`src/vault-kv.ts`)**：
  - 从 `vault-server` 连接器及 `connectors/vault-server` 凭据（支持 `api-key` 与 `grant`）读取 Vault 连接配置。
  - 从标准路径 `kv/observability/datakit/<workspace>`（默认 `hk-commercial`，或设置 `vaultScope` 时为 `kv/<scope>/observability/datakit/<workspace>`）读取 Owl 凭据（映射为 `<baseUrl>/v1/<mount>/data/<subpath>`）。
  - 强制校验 HTTPS（仅允许本地回环 `127.0.0.1` / `localhost` 用于测试）。
  - 严禁在 Vault 或缓存中保存 `OWL_TEMP_CODE`；绝不通过 CLI `argv` 传递 Token，仅通过干净子进程 `env` 注入 `OWL_REGISTRY_ENDPOINT` 与 `OWL_TOKEN`，并在所有输出和错误中执行脱敏。
- **Owl CLI 封装与 `owl-diagnostics` 规则校验 (`src/owl-cli.ts`)**：
  - 提供 `detectOwlCli`、`syncTools`、`listTools`、`listCategories`、`showTool`、`execReadonly`、`listDataFiles`、`showDataFile`。
  - 默认严格执行 15 个只读工具白名单，拒绝未授权写操作工具。
  - 强制要求 13 位毫秒级 `start_time` / `end_time`，限制时间跨度 `0 < end_time - start_time <= 7 * 86400_000`，并在提供绝对时间范围时拦截 DQL 内联相对窗口（如 `[5m]`，PromQL 指标除外）。
  - 解析 `owl exec` 返回的 JSON `success` 与 `error` 字段，即使进程退出码为 `0` 也将 `success === false` 判定为失败。
  - 提供 `saveOwlMarkdownReport(dir, report)`，在 `./owl-reports/` 下生成脱敏后的标准诊断 Markdown 报告。
- **标准 MCP 适配器 (`src/mcp-server.ts`)**：
  - 实现 JSON-RPC 2.0（`initialize`、`notifications/initialized`、`tools/list`、`tools/call`）与 `startStdioMcpServer()` 标准输入输出循环，暴露 `owl_sync`、`owl_list`、`owl_show`、`owl_exec_readonly`、`owl_data_show` 供本地 Gemini / Codex CLI 接入。
- **桌面鉴权路由与在线配置 (`src/routes.ts`, `src/config-store.ts`)**：
  - 提供受 `webServer.verifyDesktop` 保护的 `GET /plugins/connector-owl/status`、`POST /plugins/connector-owl/sync` 以及 `GET` / `POST /plugins/connector-owl/config`，全程零 Token 泄露；非敏感配置持久化至 `$DSH_HOME/storages/connector-owl.json`，直连 `OWL_TOKEN` 仅加密存储于 `dsh-credentials` (`connectors/guance-owl`)。

## 开发与校验

```bash
pnpm install
pnpm run check
```
