import type { Hooks, Message, Peer } from 'crossws'

import type { CreateContextOptions, EventContext } from '../../../context'

import { createContext as createBaseContext } from '../../../context'
import { and, defineEventa, EventaFlowDirection, matchBy } from '../../../eventa'
import { createOutboundInner, restoreInner } from '../../internal'

export const wsConnectedEvent = defineEventa<{ id: string }>('eventa:adapters:websocket-peer:connected')
export const wsDisconnectedEvent = defineEventa<{ id: string }>('eventa:adapters:websocket-peer:disconnected')
export const wsErrorEvent = defineEventa<{ error: unknown }>('eventa:adapters:websocket-peer:error')

/** Creates an Eventa Context for one H3 WebSocket peer. */
export interface H3PeerAdapterOptions {
  /** Delivery deduplication and hop policy for the created Context. */
  context?: CreateContextOptions
}

export function createPeerContext(peer: Peer, options?: H3PeerAdapterOptions): {
  hooks: Pick<Hooks, 'message' | 'close' | 'error'>
  context: EventContext<undefined, { raw: { message: Message } }>
} {
  interface EmitOptions { raw: { message: Message } }
  const peerId = peer.id
  const ctx = createBaseContext<undefined, EmitOptions>(options?.context)
  const stopSending = ctx.on(and(
    matchBy(event => !('_flowDirection' in event) || !event._flowDirection || event._flowDirection === EventaFlowDirection.Outbound),
    matchBy('*'),
  ), (event) => {
    const inner = createOutboundInner(event)
    if (inner) {
      peer.send(JSON.stringify(inner))
    }
  })

  return {
    hooks: {
      message(incomingPeer, message) {
        // crossws invokes shared hooks for every peer; this context owns one peer.
        if (incomingPeer.id !== peerId) {
          return
        }
        try {
          const inner = restoreInner(JSON.parse(message.text()))
          void ctx.emit(inner.eventa, inner.eventa.body, { raw: { message } }).catch(emitError => console.error('Failed to emit WebSocket peer message:', emitError))
        }
        catch (error) {
          // Per-message parse failures are recoverable and do not end the peer lifetime.
          console.error('Failed to parse WebSocket message:', error)
          void ctx.emit(wsErrorEvent, { error }, { raw: { message } }).catch(emitError => console.error('Failed to emit WebSocket peer parse error:', emitError))
        }
      },
      close(incomingPeer, details) {
        // crossws invokes shared hooks for every peer; ignore other peer closures.
        if (incomingPeer.id !== peerId) {
          return
        }
        const reasonText = details.reason ? ` (${details.reason})` : ''
        // Reject server-side invokes that would otherwise wait on a closed peer.
        stopSending()
        ctx.abort(new Error(`eventa: invoke cancelled, peer disconnected${reasonText}`))
        void ctx.emit(wsDisconnectedEvent, { id: peerId }).catch(emitError => console.error('Failed to emit WebSocket peer close event:', emitError))
      },
      error(incomingPeer, error) {
        if (incomingPeer.id !== peerId) {
          return
        }
        stopSending()
        ctx.abort(error instanceof Error ? error : new Error('eventa: invoke cancelled, peer error'))
        void ctx.emit(wsErrorEvent, { error }).catch(emitError => console.error('Failed to emit WebSocket peer error:', emitError))
      },
    },
    context: ctx,
  }
}

export interface PeerContext { peer: Peer, context: EventContext<undefined, { raw: { message: Message } }> }

/** Options for {@link createPeerHooks}. */
export interface H3PeerHooksOptions extends H3PeerAdapterOptions {
  /** Called when a peer opens and its isolated Eventa context is ready. */
  onContext?: (peerContext: PeerContext) => void
}

export function createPeerHooks(options?: H3PeerHooksOptions): { hooks: Partial<Hooks>, untilLeastOneConnected: Promise<PeerContext> } {
  let resolveFirst: ((value: PeerContext) => void) | undefined
  const untilLeastOneConnected = new Promise<PeerContext>((resolve) => {
    resolveFirst = resolve
  })
  const peerHooks = new Map<string, Pick<Hooks, 'message' | 'close' | 'error'>>()

  const hooks: Pick<Hooks, 'open' | 'message' | 'close' | 'error'> = {
    open: (peer) => {
      const peerContext = createPeerContext(peer, options?.context ? { context: options.context } : undefined)
      const entry: PeerContext = { peer, context: peerContext.context }
      peerHooks.set(peer.id, peerContext.hooks)
      options?.onContext?.(entry)
      if (resolveFirst) {
        const resolve = resolveFirst
        resolveFirst = undefined
        resolve(entry)
      }
    },
    message: (peer, msg) => peerHooks.get(peer.id)?.message?.(peer, msg),
    close: (peer, details) => {
      const entry = peerHooks.get(peer.id)
      if (!entry) {
        return
      }
      peerHooks.delete(peer.id)
      return entry.close?.(peer, details)
    },
    error: (peer, err) => {
      const entry = peerHooks.get(peer.id)
      if (!entry) {
        return
      }
      peerHooks.delete(peer.id)
      return entry.error?.(peer, err)
    },
  }

  return { hooks, untilLeastOneConnected }
}
