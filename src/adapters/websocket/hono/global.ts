import type { WSContext, WSEvents } from 'hono/ws'

import type { CreateContextOptions } from '../../../context'
import type { HonoWsEventContext, HonoWsRawEventOptions } from './shared'

import { createContext as createBaseContext } from '../../../context'
import { and, EventaFlowDirection, matchBy } from '../../../eventa'
import { isReceiveEvent } from '../../../invoke-shared'
import { createOutboundInner, restoreInner } from '../../internal'
import { getConnectionKey, readMessageText } from './internal'
import { wsConnectedEvent, wsDisconnectedEvent, wsErrorEvent } from './shared'

export interface GlobalHooksResult {
  context: HonoWsEventContext
  hooks: WSEvents
}

export interface CreateGlobalHooksOptions {
  /** Delivery deduplication and hop policy for the created Context. */
  context?: CreateContextOptions
}

/**
 * Creates Hono `WSEvents` hooks backed by one shared broadcasting context.
 *
 * Use when:
 * - A server needs one Eventa context that broadcasts outbound events to every
 *   connected Hono WebSocket peer.
 *
 * Expects:
 * - Connected peers accept the standard Eventa websocket JSON wire format.
 *
 * Returns:
 * - A shared context plus Hono websocket hooks.
 */
export function createGlobalHooks(options: CreateGlobalHooksOptions = {}): GlobalHooksResult {
  const context = createBaseContext<undefined, HonoWsRawEventOptions>(options.context)
  const peers = new Map<unknown, WSContext>()

  context.on(and(
    matchBy(event => !('_flowDirection' in event) || !event._flowDirection || event._flowDirection === EventaFlowDirection.Outbound),
    matchBy('*'),
  ), (event, callOptions) => {
    const inner = createOutboundInner(event)
    if (!inner) {
      return
    }
    const data = JSON.stringify(inner)
    const targetWs = callOptions?.raw?.ws
    if (isReceiveEvent(event)) {
      // RPC responses, errors, and stream-end frames belong only to the
      // requesting socket and must never broadcast to unrelated peers.
      if (targetWs && peers.has(getConnectionKey(targetWs))) {
        targetWs.send(data)
      }
      return
    }
    if (targetWs) {
      if (peers.has(getConnectionKey(targetWs))) {
        targetWs.send(data)
      }
      return
    }
    for (const peer of peers.values()) {
      peer.send(data)
    }
  })

  const hooks: WSEvents = {
    onOpen(event, ws) {
      peers.set(getConnectionKey(ws), ws)
      void context.emit(wsConnectedEvent, undefined, { raw: { open: event, ws } }).catch(emitError => console.error('Failed to emit Hono WebSocket open event:', emitError))
    },

    onMessage(event, ws) {
      void readMessageText(event.data)
        .then(message => restoreInner(JSON.parse(message)))
        .then(
          inner => context.emit(inner.eventa, inner.eventa.body, { raw: { message: event, ws } }),
          (error) => {
            console.error('Failed to parse WebSocket message:', error)
            return context.emit(wsErrorEvent, { error }, { raw: { message: event, ws } })
          },
        )
        .catch(emitError => console.error('Failed to emit Hono WebSocket message:', emitError))
    },

    onClose(event, ws) {
      peers.delete(getConnectionKey(ws))
      void context.emit(wsDisconnectedEvent, undefined, { raw: { close: event, ws } }).catch(emitError => console.error('Failed to emit Hono WebSocket close event:', emitError))
    },

    onError(event, ws) {
      void context.emit(wsErrorEvent, { error: event }, { raw: { error: event, ws } }).catch(emitError => console.error('Failed to emit Hono WebSocket error:', emitError))
    },
  }

  return { context, hooks }
}
