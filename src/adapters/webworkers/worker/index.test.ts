/// <reference types="vitest" />

import { describe, expect, it, vi } from 'vitest'

import { createContext as createMainContext } from '..'
import { defineEventa } from '../../../eventa'
import { defineInvoke, defineInvokeHandler } from '../../../invoke'
import { defineInvokeEventa } from '../../../invoke-shared'
import { createContext as createWorkerContext, workerErrorEvent } from './index'

describe('web workers (worker side)', () => {
  it('preserves existing handlers, ignores foreign messages, and reports malformed envelopes', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const target = new EventTarget()
      const postMessage = vi.fn()
      const messagePort = Object.assign(target, {
        postMessage,
        terminate: vi.fn(),
        onmessage: null,
        onerror: null,
        onmessageerror: null,
      }) as unknown as Omit<Worker, 'close' | 'start'>

      const existingOnMessage = vi.fn()
      const existingOnError = vi.fn()
      messagePort.onmessage = existingOnMessage
      messagePort.onerror = existingOnError

      const { context: ctx, dispose } = createWorkerContext({ messagePort })

      expect(messagePort.onmessage).toBe(existingOnMessage)
      expect(messagePort.onerror).toBe(existingOnError)

      const errors: Array<{ kind: string, error: Error }> = []
      ctx.on(workerErrorEvent, (event) => {
        if (event.body) {
          errors.push(event.body)
        }
      })

      target.dispatchEvent(new MessageEvent('message', { data: { t: 'q', i: '1', m: 'ping', a: [] } }))
      target.dispatchEvent(new MessageEvent('message', { data: 'hello' }))
      expect(errors).toEqual([])
      expect(consoleErrorSpy).not.toHaveBeenCalled()

      target.dispatchEvent(new MessageEvent('message', { data: { __eventa: true, broken: true } }))
      expect(errors).toHaveLength(1)
      expect(errors[0].kind).toBe('parse')
      expect(postMessage).not.toHaveBeenCalled()

      expect(typeof dispose).toBe('function')
      dispose()
    }
    finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it('works with MessagePort on both sides by calling start() and cleans up on dispose', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { port1, port2 } = new MessageChannel()
      const mainAdapter = createMainContext(port1)
      const workerAdapter = createWorkerContext({ messagePort: port2 })

      const mainErrors: unknown[] = []
      const workerErrors: unknown[] = []
      mainAdapter.context.on(workerErrorEvent, event => mainErrors.push(event.body))
      workerAdapter.context.on(workerErrorEvent, event => workerErrors.push(event.body))

      // Foreign message over the same MessagePort is ignored by Eventa and received by another listener.
      const foreignReceived = new Promise<unknown>((resolve) => {
        port2.addEventListener('message', (event: MessageEvent) => {
          if (event.data?.protocol === 'other') {
            resolve(event.data)
          }
        })
      })
      port1.postMessage({ protocol: 'other', value: 123 })
      expect(await foreignReceived).toEqual({ protocol: 'other', value: 123 })

      const invokeEvents = defineInvokeEventa<{ output: string }, { input: string }>('test-message-port-invoke')
      defineInvokeHandler(workerAdapter.context, invokeEvents, ({ input }) => ({ output: `Port received: ${input}` }))

      const invoke = defineInvoke(mainAdapter.context, invokeEvents)
      const res = await invoke({ input: 'hello port' })
      expect(res.output).toBe('Port received: hello port')
      expect(mainErrors).toEqual([])
      expect(workerErrors).toEqual([])
      expect(consoleErrorSpy).not.toHaveBeenCalled()

      expect(typeof mainAdapter.dispose).toBe('function')
      expect(typeof workerAdapter.dispose).toBe('function')

      const inboundAfterDispose = defineEventa<string>('test-port-after-dispose')
      const afterDisposeHandler = vi.fn()
      workerAdapter.context.on(inboundAfterDispose, afterDisposeHandler)

      workerAdapter.dispose()
      await mainAdapter.context.emit(inboundAfterDispose, 'should-not-arrive')
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(afterDisposeHandler).not.toHaveBeenCalled()

      mainAdapter.dispose()
      port1.close()
      port2.close()
    }
    finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it('keeps worker-side invokes alive on errors when abortOnError is false', async () => {
    const target = new EventTarget()
    const postMessage = vi.fn()
    const messagePort = Object.assign(target, {
      postMessage,
      terminate: vi.fn(),
      onmessage: null,
      onerror: null,
      onmessageerror: null,
    }) as unknown as Omit<Worker, 'close' | 'start'>

    const { context: ctx, dispose } = createWorkerContext({ messagePort, abortOnError: false })
    const errors: Array<{ kind: string, error: Error }> = []
    ctx.on(workerErrorEvent, (event) => {
      if (event.body) {
        errors.push(event.body)
      }
    })

    target.dispatchEvent(new Event('error'))
    target.dispatchEvent(new MessageEvent('messageerror'))

    expect(ctx.signal.aborted).toBe(false)
    expect(errors.map(error => error.kind)).toEqual(['fatal', 'messageerror'])

    const pingEvent = defineEventa<string>('test-worker-self-ping')
    await ctx.emit(pingEvent, 'still-alive')
    expect(postMessage).toHaveBeenCalledTimes(1)

    dispose()
  })

  it('dispose removes all worker-side listeners, stops sending, and aborts pending invokes', async () => {
    const target = new EventTarget()
    const postMessage = vi.fn()
    const addSpy = vi.spyOn(target, 'addEventListener')
    const removeSpy = vi.spyOn(target, 'removeEventListener')
    const messagePort = Object.assign(target, {
      postMessage,
      terminate: vi.fn(),
      onmessage: null,
      onerror: null,
      onmessageerror: null,
    }) as unknown as Omit<Worker, 'close' | 'start'>

    const { context: ctx, dispose } = createWorkerContext({ messagePort })
    const invokeEvents = defineInvokeEventa<string, string>('test-worker-dispose-invoke')
    const invoke = defineInvoke(ctx, invokeEvents)
    const pending = invoke('hello')
    postMessage.mockClear()

    dispose(new Error('worker disposed'))
    dispose()

    await expect(pending).rejects.toThrow('worker disposed')
    expect(removeSpy).toHaveBeenCalledTimes(addSpy.mock.calls.length)

    const outboundEvent = defineEventa<string>('test-worker-after-dispose')
    await ctx.emit(outboundEvent, 'ignored')
    expect(postMessage).not.toHaveBeenCalled()
  })
})
