# @ai-workspace-lab/dsh-connector-owl

Optional standalone **Guance Owl (观测云 Owl)** connector plugin for **DeepSeek Harness (`dsh`)** and **XWorkmate**.

## Features

- **Optional Standalone Package**: Zero hard dependencies on other optional `@ai-workspace-lab/*` plugins; binds `connectors`, `credentials`, `tools`, and `webServer` strictly via `ctx.inject(...)`.
- **Vault Server KV v2 Integration (`src/vault-kv.ts`)**:
  - Resolves Vault connection (`baseUrl`, `namespace`) and token (`api-key` or `grant`) from `@ai-workspace-lab/dsh-connectors` (`vault-server` / `connectors/vault-server`).
  - Reads Owl credentials from canonical KV v2 logical path `kv/<scope>/svc.plus/services/sre-agent-loop/integrations/owl/<workspace>` (`<baseUrl>/v1/<mount>/data/<subpath>`).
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
  - `GET /plugins/connector-owl/status` and `POST /plugins/connector-owl/sync` guarded by `webServer.verifyDesktop` with zero token exposure.

## Development

```bash
pnpm install
pnpm run check
```
