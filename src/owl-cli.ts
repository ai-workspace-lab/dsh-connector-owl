import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  OwlCliDetectionResult,
  OwlExecResult,
  OwlMarkdownReport,
  OwlProfileStatus,
  OwlSyncResult,
  OwlToolSummary,
} from './types.js'
import { assertNoOwlTempCode, redactSecret, validateOwlEndpointUrl } from './vault-kv.js'

export const SEVEN_DAYS_MS = 7 * 86_400_000
const MIN_13_DIGIT_MS = 1_000_000_000_000
const MAX_13_DIGIT_MS = 9_999_999_999_999

export const OWL_READONLY_TOOL_ALLOWLIST = [
  'owl.event.list',
  'owl.errors.list',
  'owl.logging.list',
  'owl.metric.list',
  'owl.apm.list',
  'owl.rum.list',
  'owl.network.list',
  'owl.profile.list',
  'owl.profiling.get_summary',
  'owl.profiling.parse',
  'owl.billing.list',
  'owl.data.show_dql_namespace',
  'owl.data.check_dql',
  'owl.data.query',
  'owl.data.same_org.trace.query',
] as const

export type OwlReadonlyToolName = (typeof OWL_READONLY_TOOL_ALLOWLIST)[number]

const READONLY_SET = new Set<string>(OWL_READONLY_TOOL_ALLOWLIST)
const DQL_NAMESPACE_PREFIX_RE = /(?:^|\s)[A-Za-z]{1,4}::/
const RELATIVE_WINDOW_RE = /\[\s*\d+\s*[smhdw](?::\s*\d+\s*[smhdw])?\s*\]/i
const PROMQL_FUNCTION_RE = /\b(?:rate|irate|increase|avg_over_time|sum_over_time|min_over_time|max_over_time|count_over_time|quantile_over_time|stddev_over_time|delta|idelta|deriv|predict_linear|histogram_quantile)\s*\(/i
const SAFE_TOOL_NAME_RE = /^[A-Za-z0-9._:-]+$/
const SAFE_FILE_ID_RE = /^[A-Za-z0-9._-]+$/

export class OwlCliError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(message: string, statusCode = 400, code = 'owl_cli_error') {
    super(message)
    this.name = 'OwlCliError'
    this.statusCode = statusCode
    this.code = code
  }
}

export interface OwlCliRunOptions {
  readonly binaryPath?: string
  readonly endpoint?: string
  readonly token?: string
  readonly timeoutMs?: number
  readonly secretsToRedact?: readonly (string | undefined)[]
  readonly cwd?: string
}

export interface OwlExecOptions extends OwlCliRunOptions {
  readonly allowNonReadonly?: boolean
}

export function isReadonlyOwlTool(toolName: string): boolean {
  return READONLY_SET.has(toolName.trim())
}

function parseEpochMs(value: unknown, fieldName: string): number {
  let num: number
  if (typeof value === 'number') {
    num = value
  } else if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    num = Number(value.trim())
  } else {
    throw new OwlCliError(
      `${fieldName} must be a 13-digit millisecond epoch timestamp`,
      400,
      'invalid_timestamp',
    )
  }

  if (!Number.isInteger(num) || num < MIN_13_DIGIT_MS || num > MAX_13_DIGIT_MS) {
    throw new OwlCliError(
      `${fieldName} must be a 13-digit millisecond epoch timestamp (got ${String(value)})`,
      400,
      'invalid_timestamp',
    )
  }
  return num
}

