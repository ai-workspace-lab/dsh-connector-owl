import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  detectOwlCli,
  detectOwlProfile,
  execReadonly,
  listCategories,
  listDataFiles,
  listTools,
  OWL_READONLY_TOOL_ALLOWLIST,
  OwlCliError,
  saveOwlMarkdownReport,
  SEVEN_DAYS_MS,
  showDataFile,
  showTool,
  syncTools,
} from '../src/owl-cli.js'

const MOCK_OWL_SCRIPT = `#!/usr/bin/env node
const args = process.argv.slice(2);
const cmd = args[0];

// Fail immediately if any token leaked into argv
if (args.some((a) => String(a).includes('secret-owl-token'))) {
  console.error('SECURITY VIOLATION: token passed via argv');
  process.exit(99);
}

if (cmd === '--version') {
  console.log('owl 1.4.2-mock');
  process.exit(0);
}

if (cmd === 'sync') {
  if (!process.env.OWL_TOKEN || !process.env.OWL_REGISTRY_ENDPOINT) {
    console.error('missing OWL_TOKEN or OWL_REGISTRY_ENDPOINT env');
    process.exit(2);
  }
  console.log(JSON.stringify({
    success: true,
    syncedCount: 2,
    tools: [
      { name: 'owl.data.query', category: 'data', description: 'Run DQL query' },
      { name: 'owl.logging.list', category: 'logging', description: 'List logs' },
    ],
  }));
  process.exit(0);
}

if (cmd === 'list') {
  console.log(JSON.stringify({
    count: 2,
    tools: [
      { name: 'owl.data.query', categoryId: 'data', annotations: { readOnlyHint: true } },
      { name: 'owl.logging.list', categoryId: 'logging', annotations: { readOnlyHint: true } },
    ],
  }));
  process.exit(0);
}

if (cmd === 'category' && args[1] === 'list') {
  console.log(JSON.stringify({
    categories: [
      { id: 'data', name: 'data' },
      { id: 'logging', name: 'logging' },
      { id: 'metric', name: 'metric' },
      { id: 'apm', name: 'apm' },
    ],
  }));
  process.exit(0);
}

if (cmd === 'show') {
  const toolName = args[1];
  console.log(JSON.stringify({
    name: toolName,
    parameters: { type: 'object', required: ['start_time', 'end_time'] },
  }));
  process.exit(0);
}

if (cmd === 'exec') {
  const toolName = args[1];
  const paramsIdx = args.indexOf('--params');
  const params = paramsIdx >= 0 ? JSON.parse(args[paramsIdx + 1] || '{}') : {};
  if (params.__forceFailure === true) {
    // Exit 0 with success: false to test strict JSON failure handling
    console.log(JSON.stringify({
      success: false,
      error: { message: 'DQL syntax rejected by backend using token ' + process.env.OWL_TOKEN },
    }));
    process.exit(0);
  }
  console.log(JSON.stringify({
    success: true,
    tool: toolName,
    envEndpoint: process.env.OWL_REGISTRY_ENDPOINT,
    rows: [{ count: 42, service: 'checkout-api' }],
    paramsEcho: params,
  }));
  process.exit(0);
}

if (cmd === 'data' && args[1] === 'list') {
  console.log(JSON.stringify([{ id: 'df-001', rows: 120 }]));
  process.exit(0);
}

if (cmd === 'data' && args[1] === 'show') {
  console.log(JSON.stringify({ id: args[2], preview: [{ host: 'node-1', cpu: 0.88 }] }));
  process.exit(0);
}

console.error('Unknown command: ' + args.join(' '));
process.exit(1);
`

