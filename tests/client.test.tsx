import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import * as clientPlugin from '../src/client/index.js'
import { OwlStatusCard } from '../src/client/OwlStatusCard.js'

describe('dsh-connector-owl client UI', () => {
  it('renders OwlStatusCard SSR HTML with Vault path, CLI status, cached count, and action buttons', () => {
    const html = renderToStaticMarkup(
      createElement(OwlStatusCard, {
        initialStatus: {
          owlCliDetected: true,
          owlVersion: '2.0.0',
          vaultConfigured: true,
          vaultPath: 'kv/observability/datakit/hk-commercial',
          credentialsReady: true,
          credentialSource: 'vault',
          endpointHost: 'openapi.guance.com',
          cachedToolsCount: 12,
          lastSyncedAt: '2026-12-02T10:00:00.000Z',
        },
      }),
    )

    expect(html).toContain('观测云 Owl 连接器')
    expect(html).toContain('@ai-workspace-lab/dsh-connector-owl')
    expect(html).toContain('owl CLI 已就绪 (2.0.0)')
    expect(html).toContain('Vault 已连接')
    expect(html).toContain('已就绪 (Vault KV v2)')
    expect(html).toContain('kv/observability/datakit/hk-commercial')
    expect(html).toContain('openapi.guance.com')
    expect(html).toContain('>12<')
    expect(html).toContain('刷新')
    expect(html).toContain('配置')
    expect(html).toContain('同步 Owl 目录')
  })

  it('renders unconfigured / missing CLI state cleanly with zero tokens and exposes config drawer', () => {
    const html = renderToStaticMarkup(
      createElement(OwlStatusCard, {
        initialStatus: {
          owlCliDetected: false,
          vaultConfigured: true,
          vaultPath: 'kv/observability/datakit/hk-commercial',
          credentialsReady: false,
          credentialSource: 'none',
          credentialWarning: 'Vault secret at kv/observability/datakit/hk-commercial is missing OWL_TOKEN',
          cachedToolsCount: 0,
        },
        defaultConfigOpen: true,
      }),
    )

    expect(html).toContain('未检测到 owl CLI')
    expect(html).toContain('Vault 已连接')
    expect(html).toContain('missing OWL_TOKEN')
    expect(html).toContain('kv/observability/datakit/hk-commercial')
    expect(html).toContain('同步 Owl 目录')
    expect(html).toContain('data-owl-config-form="true"')
    expect(html).toContain('保存配置')
    expect(html).toContain('OWL_TEMP_CODE')
    expect(html).not.toContain('hvs.')
  })

  it('mounts clientPlugin in a real Cordis Context with MockSlots and registers bot-team.status-cards', async () => {
    expect(clientPlugin.inject).toEqual(['slots'])

    const ctx = new Context()
    const registered: Array<{
      options: Record<string, unknown>
      component: (props: Record<string, unknown>) => ReactElement | null
    }> = []

    class MockSlots extends Service {
      constructor(c: Context) {
        super(c, 'slots')
      }

      inject(_slotName: string, factory: () => () => void) {
        return factory()
      }

      register(
        options: Record<string, unknown>,
        component: (props: Record<string, unknown>) => ReactElement | null,
      ) {
        registered.push({ options, component })
        return () => {}
      }
    }

    ctx.plugin(MockSlots)
    ctx.plugin(clientPlugin)
    await new Promise((resolve) => setTimeout(resolve, 20))

    const entry = registered.find(
      (item) =>
        item.options.name === 'bot-team.status-cards' &&
        item.options.id === 'connector-owl-status',
    )
    expect(entry).toBeDefined()
    expect(entry?.options.order).toBe(20)

    const rendered = renderToStaticMarkup(entry!.component({})!)
    expect(rendered).toContain('观测云 Owl 连接器')
    expect(rendered).toContain('同步 Owl 目录')
  })

  it('renders cli-profile DPoP credential status cleanly', () => {
    const html = renderToStaticMarkup(
      createElement(OwlStatusCard, {
        initialStatus: {
          owlCliDetected: true,
          vaultConfigured: true,
          vaultPath: 'kv/observability/datakit/hk-commercial',
          credentialsReady: true,
          credentialSource: 'cli-profile',
          endpointHost: 'cn6-owl-api.guance.one',
          cachedToolsCount: 83,
        },
      }),
    )
    expect(html).toContain('已就绪 (本机 Owl Profile / DPoP)')
    expect(html).toContain('cn6-owl-api.guance.one')
  })
})