function collectQueryStrings(params: Readonly<Record<string, unknown>>): Array<{
  readonly text: string
  readonly isPromql: boolean
}> {
  const results: Array<{ text: string; isPromql: boolean }> = []
  const topQueryType = String(params.query_type ?? params.queryType ?? params.type ?? '').toLowerCase()
  const topIsPromql = topQueryType === 'promql'

  for (const key of ['dql', 'query']) {
    const val = params[key]
    if (typeof val === 'string' && val.trim() !== '') {
      results.push({ text: val, isPromql: topIsPromql })
    }
  }

  if (typeof params.promql === 'string' && params.promql.trim() !== '') {
    results.push({ text: params.promql, isPromql: true })
  }

  for (const listKey of ['dqls', 'queries']) {
    const listVal = params[listKey]
    if (Array.isArray(listVal)) {
      for (const item of listVal) {
        if (typeof item === 'string' && item.trim() !== '') {
          results.push({ text: item, isPromql: topIsPromql })
        } else if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>
          const itemType = String(obj.query_type ?? obj.queryType ?? obj.type ?? topQueryType).toLowerCase()
          const itemIsPromql = itemType === 'promql'
          const q = obj.dql ?? obj.query ?? obj.promql
          if (typeof q === 'string' && q.trim() !== '') {
            results.push({
              text: q,
              isPromql: itemIsPromql || (typeof obj.promql === 'string' && !obj.dql),
            })
          }
        }
      }
    }
  }

  return results
}

function isPromqlExpression(toolName: string, entry: { text: string; isPromql: boolean }): boolean {
  if (DQL_NAMESPACE_PREFIX_RE.test(entry.text)) {
    return false
  }
  if (entry.isPromql) {
    return true
  }
  if (toolName === 'owl.metric.list' || PROMQL_FUNCTION_RE.test(entry.text)) {
    return true
  }
  return false
}

/**
 * Enforces owl-diagnostics DQL query rules:
 * - Requires 13-digit ms `start_time` & `end_time` for `owl.data.query` (and whenever time bounds are given)
 * - Enforces `0 < end_time - start_time <= 7 * 86400_000`
 * - Rejects inline relative time windows like `[5m]` when `start_time`/`end_time` are supplied (except PromQL metrics)
 */
export function validateDqlQueryParams(
  toolName: string,
  params: Readonly<Record<string, unknown>> = {},
): void {
  const hasStart = params.start_time !== undefined && params.start_time !== null && params.start_time !== ''
  const hasEnd = params.end_time !== undefined && params.end_time !== null && params.end_time !== ''
  const requiresTimeRange = toolName === 'owl.data.query'

  if (requiresTimeRange && (!hasStart || !hasEnd)) {
    throw new OwlCliError(
      `${toolName} requires 13-digit millisecond start_time and end_time`,
      400,
      'missing_time_range',
    )
  }

  if (hasStart !== hasEnd) {
    throw new OwlCliError(
      'Both start_time and end_time must be supplied together as 13-digit millisecond timestamps',
      400,
      'incomplete_time_range',
    )
  }

  if (hasStart && hasEnd) {
    const startMs = parseEpochMs(params.start_time, 'start_time')
    const endMs = parseEpochMs(params.end_time, 'end_time')
    const delta = endMs - startMs
    if (delta <= 0) {
      throw new OwlCliError(
        'end_time must be strictly greater than start_time (0 < end_time - start_time)',
        400,
        'invalid_time_range',
      )
    }
    if (delta > SEVEN_DAYS_MS) {
      throw new OwlCliError(
        `Time range exceeds 7 days (${SEVEN_DAYS_MS} ms): got ${delta} ms`,
        400,
        'time_range_exceeded',
      )
    }

    const queryEntries = collectQueryStrings(params)
    for (const entry of queryEntries) {
      if (RELATIVE_WINDOW_RE.test(entry.text) && !isPromqlExpression(toolName, entry)) {
        throw new OwlCliError(
          'Inline relative time window (e.g. [5m]) conflicts with explicit start_time/end_time in DQL; remove the inline window or use a PromQL metric query',
          400,
          'dql_relative_window_conflict',
        )
      }
    }
  }
}

function buildCleanChildEnv(options: OwlCliRunOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'USER', 'SystemRoot']) {
    const val = process.env[key]
    if (val !== undefined) {
      env[key] = val
    }
  }
  if (options.endpoint) {
    const { endpoint } = validateOwlEndpointUrl(options.endpoint)
    env.OWL_REGISTRY_ENDPOINT = endpoint
  }
  if (options.token) {
    env.OWL_TOKEN = options.token
  }
  // Ensure OWL_TEMP_CODE is never forwarded into child environment
  delete env.OWL_TEMP_CODE
  return env
}

