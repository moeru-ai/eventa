import type { Hooks, Message, Peer, WSError } from 'crossws'

import type { CreateContextOptions, EventContext } from '../../../context'

import { createContext as createBaseContext } from '../../../context'
import { and, defineEventa, EventaFlowDirection, matchBy } from '../../../eventa'
import { isReceiveEvent } from '../../../invoke-shared'
import { createOutboundInner, restoreInner } from '../../internal'

export const wsConnectedEvent = defineEventa<{ id: string }>('eventa:adapters:websocket-global:connected')
export const wsDisconnectedEvent = defineEventa<{ id: string }>('eventa:adapters:websocket-global:disconnected')
export const wsErrorEvent = defineEventa<{ error: unknown }>('eventa:adapters:websocket-global:error')

/** Creates one Eventa Context shared by all connected H3 WebSocket peers. */
export interface H3GlobalAdapterOptions {
  /** Delivery deduplication and hop policy for the created Context. */
  context?: CreateContextOptions
}

/** Raw H3 WebSocket metadata exposed to global context Eventa listeners. */
export interface H3GlobalEmitOptions {
  raw: {
    error?: WSError
    message?: Message
    peer?: Peer
  }
}

export function createGlobalContext(options?: H3GlobalAdapterOptions): {
  websocketHandlers: Omit<Hooks, 'upgrade'>
  context: EventContext<undefined, H3GlobalEmitOptions>
} {
  const ctx = createBaseContext<undefined, H3GlobalEmitOptions>(options?.context)
  const peers = new Set<Peer>()
  ctx.on(and(
    matchBy(event => !('_flowDirection' in event) || !event._flowDirection || event._flowDirection === EventaFlowDirection.Outbound),
    matchBy('*'),
  ), (event, callOptions) => {
    const inner = createOutboundInner(event)
    if (!inner) {
      return
    }
    const data = JSON.stringify(inner)
    const targetPeer = callOptions?.raw?.peer
    if (isReceiveEvent(event)) {
      // RPC responses, errors, and stream-end frames belong only to the
      // requesting socket and must never broadcast to unrelated peers.
      if (targetPeer && peers.has(targetPeer)) {
        targetPeer.send(data)
      }
      return
    }
    if (targetPeer) {
      if (peers.has(targetPeer)) {
        targetPeer.send(data)
      }
      return
    }
    for (const peer of peers) {
      peer.send(data)
    }
  })

  return {
    websocketHandlers: {
      open(peer) {
        peers.add(peer)
        void ctx.emit(wsConnectedEvent, { id: peer.id }, { raw: { peer } }).catch(emitError => console.error('Failed to emit WebSocket open event:', emitError))
      },
      close(peer) {
        peers.delete(peer)
        void ctx.emit(wsDisconnectedEvent, { id: peer.id }, { raw: { peer } }).catch(emitError => console.error('Failed to emit WebSocket close event:', emitError))
      },
      error(peer, error) {
        console.error('WebSocket error:', error)
        void ctx.emit(wsErrorEvent, { error }, { raw: { peer, error } }).catch(emitError => console.error('Failed to emit WebSocket error:', emitError))
      },
      message(peer, message) {
        try {
          const inner = restoreInner(JSON.parse(message.text()))
          void ctx.emit(inner.eventa, inner.eventa.body, { raw: { peer, message } }).catch(emitError => console.error('Failed to emit WebSocket message:', emitError))
        }
        catch (error) {
          console.error('Failed to parse WebSocket message:', error)
          void ctx.emit(wsErrorEvent, { error }, { raw: { peer, message } }).catch(emitError => console.error('Failed to emit WebSocket parse error:', emitError))
        }
      },
      drain() {},
      ping() {},
      pong() {},
    },
    context: ctx,
  }
}
