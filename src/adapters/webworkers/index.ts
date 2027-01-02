import type { CreateContextOptions } from '../../context'
import type { WorkerContextExtensions } from './shared'

import { createContext as createBaseContext } from '../../context'
import { and, EventaFlowDirection, matchBy } from '../../eventa'
import { toError } from '../errors'
import { createOutboundInner } from '../internal'
import {
  createWorkerInnerEventa,
  inboundWorkerErrorEvent,
  isWorkerEventaMessage,
  restoreInner,
  startMessagePort,
  withRemoval,
} from './internal'

/** Creates an Eventa Context backed by a browser Worker or MessagePort. */
export interface WebWorkerAdapterOptions {
  /** Delivery deduplication and hop policy for the created Context. */
  context?: CreateContextOptions
  /**
   * Whether `error` and `messageerror` events abort the context and stop
   * sending. Disable on a shared Worker where another protocol's error should
   * not cancel Eventa invokes.
   * @default true
   */
  abortOnError?: boolean
}

/** Worker metadata and transferables available while emitting an Eventa. */
export interface WebWorkerEmitOptions {
  raw: { message?: MessageEvent, error?: ErrorEvent, messageError?: MessageEvent }
  transfer?: Transferable[]
}

export function createContext(worker: Worker | MessagePort, options?: WebWorkerAdapterOptions) {
  const { abortOnError = true } = options ?? {}
  const ctx = createBaseContext<WorkerContextExtensions, WebWorkerEmitOptions>(options?.context)
  const cleanupRemoval: Array<{ remove: () => void }> = []
  const stopSending = ctx.on(and(
    matchBy(event => !('_flowDirection' in event) || !event._flowDirection || event._flowDirection === EventaFlowDirection.Outbound),
    matchBy('*'),
  ), (event, emitOptions) => {
    const inner = createOutboundInner(event)
    if (!inner) {
      return
    }
    const outgoing = createWorkerInnerEventa(inner, emitOptions)
    if (outgoing.transfer != null) {
      worker.postMessage(outgoing.inner, { transfer: outgoing.transfer })
      return
    }
    worker.postMessage(outgoing.inner)
  })

  cleanupRemoval.push(withRemoval<MessageEvent>(worker, 'message', (event) => {
    if (!isWorkerEventaMessage(event.data)) {
      return
    }

    try {
      const inner = restoreInner(event.data)
      void ctx.emit(inner.eventa, inner.eventa.body, { raw: { message: event } }).catch(emitError => console.error('Failed to emit WebWorker message:', emitError))
    }
    catch (error) {
      console.error('Failed to parse WebWorker message:', error)
      void ctx.emit(inboundWorkerErrorEvent, { kind: 'parse', error: toError(error, 'eventa: webworker message parse error') }, { raw: { message: event } }).catch(emitError => console.error('Failed to emit WebWorker parse error:', emitError))
    }
  }))

  cleanupRemoval.push(withRemoval<ErrorEvent>(worker, 'error', (event) => {
    // Load, syntax, and runtime worker failures terminate pending invokes on dedicated workers.
    const error = toError(event, abortOnError ? 'eventa: invoke cancelled, webworker error' : 'eventa: webworker error')
    if (abortOnError) {
      stopSending()
      ctx.abort(error)
    }
    void ctx.emit(inboundWorkerErrorEvent, { kind: 'fatal', error }, { raw: { error: event } }).catch(emitError => console.error('Failed to emit WebWorker error:', emitError))
  }))

  cleanupRemoval.push(withRemoval<MessageEvent>(worker, 'messageerror', (event) => {
    // The transport cannot reconstruct the message, so dedicated workers abort pending invokes.
    const error = toError(event, abortOnError ? 'eventa: invoke cancelled, webworker messageerror' : 'eventa: webworker messageerror')
    if (abortOnError) {
      stopSending()
      ctx.abort(error)
    }
    void ctx.emit(inboundWorkerErrorEvent, { kind: 'messageerror', error, message: event }, { raw: { messageError: event } }).catch(emitError => console.error('Failed to emit WebWorker message error:', emitError))
  }))

  startMessagePort(worker)

  let disposed = false

  function dispose(reason?: unknown) {
    if (disposed) {
      return
    }
    disposed = true
    stopSending()
    // Reject pending invokes before removing listeners.
    ctx.abort(reason ?? new Error('eventa: invoke cancelled, webworker adapter disposed'))
    cleanupRemoval.forEach(removal => removal.remove())
  }

  return { context: ctx, dispose }
}

export { defineWorkerEventa, isWorkerEventa, workerErrorEvent } from './shared'
export type * from './shared'