function collectSecrets(options: OwlCliRunOptions): string[] {
  const list: string[] = []
  if (options.token) list.push(options.token)
  if (options.secretsToRedact) {
    for (const s of options.secretsToRedact) {
      if (s) list.push(s)
    }
  }
  return list
}

export function resolveOwlBinaryPath(rawBinary?: string): string {
  const candidate = rawBinary?.trim() || 'owl'
  if (candidate === '~') {
    return os.homedir()
  }
  if (candidate.startsWith('~/')) {
    return path.join(os.homedir(), candidate.slice(2))
  }
  return candidate
}

async function runOwlCommand(
  args: readonly string[],
  options: OwlCliRunOptions = {},
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const binaryPath = resolveOwlBinaryPath(options.binaryPath)
  const timeoutMs = options.timeoutMs ?? 30_000
  const env = buildCleanChildEnv(options)
  const secrets = collectSecrets(options)

  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false

    const child = spawn(binaryPath, [...args], {
      env,
      cwd: options.cwd,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    })

    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    })

    child.on('error', (err) => {
      clearTimeout(timer)
      const msg = redactSecret(err.message, secrets)
      reject(new OwlCliError(`Failed to spawn owl binary (${binaryPath}): ${msg}`, 500, 'owl_spawn_error'))
    })

    child.on('close', (code) => {
      clearTimeout(timer)
      const cleanStdout = redactSecret(stdout, secrets)
      const cleanStderr = redactSecret(stderr, secrets)
      if (timedOut) {
        reject(new OwlCliError(`owl command timed out after ${timeoutMs}ms`, 504, 'owl_timeout'))
        return
      }
      resolve({
        exitCode: code ?? 1,
        stdout: cleanStdout,
        stderr: cleanStderr,
      })
    })
  })
}

function tryParseJson(raw: string): unknown | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

function parseToolsFromOutput(rawOutput: string): OwlToolSummary[] {
  const parsed = tryParseJson(rawOutput)
  const items: OwlToolSummary[] = []

  const extractList = (arr: readonly unknown[]) => {
    for (const entry of arr) {
      if (typeof entry === 'string' && entry.trim() !== '') {
        const name = entry.trim()
        items.push({ name, readonly: isReadonlyOwlTool(name) })
      } else if (entry && typeof entry === 'object') {
        const obj = entry as Record<string, unknown>
        const name = typeof obj.name === 'string' ? obj.name.trim() : typeof obj.id === 'string' ? obj.id.trim() : ''
        if (name) {
          const category =
            typeof obj.category === 'string'
              ? obj.category
              : typeof obj.categoryId === 'string'
                ? obj.categoryId
                : undefined
          items.push({
            name,
            category,
            description: typeof obj.description === 'string' ? obj.description : undefined,
            readonly: isReadonlyOwlTool(name),
          })
        }
      }
    }
  }

  if (Array.isArray(parsed)) {
    extractList(parsed)
    return items
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>
    if (Array.isArray(obj.tools)) {
      extractList(obj.tools)
      return items
    }
    if (Array.isArray(obj.data)) {
      extractList(obj.data)
      return items
    }
  }

  for (const line of rawOutput.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const match = /\b(owl\.[A-Za-z0-9_.-]+)\b/.exec(trimmed)
    if (match) {
      items.push({ name: match[1], readonly: isReadonlyOwlTool(match[1]) })
    }
  }
  return items
}

