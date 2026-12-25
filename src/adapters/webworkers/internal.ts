import type { EventaInner } from '../../internal'

import { EventaFlowDirection } from '../../eventa'
import { createAdapterInner, isAdapterInner, restoreInner as restoreAdapterInner } from '../internal'
import { isWorkerEventa, normalizeOnListenerParameters, workerErrorEvent } from './shared'

/**
 * Worker wire envelope carrying the explicit `__eventa` marker so shared
 * Workers and MessagePorts can distinguish Eventa traffic from foreign protocols.
 */
export interface WorkerInnerEventa<T = unknown> extends EventaInner<T> {
  __eventa: true
}

/**
 * Inbound copy of `workerErrorEvent` so local parse/transport errors notify
 * local subscribers without echoing back across `postMessage`.
 */
export const inboundWorkerErrorEvent = {
  ...workerErrorEvent,
  _flowDirection: EventaFlowDirection.Inbound,
}

export interface WebWorkerEventTargetLike {
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void
  start?: () => void
}

export function withRemoval<E extends Event = Event>(
  target: WebWorkerEventTargetLike,
  type: string,
  listener: (event: E) => void,
) {
  const eventListener: EventListener = event => listener(event as E)
  target.addEventListener(type, eventListener)
  return {
    remove: () => {
      target.removeEventListener(type, eventListener)
    },
  }
}

/**
 * Starts a `MessagePort` when present. Assigning `onmessage` implies `start()`,
 * whereas `addEventListener('message', ...)` requires calling `start()` explicitly.
 */
export function startMessagePort(target: WebWorkerEventTargetLike) {
  if (typeof target.start === 'function') {
    target.start()
  }
}

/**
 * Identifies messages intended for the Eventa webworker adapter so foreign
 * protocol traffic on a shared Worker or MessagePort is ignored silently,
 * while malformed Eventa envelopes still reach `restoreInner` and emit a parse error.
 */
export function isWorkerEventaMessage(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  if ('__eventa' in value && value.__eventa === true) {
    return true
  }

  if (isAdapterInner(value)) {
    return true
  }

  return 'deliveryId' in value && 'eventa' in value
}

/**
 * Creates the worker wire value without mutating the context-owned inner value.
 * Transfer metadata is removed from the Eventa body because the worker API
 * carries the transfer list out of band in `postMessage` options.
 */
export function createWorkerInnerEventa<Transfer = Transferable>(
  inner: EventaInner,
  options?: { transfer?: Transfer[] },
): { inner: WorkerInnerEventa, transfer?: Transfer[] } {
  // The worker wire body may differ from the application body, so construct a
  // new Eventa value while preserving routing identity and the original event.
  const clonedBody = typeof inner.eventa.body === 'object' && inner.eventa.body !== null
    ? { ...inner.eventa.body }
    : inner.eventa.body
  const eventa = { ...inner.eventa, body: clonedBody }
  const { body, transfer } = normalizeOnListenerParameters<Transfer>(eventa, options)
  return {
    inner: {
      ...createAdapterInner({ ...inner, eventa: { ...eventa, body } }),
      __eventa: true,
    },
    transfer,
  }
}

/** Restores the public worker-event body shape after transport deserialization. */
export function restoreInner(value: unknown): EventaInner {
  const inner = restoreAdapterInner(value)
  if (!isWorkerEventa(inner.eventa)) {
    return inner
  }
  return restoreAdapterInner({
    ...inner,
    eventa: { ...inner.eventa, body: { message: inner.eventa.body } },
  })
}