describe('owl-cli', () => {
  let tmpDir = ''
  let mockBin = ''
  const token = 'secret-owl-token-xyz123'
  const endpoint = 'https://owl.guance.internal'

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'owl-cli-test-'))
    mockBin = path.join(tmpDir, 'owl')
    await writeFile(mockBin, MOCK_OWL_SCRIPT, 'utf8')
    await chmod(mockBin, 0o755)
  })

  afterAll(async () => {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('contains all 15 read-only allowlisted tools', () => {
    expect(OWL_READONLY_TOOL_ALLOWLIST).toHaveLength(15)
    expect(OWL_READONLY_TOOL_ALLOWLIST).toContain('owl.data.query')
    expect(OWL_READONLY_TOOL_ALLOWLIST).toContain('owl.data.same_org.trace.query')
  })

  it('detects, syncs, lists, shows tools and data files using env-only credentials', async () => {
    const detected = await detectOwlCli({ binaryPath: mockBin })
    expect(detected.detected).toBe(true)
    expect(detected.version).toContain('1.4.2-mock')

    const synced = await syncTools({ binaryPath: mockBin, endpoint, token })
    expect(synced.ok).toBe(true)
    expect(synced.syncedCount).toBe(2)
    expect(synced.tools[0]?.name).toBe('owl.data.query')

    const listed = await listTools({ binaryPath: mockBin, endpoint, token })
    expect(listed.tools).toHaveLength(2)
    expect(listed.tools[0]?.category).toBe('data')

    const textSyncBin = path.join(tmpDir, 'owl-text-sync')
    await writeFile(
      textSyncBin,
      MOCK_OWL_SCRIPT.replace(
        "  console.log(JSON.stringify({\n    success: true,\n    syncedCount: 2,",
        "  console.log('Synced 2 categories.');\n  process.exit(0);\n  console.log(JSON.stringify({\n    success: true,\n    syncedCount: 2,",
      ),
      'utf8',
    )
    await chmod(textSyncBin, 0o755)
    const textSynced = await syncTools({ binaryPath: textSyncBin, endpoint, token })
    expect(textSynced.ok).toBe(true)
    expect(textSynced.syncedCount).toBe(2)
    expect(textSynced.tools[1]?.category).toBe('logging')

    const cats = await listCategories({ binaryPath: mockBin, endpoint, token })
    expect(cats.categories).toEqual(['data', 'logging', 'metric', 'apm'])

    const shown = await showTool('owl.data.query', { binaryPath: mockBin, endpoint, token })
    expect(shown.toolName).toBe('owl.data.query')
    expect((shown.schema as { name: string }).name).toBe('owl.data.query')

    const files = await listDataFiles({ binaryPath: mockBin, endpoint, token })
    expect(files.files).toEqual([{ id: 'df-001', rows: 120 }])

    const fileData = await showDataFile('df-001', { binaryPath: mockBin, endpoint, token })
    expect(fileData.fileId).toBe('df-001')
  })

  it('handles execReadonly success and treats exit-0 with success:false as failure (redacting token)', async () => {
    const end = 1_733_000_000_000
    const start = end - 3_600_000

    const okRes = await execReadonly(
      'owl.data.query',
      {
        dql: 'L::checkout_api:(status, message)',
        start_time: start,
        end_time: end,
      },
      { binaryPath: mockBin, endpoint, token },
    )
    expect(okRes.success).toBe(true)
    expect((okRes.data as { envEndpoint: string }).envEndpoint).toBe(endpoint)

    try {
      await execReadonly(
        'owl.data.query',
        {
          dql: 'L::checkout_api:(status)',
          start_time: start,
          end_time: end,
          __forceFailure: true,
        },
        { binaryPath: mockBin, endpoint, token },
      )
      expect.unreachable('expected execReadonly to fail when success === false')
    } catch (err) {
      expect(err).toBeInstanceOf(OwlCliError)
      const cliErr = err as OwlCliError
      expect(cliErr.code).toBe('owl_exec_failed')
      expect(cliErr.message).toContain('DQL syntax rejected by backend')
      expect(cliErr.message).not.toContain(token)
      expect(cliErr.message).toContain('***')
    }
  })

  it('enforces DQL 13-digit ms timestamps, 7-day range cap, and [5m] relative window conflict guard', async () => {
    const end = 1_733_000_000_000

    // Missing start_time / end_time for owl.data.query
    await expect(
      execReadonly('owl.data.query', { dql: 'L::app_log:(msg)' }, { binaryPath: mockBin, endpoint, token }),
    ).rejects.toMatchObject({ code: 'missing_time_range' })

    // 10-digit seconds rejected
    await expect(
      execReadonly(
        'owl.data.query',
        { dql: 'L::app_log:(msg)', start_time: 1_732_996_400, end_time: 1_733_000_000 },
        { binaryPath: mockBin, endpoint, token },
      ),
    ).rejects.toMatchObject({ code: 'invalid_timestamp' })

    // Exceeds 7 days
    await expect(
      execReadonly(
        'owl.data.query',
        { dql: 'L::app_log:(msg)', start_time: end - SEVEN_DAYS_MS - 1, end_time: end },
        { binaryPath: mockBin, endpoint, token },
      ),
    ).rejects.toMatchObject({ code: 'time_range_exceeded' })

    // Inline relative window [5m] conflicts with start_time/end_time in DQL
    await expect(
      execReadonly(
        'owl.data.query',
        { dql: 'L::app_log:(msg) [5m]', start_time: end - 300_000, end_time: end },
        { binaryPath: mockBin, endpoint, token },
      ),
    ).rejects.toMatchObject({ code: 'dql_relative_window_conflict' })

    // PromQL metric rate([5m]) IS allowed with start_time/end_time
    const promqlRes = await execReadonly(
      'owl.metric.list',
      {
        query_type: 'promql',
        query: 'rate(http_requests_total[5m])',
        start_time: end - 300_000,
        end_time: end,
      },
      { binaryPath: mockBin, endpoint, token },
    )
    expect(promqlRes.success).toBe(true)
  })

  it('blocks non-allowlisted tools by default unless explicitly permitted', async () => {
    await expect(
      execReadonly('owl.monitor.delete', { id: 'mon-1' }, { binaryPath: mockBin, endpoint, token }),
    ).rejects.toMatchObject({ code: 'tool_not_allowlisted', statusCode: 403 })

    const explicit = await execReadonly(
      'owl.monitor.delete',
      { id: 'mon-1' },
      { binaryPath: mockBin, endpoint, token, allowNonReadonly: true },
    )
    expect(explicit.success).toBe(true)
  })

  it('writes sanitized owl-reports Markdown with all required sections', async () => {
    const result = await saveOwlMarkdownReport(tmpDir, {
      filename: 'checkout-5xx-incident',
      title: 'Checkout 5xx Diagnostics',
      absoluteTimeRange: '2026-12-01T10:00:00Z ~ 2026-12-01T11:00:00Z (1733047200000 - 1733050800000)',
      dataDomainAndToolsUsed: ['Logging (`owl.logging.list`)', 'DQL (`owl.data.query`)'],
      overallConclusion: `Spike caused by upstream DB pool exhaustion (checked with ${token}).`,
      evidenceSummary: ['502 errors rose from 0.1% to 12.4%', 'DB wait time > 2500ms'],
      inferences: ['Connection pool max_open=20 saturated during batch job'],
      nextSteps: ['Increase pool limit to 50', 'Add circuit breaker on checkout-api'],
      secretsToRedact: [token],
    })

    expect(result.filePath).toBe(path.join(tmpDir, 'owl-reports', 'checkout-5xx-incident.md'))
    const written = await readFile(result.filePath, 'utf8')
    expect(written).not.toContain(token)
    expect(written).toContain('***')
    expect(written).toContain('## Absolute Time Range')
    expect(written).toContain('## Data Domain & Tools Used')
    expect(written).toContain('## Overall Conclusion')
    expect(written).toContain('## Evidence Summary')
    expect(written).toContain('## Inferences')
    expect(written).toContain('## Next Steps')
  })

  it('parses owl profile list -f json configured and error states', async () => {
    const profileBin = path.join(tmpDir, 'owl-profile-ok')
    await writeFile(
      profileBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'profile' && args[1] === 'list') {
  console.log(JSON.stringify({
    profiles: [
      { name: 'hk', configured: true, default: true, active: true, error: '' }
    ]
  }));
  process.exit(0);
}
process.exit(0);
`,
      'utf8',
    )
    await chmod(profileBin, 0o755)
    const ok = await detectOwlProfile({ binaryPath: profileBin })
    expect(ok).toEqual({ configured: true, profileName: 'hk' })

    const brokenBin = path.join(tmpDir, 'owl-profile-err')
    await writeFile(
      brokenBin,
      `#!/usr/bin/env node
console.log(JSON.stringify({
  profiles: [
    { name: 'default', configured: false, active: true, error: 'profile requires an api-key' }
  ]
}));
`,
      'utf8',
    )
    await chmod(brokenBin, 0o755)
    const broken = await detectOwlProfile({ binaryPath: brokenBin })
    expect(broken).toEqual({
      configured: false,
      profileName: 'default',
      error: 'profile requires an api-key',
    })
  })
})