export async function detectOwlCli(options: OwlCliRunOptions = {}): Promise<OwlCliDetectionResult> {
  const binaryPath = resolveOwlBinaryPath(options.binaryPath)
  try {
    const res = await runOwlCommand(['--version'], { ...options, binaryPath })
    if (res.exitCode !== 0) {
      return {
        detected: false,
        binaryPath,
        error: res.stderr.trim() || res.stdout.trim() || `Exited with status ${res.exitCode}`,
      }
    }
    const version = res.stdout.trim() || res.stderr.trim() || 'unknown'
    return {
      detected: true,
      binaryPath,
      version,
    }
  } catch (err) {
    return {
      detected: false,
      binaryPath,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function detectOwlProfile(options: OwlCliRunOptions = {}): Promise<OwlProfileStatus> {
  const binaryPath = resolveOwlBinaryPath(options.binaryPath)
  try {
    const res = await runOwlCommand(['profile', 'list', '-f', 'json'], { ...options, binaryPath })
    if (res.exitCode !== 0) {
      return {
        configured: false,
        error: res.stderr.trim() || res.stdout.trim() || undefined,
      }
    }
    const parsed = tryParseJson(res.stdout)
    const profiles =
      parsed && typeof parsed === 'object' && Array.isArray((parsed as { profiles?: unknown[] }).profiles)
        ? ((parsed as { profiles: Array<Record<string, unknown>> }).profiles ?? [])
        : []
    if (profiles.length === 0) {
      return { configured: false }
    }
    const chosen =
      profiles.find((p) => p.active === true) ??
      profiles.find((p) => p.default === true) ??
      profiles[0]
    const profileName = typeof chosen?.name === 'string' ? chosen.name.trim() || undefined : undefined
    const configured = chosen?.configured === true
    const error = typeof chosen?.error === 'string' ? chosen.error.trim() || undefined : undefined
    return {
      configured,
      ...(profileName ? { profileName } : {}),
      ...(error ? { error } : {}),
    }
  } catch (err) {
    return {
      configured: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function syncTools(options: OwlCliRunOptions = {}): Promise<OwlSyncResult> {
  const res = await runOwlCommand(['sync'], options)
  if (res.exitCode !== 0) {
    throw new OwlCliError(
      res.stderr.trim() || res.stdout.trim() || `owl sync exited with status ${res.exitCode}`,
      502,
      'owl_sync_failed',
    )
  }

  const parsed = tryParseJson(res.stdout)
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>
    if (obj.success === false) {
      const errMsg = extractJsonErrorMessage(obj) ?? 'owl sync returned success=false'
      throw new OwlCliError(redactSecret(errMsg, collectSecrets(options)), 502, 'owl_sync_failed')
    }
  }

  let tools = parseToolsFromOutput(res.stdout)
  let syncedCount = tools.length
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>
    if (typeof obj.syncedCount === 'number') syncedCount = obj.syncedCount
    else if (typeof obj.count === 'number') syncedCount = obj.count
    else if (typeof obj.total === 'number') syncedCount = obj.total
  }

  // Owl CLI v1.10+ prints text ("Synced N categories.") on `owl sync`; follow with `owl list -f json`
  if (tools.length === 0) {
    const listed = await listTools(options)
    tools = [...listed.tools]
    syncedCount = tools.length
  }

  return {
    ok: true,
    syncedCount,
    tools,
    rawOutput: res.stdout.trim(),
    syncedAt: new Date().toISOString(),
  }
}

export async function listTools(
  options: OwlCliRunOptions & { readonly category?: string } = {},
): Promise<{ readonly tools: readonly OwlToolSummary[]; readonly rawOutput: string }> {
  const args = ['list', '-f', 'json']
  if (options.category?.trim()) {
    args.push('--category', options.category.trim())
  }
  const res = await runOwlCommand(args, options)
  if (res.exitCode !== 0) {
    throw new OwlCliError(
      res.stderr.trim() || res.stdout.trim() || `owl list exited with status ${res.exitCode}`,
      502,
      'owl_list_failed',
    )
  }
  return {
    tools: parseToolsFromOutput(res.stdout),
    rawOutput: res.stdout.trim(),
  }
}

export async function listCategories(
  options: OwlCliRunOptions = {},
): Promise<{ readonly categories: readonly string[]; readonly rawOutput: string }> {
  const res = await runOwlCommand(['category', 'list', '-f', 'json'], options)
  if (res.exitCode !== 0) {
    throw new OwlCliError(
      res.stderr.trim() || res.stdout.trim() || `owl category list exited with status ${res.exitCode}`,
      502,
      'owl_categories_failed',
    )
  }

  const parsed = tryParseJson(res.stdout)
  const categories: string[] = []
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim()) categories.push(item.trim())
      else if (item && typeof item === 'object') {
        const obj = item as { id?: unknown; name?: unknown }
        const val = typeof obj.id === 'string' ? obj.id : typeof obj.name === 'string' ? obj.name : ''
        if (val.trim()) categories.push(val.trim())
      }
    }
  } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { categories?: unknown[] }).categories)) {
    for (const item of (parsed as { categories: unknown[] }).categories) {
      if (typeof item === 'string' && item.trim()) categories.push(item.trim())
      else if (item && typeof item === 'object') {
        const obj = item as { id?: unknown; name?: unknown }
        const val = typeof obj.id === 'string' ? obj.id : typeof obj.name === 'string' ? obj.name : ''
        if (val.trim()) categories.push(val.trim())
      }
    }
  } else {
    for (const line of res.stdout.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed) categories.push(trimmed)
    }
  }

  return {
    categories,
    rawOutput: res.stdout.trim(),
  }
}

