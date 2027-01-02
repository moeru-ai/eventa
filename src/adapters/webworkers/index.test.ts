/// <reference types="vitest" />
/// <reference types="vite/client" />

import type { Mock } from 'vitest'

import { describe, expect, it, vi } from 'vitest'

import { createContext, defineWorkerEventa, workerErrorEvent } from '.'
import { createUntilTriggered } from '../..'
import { linkChannel } from '../../channel'
import { createContext as createBaseContext } from '../../context'
import { defineEventa } from '../../eventa'
import { defineInvoke, defineInvokeHandler } from '../../invoke'
import { defineInvokeEventa, InvokeEventType } from '../../invoke-shared'

import '@vitest/web-worker'

describe('web workers', async () => {
  it('should handle web worker events', async () => {
    const worker = new Worker(new URL('./worker/test-worker.ts', import.meta.url), { type: 'module' })
    const { context: ctx } = createContext(worker)

    const invokeEvents = defineInvokeEventa<{ output: string }, { input: string }>('test-worker-invoke')
    const input = defineInvoke(ctx, invokeEvents)

    const res = await input({ input: 'Hello, Worker!' })
    expect(res.output).toBe('Worker received: Hello, Worker!')
  })

  it('should be able to invoke over post message with transfer', async () => {
    const worker = new Worker(new URL('./worker/test-worker.ts', import.meta.url), { type: 'module' })
    const { context: ctx } = createContext(worker)

    const invokeEvents = defineInvokeEventa<{ output: string }, { input: { message: string, data: ArrayBuffer } }>('test-worker-with-transfer-invoke')
    const input = defineInvoke(ctx, invokeEvents)

    const buffer = new ArrayBuffer(16)
    const res = await input({ input: { message: 'Hello, Worker!', data: buffer } }, { transfer: [buffer] })
    expect(res.output).toBe('Worker received: Hello, Worker!, 16 bytes')
  })

  it('should be able to handle invoke from worker', async () => {
    const worker = new Worker(new URL('./worker/test-worker.ts', import.meta.url), { type: 'module' })
    const { context: ctx } = createContext(worker)

    const invokeFromWorkerThreadEvents = defineInvokeEventa<Promise<{ output: string }>>('test-worker-from-worker-invoke')
    const input = defineInvoke(ctx, invokeFromWorkerThreadEvents)

    const invokeFromWorkerThreadForMainThread = defineInvokeEventa<{ output: string }, { input: string }>('test-worker-from-worker-invoke-for-main-thread')
    defineInvokeHandler(ctx, invokeFromWorkerThreadForMainThread, ({ input }) => ({ output: `Worker received: ${input}` }))

    const res = await input()
    expect(res.output).toBe('Worker received: Hello from worker thread!')
  })

  it('should be able to handle invoke from worker with transfer', async () => {
    const worker = new Worker(new URL('./worker/test-worker.ts', import.meta.url), { type: 'module' })
    const { context: ctx } = createContext(worker)

    const invokeFromWorkerThreadWithTransferEvents = defineInvokeEventa<Promise<{ output: string }>>('test-worker-from-worker-invoke-with-transfer')
    const input = defineInvoke(ctx, invokeFromWorkerThreadWithTransferEvents)

    const invokeFromWorkerThreadForMainThreadWithTransfer = defineInvokeEventa<{ output: string }, { input: { message: string, data: ArrayBuffer } }>('test-worker-from-worker-invoke-for-main-thread-with-transfer')
    defineInvokeHandler(ctx, invokeFromWorkerThreadForMainThreadWithTransfer, ({ input }) => ({ output: `Worker received: ${input.message}, ${input.data.byteLength} bytes` }))

    const res = await input()
    expect(res.output).toBe('Worker received: Hello from worker thread with transfer!, 32 bytes')
  })

  it('should be able to handle invoke from worker that returns transfer', async () => {
    const worker = new Worker(new URL('./worker/test-worker.ts', import.meta.url), { type: 'module' })
    const { context: ctx } = createContext(worker)

    const invokeReturnsTransfer = defineInvokeEventa<{ output: string, buffer: ArrayBuffer }>('test-worker-from-worker-invoke-returns-transfer')
    const input = defineInvoke(ctx, invokeReturnsTransfer)

    const res = await input()
    expect(res.output).toBe('Hello from worker thread!')
    expect(res.buffer).toBeInstanceOf(ArrayBuffer)
    expect((res.buffer as ArrayBuffer).byteLength).toBe(32)
  })

  it('coexists with other protocols on the same Worker without clobbering handlers or emitting errors', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const worker = new Worker(new URL('./worker/test-worker-coexist.ts', import.meta.url), { type: 'module' })
      const rawMessages: unknown[] = []

      // Register a handler via onmessage BEFORE Eventa attaches.
      const originalOnMessage = (event: MessageEvent) => {
        if (event.data && typeof event.data === 'object' && event.data.protocol === 'other') {
          rawMessages.push(event.data)
        }
      }
      worker.onmessage = originalOnMessage

      const { context: ctx, dispose } = createContext(worker)
      const errors: unknown[] = []
      ctx.on(workerErrorEvent, event => errors.push(event.body))

      // Existing onmessage handler must not have been overwritten.
      expect(worker.onmessage).toBe(originalOnMessage)

      // Another protocol assigning onmessage AFTER Eventa attaches must not disconnect Eventa.
      const laterRawMessages: unknown[] = []
      worker.onmessage = (event: MessageEvent) => {
        if (event.data && typeof event.data === 'object' && event.data.protocol === 'other') {
          laterRawMessages.push(event.data)
        }
      }

      // Exchange foreign protocol message.
      const gotRawReply = new Promise<void>((resolve) => {
        const onReply = (event: MessageEvent) => {
          if (event.data?.protocol === 'other' && event.data.echo === 'ping-1') {
            worker.removeEventListener('message', onReply)
            resolve()
          }
        }
        worker.addEventListener('message', onReply)
      })
      worker.postMessage({ protocol: 'other', value: 'ping-1' })
      await gotRawReply

      // Exchange Eventa invoke on the exact same Worker.
      const invokeEvents = defineInvokeEventa<{ output: string }, { input: string }>('test-worker-coexist-invoke')
      const invoke = defineInvoke(ctx, invokeEvents)
      const res = await invoke({ input: 'hello' })

      expect(res.output).toBe('Eventa received: hello')
      expect(laterRawMessages).toEqual([{ protocol: 'other', echo: 'ping-1' }])
      expect(errors).toEqual([])
      expect(consoleErrorSpy).not.toHaveBeenCalled()

      // Dispose removes Eventa listeners while keeping the other protocol functional.
      expect(typeof dispose).toBe('function')
      dispose()

      const gotRawReplyAfterDispose = new Promise<void>((resolve) => {
        const onReply = (event: MessageEvent) => {
          if (event.data?.protocol === 'other' && event.data.echo === 'ping-2') {
            worker.removeEventListener('message', onReply)
            resolve()
          }
        }
        worker.addEventListener('message', onReply)
      })
      worker.postMessage({ protocol: 'other', value: 'ping-2' })
      await gotRawReplyAfterDispose
      expect(laterRawMessages).toEqual([
        { protocol: 'other', echo: 'ping-1' },
        { protocol: 'other', echo: 'ping-2' },
      ])

      await worker.terminate()
    }
    finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it('should handle errors worker thread throws errors', async () => {
    const worker = new Worker(new URL('./worker/test-worker-errored.ts', import.meta.url), { type: 'module' })
    const { context: ctx } = createContext(worker)

    const loadedEventa = defineEventa<string>('test-worker-loaded-event')

    const until = createUntilTriggered(() => {})
    const loadedHandler = vi.fn()
    ctx.on(loadedEventa, (payload) => {
      until.handler()
      loadedHandler(payload)
    })

    await until.promise
    expect(loadedHandler).toHaveBeenCalled()
    expect(loadedHandler.mock.calls[0][0]).toStrictEqual({
      _flowDirection: 'inbound',
      body: 'loaded',
      id: 'test-worker-loaded-event',
      type: 'event',
    })

    const invokeEvents = defineInvokeEventa<{ output: string }, { input: string }>('test-worker-invoke')
    const invoke = defineInvoke(ctx, invokeEvents)
    await expect(invoke({ input: 'Hello, Worker!' }))
      .rejects
      // TODO(@nekomeowww): currently, the ErrorEvent thrown by @vitest/web-worker does not
      // properly imply `ErrorEvent` (https://developer.mozilla.org/en-US/docs/Web/API/ErrorEvent) defined
      // here with `message`, `filename`, `lineno`, `colno`, `error` properties.
      // The thrown message contains un-assert-able string, so we just use toThrow here.
      .toThrow()

    await worker.terminate()
  })

  it('should be able to post message with transfer', async () => {
    const target = new EventTarget()
    const postMessage = vi.fn()
    const worker = Object.assign(target, {
      postMessage,
      terminate: vi.fn(),
      onmessage: vi.fn(),
      onerror: null,
      onmessageerror: null,
    }) as unknown as Worker
    const { context: ctx } = createContext(worker)
    const eventa = defineWorkerEventa('worker-transfer')

    const buffer = new ArrayBuffer(8)
    ctx.emit(eventa, { message: buffer, transfer: [buffer] }, { raw: { message: {} as MessageEvent } })

    {
      const postMessageMock = worker.postMessage as unknown as Mock

      expect(postMessageMock).toHaveBeenCalled()
      expect(postMessageMock.mock.calls[0][0]).toHaveProperty('__eventa', true)
      expect(postMessageMock.mock.calls[0][0]).toHaveProperty('deliveryId')
      expect(postMessageMock.mock.calls[0][0]).toHaveProperty('hopsRemaining', 31)
      expect(postMessageMock.mock.calls[0][0].eventa).toHaveProperty('id', 'worker-transfer')
      expect(postMessageMock.mock.calls[0][0].eventa).toHaveProperty('type', 'event')
      expect(postMessageMock.mock.calls[0][0].eventa).toHaveProperty('_workerTransfer', true)
      expect(postMessageMock.mock.calls[0][0]).toHaveProperty('id', postMessageMock.mock.calls[0][0].deliveryId)
      expect(postMessageMock.mock.calls[0][0]).toHaveProperty('type', 'worker-transfer')
      expect(postMessageMock.mock.calls[0][0].payload).toEqual(postMessageMock.mock.calls[0][0].eventa)

      expect(postMessageMock.mock.calls[0][1]).toHaveProperty('transfer')
      expect((postMessageMock.mock.calls[0][1].transfer as Transferable[]).length).toBe(1)
      expect((postMessageMock.mock.calls[0][1].transfer as Transferable[])[0]).toBeInstanceOf(ArrayBuffer)
    }

    const onHandler = vi.fn()
    const inboundEvent = defineWorkerEventa<ArrayBuffer>('worker-transfer-inbound')
    ctx.on(inboundEvent, onHandler)

    const messageEvent = new MessageEvent('message', {
      data: {
        deliveryId: 'worker-transfer-inbound-delivery',
        hopsRemaining: 31,
        eventa: { ...inboundEvent, body: buffer },
      },
    })
    worker.dispatchEvent(messageEvent)

    // eslint-disable-next-line no-lone-blocks
    {
      expect(onHandler).toHaveBeenCalled()
      expect(onHandler.mock.calls[0][0]).toHaveProperty('body')
      expect(onHandler.mock.calls[0][0].body).toHaveProperty('message')
      expect(onHandler.mock.calls[0][0].body.message).toBeInstanceOf(ArrayBuffer)
      expect(onHandler.mock.calls[0][0].body.message).toBe(buffer)
      expect(onHandler.mock.calls[0][0].body.transfer).toBeUndefined()
      expect(onHandler.mock.calls[0][1]).toHaveProperty('raw')
      expect(onHandler.mock.calls[0][1].raw).toHaveProperty('message')
    }
  })

  // ROOT CAUSE:
  //
  // Worker transfer normalization deleted nested invokeResponse metadata from
  // the shared Eventa body. A later fan-out port then observed a value already
  // changed by the worker adapter.
  //
  // Normalization now derives the worker wire body without mutating the inner
  // value owned by the context.
  it('does not mutate an invoke response shared with a channel fan-out', async () => {
    const worker = {
      postMessage: vi.fn(),
      terminate: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
      onmessage: vi.fn(),
      onerror: null,
      onmessageerror: null,
    } satisfies Worker
    const { context } = createContext(worker as Worker)
    const observer = createBaseContext()
    const link = linkChannel(context, observer)
    const buffer = new ArrayBuffer(8)
    const response = {
      invokeId: 'invoke-id',
      content: {
        response: { value: 'ok' },
        invokeResponse: { transfer: [buffer] },
      },
    }
    const responseEvent = {
      ...defineEventa<typeof response>('worker:fan-out-response-receive-invoke-id'),
      invokeType: InvokeEventType.ReceiveEvent,
    }
    let observed: unknown
    observer.on(responseEvent, (event) => {
      observed = event.body
    })

    await context.emit(responseEvent, response)

    expect(observed).toEqual(response)
    expect(response.content.invokeResponse).toEqual({ transfer: [buffer] })
    expect(worker.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        eventa: expect.objectContaining({ body: { invokeId: 'invoke-id', content: { value: 'ok' } } }),
      }),
      { transfer: [buffer] },
    )
    link.dispose()
  })

  it('ignores foreign messages cleanly while reporting malformed Eventa envelopes', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const target = new EventTarget()
      const postMessage = vi.fn()
      const worker = Object.assign(target, {
        postMessage,
        terminate: vi.fn(),
        onmessage: null,
        onerror: null,
        onmessageerror: null,
      }) as unknown as Worker

      const { context: ctx } = createContext(worker)
      const errors: Array<{ kind: string, error: Error }> = []
      ctx.on(workerErrorEvent, (event) => {
        if (event.body) {
          errors.push(event.body)
        }
      })

      // Foreign protocol payloads (birpc, comlink, plain postMessage, primitives) must be ignored.
      const foreignPayloads = [
        { t: 'q', i: '1', m: 'hello', a: [] },
        { id: '1', type: 'GET', path: ['foo'] },
        { id: '1', type: 'custom', payload: { ok: true } },
        'plain-string',
        42,
        null,
        undefined,
        new ArrayBuffer(4),
      ]
      for (const data of foreignPayloads) {
        worker.dispatchEvent(new MessageEvent('message', { data }))
      }

      expect(errors).toEqual([])
      expect(consoleErrorSpy).not.toHaveBeenCalled()

      // Malformed Eventa envelopes (marked with __eventa: true or EventaInner-shaped) must report parse errors.
      worker.dispatchEvent(new MessageEvent('message', {
        data: { __eventa: true, deliveryId: 123 },
      }))
      worker.dispatchEvent(new MessageEvent('message', {
        data: { deliveryId: 'missing-hops', eventa: { id: 'foo' } },
      }))

      expect(errors).toHaveLength(2)
      expect(errors[0].kind).toBe('parse')
      expect(errors[0].error).toBeInstanceOf(Error)
      expect(errors[1].kind).toBe('parse')
      expect(errors[1].error).toBeInstanceOf(Error)
      expect(consoleErrorSpy).toHaveBeenCalledTimes(2)
      // Local parse errors must not be echoed back over postMessage.
      expect(postMessage).not.toHaveBeenCalled()

      // Backward compatibility: valid legacy beta.13 frame without __eventa marker is still accepted.
      const legacyEvent = defineEventa<{ value: number }>('test-legacy-frame')
      const legacyReceived = vi.fn()
      ctx.on(legacyEvent, legacyReceived)
      worker.dispatchEvent(new MessageEvent('message', {
        data: {
          id: 'legacy-delivery-id',
          type: 'test-legacy-frame',
          payload: { ...legacyEvent, body: { value: 42 } },
        },
      }))
      expect(legacyReceived).toHaveBeenCalledTimes(1)
      expect(legacyReceived.mock.calls[0][0].body).toEqual({ value: 42 })
    }
    finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it('dispose removes all listeners, stops outgoing messages, and aborts pending invokes', async () => {
    const target = new EventTarget()
    const postMessage = vi.fn()
    const addSpy = vi.spyOn(target, 'addEventListener')
    const removeSpy = vi.spyOn(target, 'removeEventListener')
    const worker = Object.assign(target, {
      postMessage,
      terminate: vi.fn(),
      onmessage: null,
      onerror: null,
      onmessageerror: null,
    }) as unknown as Worker

    const { context: ctx, dispose } = createContext(worker)
    const inboundEvent = defineEventa<string>('test-dispose-inbound')
    const outboundEvent = defineEventa<string>('test-dispose-outbound')
    const received = vi.fn()
    ctx.on(inboundEvent, received)

    const invokeEvents = defineInvokeEventa<string, string>('test-dispose-invoke')
    const invoke = defineInvoke(ctx, invokeEvents)
    const pendingInvoke = invoke('hello')
    postMessage.mockClear()

    expect(typeof dispose).toBe('function')
    const customReason = new Error('custom dispose reason')
    dispose(customReason)
    // Calling dispose twice is safe.
    dispose()

    await expect(pendingInvoke).rejects.toThrow('custom dispose reason')

    // Every registered listener type was removed.
    expect(removeSpy).toHaveBeenCalledTimes(addSpy.mock.calls.length)

    // Outgoing emits no longer call postMessage.
    await ctx.emit(outboundEvent, 'after-dispose')
    expect(postMessage).not.toHaveBeenCalled()

    // Inbound messages are no longer delivered to Eventa.
    target.dispatchEvent(new MessageEvent('message', {
      data: {
        __eventa: true,
        deliveryId: 'after-dispose-delivery',
        hopsRemaining: 31,
        eventa: { ...inboundEvent, body: 'ignored' },
      },
    }))
    expect(received).not.toHaveBeenCalled()
  })

  it('keeps invokes alive on shared Worker errors when abortOnError is false', async () => {
    const target = new EventTarget()
    const postMessage = vi.fn()
    const worker = Object.assign(target, {
      postMessage,
      terminate: vi.fn(),
      onmessage: null,
      onerror: null,
      onmessageerror: null,
    }) as unknown as Worker

    const { context: ctx, dispose } = createContext(worker, { abortOnError: false })
    const errors: Array<{ kind: string, error: Error }> = []
    ctx.on(workerErrorEvent, (event) => {
      if (event.body) {
        errors.push(event.body)
      }
    })

    const externalErrorListener = vi.fn()
    worker.addEventListener('error', externalErrorListener)

    target.dispatchEvent(new Event('error'))
    target.dispatchEvent(new MessageEvent('messageerror'))

    expect(externalErrorListener).toHaveBeenCalledTimes(1)
    expect(ctx.signal.aborted).toBe(false)
    expect(errors.map(error => error.kind)).toEqual(['fatal', 'messageerror'])

    // Context still sends outbound messages after non-aborting errors.
    const pingEvent = defineEventa<string>('test-shared-worker-ping')
    await ctx.emit(pingEvent, 'still-alive')
    expect(postMessage).toHaveBeenCalledTimes(1)

    dispose()
  })
})
