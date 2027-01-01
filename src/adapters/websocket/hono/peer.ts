import type { WSEvents } from 'hono/ws'

import type { CreateContextOptions } from '../../../context'
import type { HonoWsInvocableEventContext, HonoWsRawEventOptions } from './shared'

import { createContext as createBaseContext } from '../../../context'
import { and, EventaFlowDirection, matchBy } from '../../../eventa'
import { createOutboundInner, restoreInner } from '../../internal'
import { getConnectionKey, readMessageText } from './internal'
import { wsConnectedEvent, wsDisconnectedEvent, wsErrorEvent } from './shared'

export interface CreatePeerHooksOptions {
  /** Delivery deduplication and hop policy for each created Context. */
  context?: CreateContextOptions
  onContext?: (ctx: HonoWsInvocableEventContext) => void
}

export interface PeerHooksResult {
  hooks: WSEvents
}

/**
 * Creates Hono `WSEvents` hooks with one Eventa context per connected peer.
 *
 * Use when:
 * - A Hono route wants per-socket Eventa RPC handlers or per-peer fanout.
 *
 * Expects:
 * - The returned hooks are passed to Hono's `upgradeWebSocket(...)` helper.
 *
 * Returns:
 * - Hono websocket hooks. `options.onContext` receives the peer context after
 *   `onOpen`, when Hono exposes the `WSContext`.
 */
export function createPeerHooks(options: CreatePeerHooksOptions = {}): PeerHooksResult {
  const peers = new Map<unknown, { context: HonoWsInvocableEventContext, stopSending: () => void }>()

  const hooks: WSEvents = {
    onOpen(event, ws) {
      const ctx = createBaseContext<undefined, HonoWsRawEventOptions>(options.context)
      const stopSending = ctx.on(and(
        matchBy(eventa => !('_flowDirection' in eventa) || !eventa._flowDirection || eventa._flowDirection === EventaFlowDirection.Outbound),
        matchBy('*'),
      ), (eventa) => {
        const inner = createOutboundInner(eventa)
        if (inner) {
          ws.send(JSON.stringify(inner))
        }
      })

      peers.set(getConnectionKey(ws), { context: ctx, stopSending })
      void ctx.emit(wsConnectedEvent, undefined, { raw: { open: event, ws } }).catch(emitError => console.error('Failed to emit Hono WebSocket open event:', emitError))
      options.onContext?.(ctx)
    },

    onMessage(event, ws) {
      const entry = peers.get(getConnectionKey(ws))
      if (!entry) {
        return
      }
      const currentContext = entry.context

      void readMessageText(event.data)
        .then(message => restoreInner(JSON.parse(message)))
        .then(
          inner => currentContext.emit(inner.eventa, inner.eventa.body, { raw: { message: event, ws } }),
          (error) => {
            console.error('Failed to parse WebSocket message:', error)
            return currentContext.emit(wsErrorEvent, { error }, { raw: { message: event, ws } })
          },
        )
        .catch(emitError => console.error('Failed to emit Hono WebSocket message:', emitError))
    },

    onClose(event, ws) {
      const entry = peers.get(getConnectionKey(ws))
      if (!entry) {
        return
      }

      peers.delete(getConnectionKey(ws))
      entry.stopSending()
      entry.context.abort(new Error('eventa: invoke cancelled, hono websocket disconnected'))
      void entry.context.emit(wsDisconnectedEvent, undefined, { raw: { close: event, ws } }).catch(emitError => console.error('Failed to emit Hono WebSocket close event:', emitError))
    },

    onError(event, ws) {
      const entry = peers.get(getConnectionKey(ws))
      if (!entry) {
        return
      }

      peers.delete(getConnectionKey(ws))
      entry.stopSending()
      entry.context.abort(new Error('eventa: invoke cancelled, hono websocket error'))
      void entry.context.emit(wsErrorEvent, { error: event }, { raw: { error: event, ws } }).catch(emitError => console.error('Failed to emit Hono WebSocket error event:', emitError))
    },
  }

  return { hooks }
}