function validateSafeToolName(toolName: string): string {
  const trimmed = toolName.trim()
  if (!trimmed || !SAFE_TOOL_NAME_RE.test(trimmed)) {
    throw new OwlCliError(`Invalid Owl tool name: ${toolName}`, 400, 'invalid_tool_name')
  }
  return trimmed
}

export async function showTool(
  toolName: string,
  options: OwlCliRunOptions = {},
): Promise<{ readonly toolName: string; readonly schema: unknown; readonly rawOutput: string }> {
  const safeName = validateSafeToolName(toolName)
  const res = await runOwlCommand(['show', safeName], options)
  if (res.exitCode !== 0) {
    throw new OwlCliError(
      res.stderr.trim() || res.stdout.trim() || `owl show ${safeName} exited with status ${res.exitCode}`,
      502,
      'owl_show_failed',
    )
  }
  const parsed = tryParseJson(res.stdout)
  return {
    toolName: safeName,
    schema: parsed ?? res.stdout.trim(),
    rawOutput: res.stdout.trim(),
  }
}

function extractJsonErrorMessage(obj: Record<string, unknown>): string | undefined {
  if (typeof obj.error === 'string' && obj.error.trim() !== '') {
    return obj.error.trim()
  }
  if (obj.error && typeof obj.error === 'object') {
    const errObj = obj.error as Record<string, unknown>
    if (typeof errObj.message === 'string' && errObj.message.trim() !== '') {
      return errObj.message.trim()
    }
    return JSON.stringify(obj.error)
  }
  if (typeof obj.message === 'string' && obj.message.trim() !== '') {
    return obj.message.trim()
  }
  return undefined
}

export async function execReadonly(
  toolName: string,
  params: Readonly<Record<string, unknown>> = {},
  options: OwlExecOptions = {},
): Promise<OwlExecResult> {
  const safeName = validateSafeToolName(toolName)
  if (!options.allowNonReadonly && !isReadonlyOwlTool(safeName)) {
    throw new OwlCliError(
      `Tool "${safeName}" is blocked because it is not in the read-only allowlist`,
      403,
      'tool_not_allowlisted',
    )
  }

  validateDqlQueryParams(safeName, params)

  const args = ['exec', safeName, '--params', JSON.stringify(params)]
  const res = await runOwlCommand(args, options)
  if (res.exitCode !== 0) {
    throw new OwlCliError(
      res.stderr.trim() || res.stdout.trim() || `owl exec ${safeName} exited with status ${res.exitCode}`,
      502,
      'owl_exec_failed',
    )
  }

  const parsed = tryParseJson(res.stdout)
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>
    if (obj.success === false) {
      const errMsg = extractJsonErrorMessage(obj) ?? `owl exec ${safeName} returned success=false`
      throw new OwlCliError(
        redactSecret(errMsg, collectSecrets(options)),
        502,
        'owl_exec_failed',
      )
    }
  }

  return {
    success: true,
    toolName: safeName,
    data: parsed ?? res.stdout.trim(),
    rawOutput: res.stdout.trim(),
  }
}

