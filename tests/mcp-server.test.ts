import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import {
  handleMcpJsonRpc,
  type OwlMcpRuntime,
  startStdioMcpServer,
} from '../src/mcp-server.js'
import { OwlCliError } from '../src/owl-cli.js'

function createMockRuntime(): OwlMcpRuntime {
  return {
    async sync() {
      return {
        ok: true,
        syncedCount: 2,
        tools: [
          { name: 'owl.data.query', readonly: true },
          { name: 'owl.logging.list', readonly: true },
        ],
        rawOutput: 'ok',
        syncedAt: '2026-12-02T00:00:00.000Z',
      }
    },
    async listTools(options) {
      return {
        tools: [{ name: 'owl.logging.list', category: options?.category ?? 'logging', readonly: true }],
      }
    },
    async showTool(toolName) {
      return {
        toolName,
        schema: { name: toolName, readonly: true },
      }
    },
    async execReadonly(toolName, params) {
      if (toolName === 'owl.monitor.delete') {
        throw new OwlCliError(
          `Tool "${toolName}" is blocked because it is not in the read-only allowlist`,
          403,
          'tool_not_allowlisted',
        )
      }
      return {
        success: true,
        toolName,
        data: { rows: [{ ok: true }], params },
        rawOutput: '{}',
      }
    },
    async listDataFiles() {
      return { files: [{ id: 'df-1' }] }
    },
    async showDataFile(fileId) {
      return { fileId, data: { rows: 10 } }
    },
  }
}

describe('mcp-server', () => {
  it('handles JSON-RPC initialize, notifications/initialized, tools/list, and tools/call', async () => {
    const runtime = createMockRuntime()

    const initRes = await handleMcpJsonRpc(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      runtime,
    )
    expect(initRes?.id).toBe(1)
    expect((initRes?.result as { serverInfo: { name: string } }).serverInfo.name).toBe(
      'dsh-connector-owl',
    )

    const notifRes = await handleMcpJsonRpc(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      runtime,
    )
    expect(notifRes).toBeNull()

    const listRes = await handleMcpJsonRpc(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      runtime,
    )
    const tools = (listRes?.result as { tools: Array<{ name: string }> }).tools
    expect(tools.map((t) => t.name)).toEqual([
      'owl_sync',
      'owl_list',
      'owl_show',
      'owl_exec_readonly',
      'owl_data_show',
    ])

    const callRes = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'owl_exec_readonly',
          arguments: {
            toolName: 'owl.data.query',
            params: { dql: 'L::app:(msg)', start_time: 1_733_000_000_000, end_time: 1_733_003_600_000 },
          },
        },
      },
      runtime,
    )
    const callPayload = callRes?.result as { isError: boolean; structuredContent: { success: boolean } }
    expect(callPayload.isError).toBe(false)
    expect(callPayload.structuredContent.success).toBe(true)

    const blockedRes = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'owl_exec_readonly',
          arguments: { toolName: 'owl.monitor.delete' },
        },
      },
      runtime,
    )
    const blockedPayload = blockedRes?.result as { isError: boolean; content: Array<{ text: string }> }
    expect(blockedPayload.isError).toBe(true)
    expect(blockedPayload.content[0]?.text).toContain('tool_not_allowlisted')
  })

  it('runs newline-delimited JSON-RPC over stdio streams', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const chunks: string[] = []
    output.on('data', (chunk) => chunks.push(chunk.toString('utf8')))

    const server = startStdioMcpServer({
      runtime: createMockRuntime(),
      input,
      output,
    })

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize' })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'owl_data_show', arguments: { fileId: 'df-1' } } })}\n`)
    input.end()

    await server.closed
    const lines = chunks.join('').trim().split('\n').map((l) => JSON.parse(l) as { id: number; result: unknown })
    expect(lines).toHaveLength(2)
    expect(lines[0]?.id).toBe(10)
    expect(lines[1]?.id).toBe(11)
    expect((lines[1]?.result as { structuredContent: { fileId: string } }).structuredContent.fileId).toBe(
      'df-1',
    )
  })
})
