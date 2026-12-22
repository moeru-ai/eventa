/* eslint-disable no-restricted-globals */
import type { CreateContextOptions, EventContext } from '../../../context'
import type { WorkerContextExtensions } from '../shared'

import { createContext as createBaseContext } from '../../../context'
import { and, EventaFlowDirection, matchBy } from '../../../eventa'
import { toError } from '../../errors'
import { createOutboundInner } from '../../internal'
import {
  createWorkerInnerEventa,
  inboundWorkerErrorEvent,
  isWorkerEventaMessage,
  restoreInner,
  startMessagePort,
  withRemoval,
} from '../internal'

/** Creates an Eventa Context backed by a worker-global message port. */
export interface WebWorkerSelfAdapterOptions {
  /** Delivery deduplication and hop policy for the created Context. */
  context?: CreateContextOptions
  /** Worker-compatible port used for messaging. @default self */
  messagePort?: Omit<Worker, 'close' | 'start'> | MessagePort
  /**
   * Whether `error` and `messageerror` events abort the context and stop
   * sending. Disable on a shared Worker where another protocol's error should
   * not cancel Eventa invokes.
   * @default true
   */
  abortOnError?: boolean
}

/** Worker-global metadata and transferables available while emitting an Eventa. */
export interface WebWorkerSelfEmitOptions {
  raw: { event?: unknown, error?: string | Event, messageError?: MessageEvent }
  transfer?: Transferable[]
}

export function createContext(options?: WebWorkerSelfAdapterOptions) {
  const { abortOnError = true } = options ?? {}
  const messagePort = options?.messagePort ?? self
  const ctx = createBaseContext<WorkerContextExtensions, WebWorkerSelfEmitOptions>(options?.context) as EventContext<WorkerContextExtensions, WebWorkerSelfEmitOptions>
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
      messagePort.postMessage(outgoing.inner, { transfer: outgoing.transfer })
      return
    }
    messagePort.postMessage(outgoing.inner)
  })

  cleanupRemoval.push(withRemoval<MessageEvent>(messagePort, 'message', (event) => {
    if (!isWorkerEventaMessage(event.data)) {
      return
    }

    try {
      const inner = restoreInner(event.data)
      void ctx.emit(inner.eventa, inner.eventa.body, { raw: { event } }).catch(emitError => console.error('Failed to emit WebWorker message:', emitError))
    }
    catch (error) {
      console.error('Failed to parse WebWorker message:', error)
      void ctx.emit(inboundWorkerErrorEvent, { kind: 'parse', error: toError(error, 'eventa: webworker message parse error') }, { raw: { event } }).catch(emitError => console.error('Failed to emit WebWorker parse error:', emitError))
    }
  }))

  cleanupRemoval.push(withRemoval<ErrorEvent>(messagePort, 'error', (event) => {
    // A fatal worker-side error terminates invokes owned by this context on dedicated workers.
    const error = toError(event, abortOnError ? 'eventa: invoke cancelled, webworker self error' : 'eventa: webworker self error')
    if (abortOnError) {
      stopSending()
      ctx.abort(error)
    }
    void ctx.emit(inboundWorkerErrorEvent, { kind: 'fatal', error }, { raw: { error: event } }).catch(emitError => console.error('Failed to emit WebWorker error:', emitError))
  }))

  cleanupRemoval.push(withRemoval<MessageEvent>(messagePort, 'messageerror', (event) => {
    // The transport cannot reconstruct the message, so dedicated workers abort pending invokes.
    const error = toError(event, abortOnError ? 'eventa: invoke cancelled, webworker self messageerror' : 'eventa: webworker self messageerror')
    if (abortOnError) {
      stopSending()
      ctx.abort(error)
    }
    void ctx.emit(inboundWorkerErrorEvent, { kind: 'messageerror', error, message: event }, { raw: { messageError: event } }).catch(emitError => console.error('Failed to emit WebWorker message error:', emitError))
  }))

  startMessagePort(messagePort)

  let disposed = false

  function dispose(reason?: unknown) {
    if (disposed) {
      return
    }
    disposed = true
    stopSending()
    // Reject pending invokes before removing listeners.
    ctx.abort(reason ?? new Error('eventa: invoke cancelled, webworker self adapter disposed'))
    cleanupRemoval.forEach(removal => removal.remove())
  }

  return { context: ctx, dispose }
}

export { workerErrorEvent } from '../shared'
export type { AdapterErrorKind, AdapterErrorPayload } from '../shared'