export async function listDataFiles(
  options: OwlCliRunOptions = {},
): Promise<{ readonly files: unknown; readonly rawOutput: string }> {
  const res = await runOwlCommand(['data', 'list'], options)
  if (res.exitCode !== 0) {
    throw new OwlCliError(
      res.stderr.trim() || res.stdout.trim() || `owl data list exited with status ${res.exitCode}`,
      502,
      'owl_data_list_failed',
    )
  }
  const parsed = tryParseJson(res.stdout)
  return {
    files: parsed ?? res.stdout.trim().split(/\r?\n/).filter(Boolean),
    rawOutput: res.stdout.trim(),
  }
}

export async function showDataFile(
  fileId: string,
  options: OwlCliRunOptions = {},
): Promise<{ readonly fileId: string; readonly data: unknown; readonly rawOutput: string }> {
  const trimmed = fileId.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..' || !SAFE_FILE_ID_RE.test(trimmed)) {
    throw new OwlCliError(`Invalid Owl data fileId: ${fileId}`, 400, 'invalid_file_id')
  }
  const res = await runOwlCommand(['data', 'show', trimmed], options)
  if (res.exitCode !== 0) {
    throw new OwlCliError(
      res.stderr.trim() || res.stdout.trim() || `owl data show ${trimmed} exited with status ${res.exitCode}`,
      502,
      'owl_data_show_failed',
    )
  }
  const parsed = tryParseJson(res.stdout)
  return {
    fileId: trimmed,
    data: parsed ?? res.stdout.trim(),
    rawOutput: res.stdout.trim(),
  }
}

function formatReportSectionBody(value: string | readonly string[]): string {
  if (Array.isArray(value)) {
    return value.map((line) => `- ${line}`).join('\n')
  }
  return String(value).trim()
}

/**
 * Writes a sanitized owl-diagnostics Markdown report under `<dir>/owl-reports/`
 * with the required sections:
 * - Absolute Time Range
 * - Data Domain & Tools Used
 * - Overall Conclusion
 * - Evidence Summary
 * - Inferences
 * - Next Steps
 */
export async function saveOwlMarkdownReport(
  dir: string,
  report: OwlMarkdownReport,
): Promise<{ readonly filePath: string; readonly markdown: string }> {
  assertNoOwlTempCode(report as unknown as Record<string, unknown>, 'markdown report')

  const baseDir = dir.trim() || '.'
  const reportsDir = path.basename(baseDir) === 'owl-reports'
    ? baseDir
    : path.join(baseDir, 'owl-reports')

  const rawFilename = (report.filename?.trim() || `owl-report-${Date.now()}.md`).replace(/[^A-Za-z0-9._-]/g, '-')
  const safeFilename = rawFilename.endsWith('.md') ? rawFilename : `${rawFilename}.md`
  if (!safeFilename || safeFilename === '.md' || safeFilename.includes('..')) {
    throw new OwlCliError('Invalid report filename', 400, 'invalid_report_filename')
  }

  const secrets = report.secretsToRedact ?? []
  const scrub = (text: string) => redactSecret(text, secrets)

  const title = scrub(report.title?.trim() || 'Owl Diagnostics Report')
  const createdAt = report.createdAt?.trim() || new Date().toISOString()

  const lines = [
    `# ${title}`,
    '',
    `Generated: ${createdAt}`,
    '',
    '## Absolute Time Range',
    '',
    scrub(formatReportSectionBody(report.absoluteTimeRange)),
    '',
    '## Data Domain & Tools Used',
    '',
    scrub(formatReportSectionBody(report.dataDomainAndToolsUsed)),
    '',
    '## Overall Conclusion',
    '',
    scrub(formatReportSectionBody(report.overallConclusion)),
    '',
    '## Evidence Summary',
    '',
    scrub(formatReportSectionBody(report.evidenceSummary)),
    '',
    '## Inferences',
    '',
    scrub(formatReportSectionBody(report.inferences)),
    '',
    '## Next Steps',
    '',
    scrub(formatReportSectionBody(report.nextSteps)),
    '',
  ]

  const markdown = scrub(lines.join('\n'))
  await mkdir(reportsDir, { recursive: true })
  const filePath = path.join(reportsDir, safeFilename)
  await writeFile(filePath, markdown, 'utf8')
  return { filePath, markdown }
}
