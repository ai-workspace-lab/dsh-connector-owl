import { createElement, type ReactElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { OwlStatusCard } from './OwlStatusCard.js'
import { OWL_STATUS_CARD_CSS } from './styles.js'

export * from './OwlStatusCard.js'
export * from '../types.js'

interface ClientSlotsLike {
  inject(slotName: string, factory: () => () => void): () => void
  register(
    options: Record<string, unknown>,
    component: (props: Record<string, unknown>) => ReactElement | null,
  ): () => void
}

interface ClientContextLike {
  readonly slots?: ClientSlotsLike
  effect(fn: () => (() => void) | void, label?: string): void
}

export const inject = ['slots']

export function apply(ctx: Context): void {
  const client = ctx as unknown as ClientContextLike
  const slots = client.slots
  if (!slots) {
    return
  }

  if (typeof document !== 'undefined') {
    client.effect(() => {
      const styleEl = document.createElement('style')
      styleEl.dataset.plugin = '@ai-workspace-lab/dsh-connector-owl'
      styleEl.textContent = OWL_STATUS_CARD_CSS
      document.head.appendChild(styleEl)
      return () => {
        styleEl.remove()
      }
    }, 'dsh-connector-owl: stylesheet')
  }

  slots.inject('bot-team.status-cards', () =>
    slots.register(
      {
        name: 'bot-team.status-cards',
        id: 'connector-owl-status',
        order: 20,
      },
      () => createElement(OwlStatusCard),
    ),
  )
}
