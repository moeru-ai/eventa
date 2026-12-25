import type { InvokeFunction, InvokeFunctionMap } from './invoke'

import { sleep } from '@moeru/std/sleep'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import { pipeChannel } from './channel'
import { createContext } from './context'
import { defineInvoke, defineInvokeHandler, defineInvokeHandlers, defineInvokes, undefineInvokeHandler } from './invoke'
import { defineInvokeEventa } from './invoke-shared'

describe('invoke', () => {
  it('should handle request-response pattern', async () => {
    const ctx = createContext()
    const events = defineInvokeEventa<{ id: string }, { name: string, age: number }>()

    defineInvokeHandler(ctx, events, ({ name, age }) => ({
      id: `${name}-${age}`,
    }))

    const invoke = defineInvoke(ctx, events)

    const result = await invoke({ name: 'alice', age: 25 })
    expect(result).toEqual({ id: 'alice-25' })
  })

  it('should support lazy context with sync factory', async () => {
    const ctx = createContext()
    const events = defineInvokeEventa<{ id: string }, { name: string, age: number }>()
    const getCtx = vi.fn(() => ctx)

    defineInvokeHandler(ctx, events, ({ name, age }) => ({
      id: `${name}-${age}`,
    }))

    const invoke = defineInvoke(getCtx, events)

    const result = await invoke({ name: 'alice', age: 25 })
    expect(result).toEqual({ id: 'alice-25' })
    expect(getCtx).toHaveBeenCalledTimes(1)
  })

  it('should support lazy context with async factory', async () => {
    const ctx = createContext()
    const events = defineInvokeEventa<{ id: string }, { name: string, age: number }>()
    const getCtx = vi.fn(async () => ctx)

    defineInvokeHandler(ctx, events, ({ name, age }) => ({
      id: `${name}-${age}`,
    }))

    const invoke = defineInvoke(getCtx, events)

    const result = await invoke({ name: 'alice', age: 25 })
    expect(result).toEqual({ id: 'alice-25' })
    expect(getCtx).toHaveBeenCalledTimes(1)
  })

  it('should handle request-response pattern with error', async () => {
    const ctx = createContext()
    const events = defineInvokeEventa<{ id: string }, { name: string, age: number }>()

    defineInvokeHandler(ctx, events, ({ name, age }) => {
      throw new Error(`Error processing request for ${name} aged ${age}`)
    })

    const invoke = defineInvoke(ctx, events)

    await expect(invoke({ name: 'alice', age: 25 })).rejects.toThrowError('Error processing request for alice aged 25')
  })

  it('should reject with the same error emitted in receiveEventError payload', async () => {
    const ctx = createContext()
    const events = defineInvokeEventa<void, void>()
    const emittedError = new Error('invoke handler failed')

    defineInvokeHandler(ctx, events, () => {
      throw emittedError
    })

    const invoke = defineInvoke(ctx, events)

    await expect(invoke()).rejects.toBe(emittedError)
  })

  it('should abort invoke and notify handler', async () => {
    const ctx = createContext()
    const events = defineInvokeEventa<string, { value: number }>()
    let handlerNotified = false

    defineInvokeHandler(ctx, events, async (_payload, options) => {
      await new Promise<void>((resolve) => {
        options?.abortController?.signal.addEventListener('abort', () => {
          handlerNotified = true
          resolve()
        }, { once: true })
      })

      return 'ok'
    })

    const invoke = defineInvoke(ctx, events)
    const controller = new AbortController()
    const promise = invoke({ value: 1 }, { signal: controller.signal })

    controller.abort('stop')

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    await sleep(0)
    expect(handlerNotified).toBe(true)
  })

  it('should handle multiple concurrent invokes', async () => {
    const ctx = createContext()

    const events = defineInvokeEventa<{ result: number }, { value: number }>()
    defineInvokeHandler(ctx, events, ({ value }) => ({ result: value * 2 }))
    const invoke = defineInvoke(ctx, events)

    const promise1 = invoke({ value: 10 })
    const promise2 = invoke({ value: 20 })
    const promise3 = invoke({ value: 50 })

    const [result1, result2, result3] = await Promise.all([promise1, promise2, promise3])
    expect(result1).toEqual({ result: 20 })
    expect(result2).toEqual({ result: 40 })
    expect(result3).toEqual({ result: 100 })
  })

  it('should register the same handler only once', () => {
    const ctx = createContext()
    const events = defineInvokeEventa<void, void>()

    const handler = vi.fn()

    defineInvokeHandler(ctx, events, handler)
    defineInvokeHandler(ctx, events, handler)

    const invoke = defineInvoke(ctx, events)

    invoke()
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('should remove specific invoke handler via off', () => {
    const ctx = createContext()
    const events = defineInvokeEventa<void, void>()

    const handler = vi.fn()
    const weakHandler = vi.fn()

    defineInvokeHandler(ctx, events, handler)
    const weakOff = defineInvokeHandler(ctx, events, weakHandler)

    const invoke = defineInvoke(ctx, events)

    invoke()
    expect(handler).toHaveBeenCalledTimes(1)
    expect(weakHandler).toHaveBeenCalledTimes(1)

    weakOff()
    invoke()
    expect(handler).toHaveBeenCalledTimes(2)
    expect(weakHandler).toHaveBeenCalledTimes(1)
  })

  it('can register the same handler again after its disposer runs', async () => {
    const ctx = createContext()
    const events = defineInvokeEventa<string, string>('invoke:reregister-handler')
    const handler = vi.fn((value: string) => value.toUpperCase())

    const off = defineInvokeHandler(ctx, events, handler)
    off()
    defineInvokeHandler(ctx, events, handler)

    await expect(defineInvoke(ctx, events)('hello')).resolves.toBe('HELLO')
    expect(handler).toHaveBeenCalledOnce()
  })

  it('does not let a stale duplicate disposer remove a later registration', async () => {
    const ctx = createContext()
    const events = defineInvokeEventa<string, string>('invoke:stale-disposer')
    const handler = vi.fn((value: string) => value.toUpperCase())

    const firstOff = defineInvokeHandler(ctx, events, handler)
    const staleOff = defineInvokeHandler(ctx, events, handler)
    firstOff()
    defineInvokeHandler(ctx, events, handler)
    staleOff()

    await expect(defineInvoke(ctx, events)('hello')).resolves.toBe('HELLO')
    expect(undefineInvokeHandler(ctx, events, handler)).toBe(true)
  })

  it('should remove invoke specific handler via undefineInvokeHandler', () => {
    const ctx = createContext()
    const events = defineInvokeEventa<void, void>()

    const handler = vi.fn()
    const weakHandler = vi.fn()

    defineInvokeHandler(ctx, events, handler)
    defineInvokeHandler(ctx, events, weakHandler)

    const invoke = defineInvoke(ctx, events)

    invoke()
    expect(handler).toHaveBeenCalledTimes(1)
    expect(weakHandler).toHaveBeenCalledTimes(1)

    undefineInvokeHandler(ctx, events, weakHandler)
    invoke()
    expect(handler).toHaveBeenCalledTimes(2)
    expect(weakHandler).toHaveBeenCalledTimes(1)
  })

  it('should remove invoke handlers via undefineInvokeHandler', () => {
    const ctx = createContext()
    const events = defineInvokeEventa<void, void>()

    const handler = vi.fn()
    const weakHandler = vi.fn()

    defineInvokeHandler(ctx, events, handler)
    defineInvokeHandler(ctx, events, weakHandler)

    const invoke = defineInvoke(ctx, events)

    invoke()
    expect(handler).toHaveBeenCalledTimes(1)
    expect(weakHandler).toHaveBeenCalledTimes(1)

    undefineInvokeHandler(ctx, events)
    invoke()
    expect(handler).toHaveBeenCalledTimes(1)
    expect(weakHandler).toHaveBeenCalledTimes(1)
  })

  it('should define invoke handlers in batch', async () => {
    const ctx = createContext()

    const events = {
      double: defineInvokeEventa<number, number>(),
      append: defineInvokeEventa<string, string>(),
    }

    defineInvokeHandlers(ctx, events, {
      double: input => input * 2,
      append: input => `${input}!`,
    })

    const {
      double: invokeDouble,
      append: invokeAppend,
    } = defineInvokes(ctx, events)

    expect(await invokeDouble(5)).toEqual(10)
    expect(await invokeAppend('test')).toEqual('test!')
  })

  it('should support stream input', async () => {
    const ctx = createContext()
    const events = defineInvokeEventa<number, ReadableStream<number>>()

    defineInvokeHandler(ctx, events, async (payload) => {
      const values: number[] = []

      for await (const value of payload) {
        values.push(value)
      }

      return values.reduce((sum, value) => sum + value, 0)
    })

    const invoke = defineInvoke(ctx, events)
    const input = new ReadableStream<number>({
      start(controller) {
        controller.enqueue(1)
        controller.enqueue(2)
        controller.enqueue(3)

        controller.close()
      },
    })

    const result = await invoke(input)
    expect(result).toBe(6)
  })

  // Design: emit a paced request stream (250ms interval, 10 items),
  // abort between item 4 and 5, then assert:
  // - invoke rejects with AbortError
  // - handler sees AbortError from request stream
  // - only 4 items observed
  // - elapsed time falls between 4x and 5x the interval (abort timing)
  it('should abort handler when request stream is aborted', async () => {
    const ctx = createContext()
    const events = defineInvokeEventa<number, ReadableStream<number>>()

    const received: number[] = []
    let handlerNotified = false
    let handlerError: unknown

    defineInvokeHandler(ctx, events, async (payload, options) => {
      options?.abortController?.signal.addEventListener('abort', () => {
        handlerNotified = true
      }, { once: true })

      let sum = 0
      try {
        for await (const value of payload) {
          received.push(value)
          sum += value
        }
      }
      catch (error) {
        handlerError = error
      }

      return sum
    })

    const invoke = defineInvoke(ctx, events)

    const controller = new AbortController()
    const writeIntervalMs = 250
    const totalWrites = 10

    const input = new ReadableStream<number>({
      start(streamController) {
        let count = 0
        const interval = setInterval(() => {
          count += 1
          streamController.enqueue(count)
          if (count >= totalWrites) {
            clearInterval(interval)
            streamController.close()
          }
        }, writeIntervalMs)
      },
      cancel() {
        // no-op: interval will be GC'd once stream is dropped
      },
    })

    const promise = invoke(input, { signal: controller.signal })
    const start = Date.now()
    setTimeout(() => controller.abort('stop'), writeIntervalMs * 4 + 50)

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    const elapsed = Date.now() - start
    await sleep(0)
    expect(handlerNotified).toBe(true)
    expect(handlerError).toMatchObject({ name: 'AbortError' })
    expect(received.length).toBe(4)
    expect(elapsed).toBeGreaterThanOrEqual(writeIntervalMs * 4)
    expect(elapsed).toBeLessThan(writeIntervalMs * 5)
  })

  // ROOT CAUSE:
  //
  // The caller previously ignored the Promise returned by the request emit.
  // An asynchronous edge failure therefore became an unhandled rejection while
  // the invoke Promise waited forever for a response that could never arrive.
  //
  // The caller now rejects from its own request send failure.
  it('rejects when a unary request cannot cross an asynchronous edge', async () => {
    const caller = createContext()
    const handler = createContext()
    const events = defineInvokeEventa<string, string>('invoke:request-send-failure')
    const failure = new Error('request blocked')
    const pipe = pipeChannel(caller, handler, {
      plugins: async () => {
        throw failure
      },
    })

    await expect(defineInvoke(caller, events)('hello')).rejects.toBe(failure)
    pipe.dispose()
  })

  it('rejects when a request-stream frame cannot cross an asynchronous edge', async () => {
    const caller = createContext()
    const handler = createContext()
    const events = defineInvokeEventa<number, ReadableStream<number>>('invoke:request-stream-send-failure')
    const failure = new Error('request chunk blocked')
    const pipe = pipeChannel(caller, handler, {
      plugins: async (event) => {
        if (event.id === events.sendEvent.id) {
          throw failure
        }
      },
    })
    const request = new ReadableStream<number>({
      start(controller) {
        controller.enqueue(1)
        controller.close()
      },
    })

    await expect(defineInvoke(caller, events)(request)).rejects.toBe(failure)
    pipe.dispose()
  })

  // ROOT CAUSE:
  //
  // Request producers previously mapped iterator failures to sendEventAbort.
  // That made handler-side consumers observe cancellation instead of the
  // request error defined by the invoke protocol.
  //
  // The producer now sends the ordered sendEventError frame, and the handler
  // errors the reconstructed request stream with that exact value.
  it('routes a request-source error to the unary handler request stream', async () => {
    const ctx = createContext()
    const events = defineInvokeEventa<number, AsyncIterable<number>, Error, Error>('invoke:request-source-error')
    const failure = new Error('request source failed')
    let handlerError: unknown
    let settleHandler!: () => void
    const handlerSettled = new Promise<void>((resolve) => {
      settleHandler = resolve
    })
    defineInvokeHandler(ctx, events, async (request) => {
      try {
        for await (const _value of request) {
          // Consume until the request producer reports its source error.
        }
      }
      catch (error) {
        handlerError = error
      }
      finally {
        settleHandler()
      }
      return 0
    })
    const request = (async function* () {
      yield 1
      throw failure
    }())

    await expect(defineInvoke(ctx, events)(request)).rejects.toBe(failure)
    await handlerSettled
    expect(handlerError).toBe(failure)
  })

  it('supports streamed requests via for-await when ReadableStream.prototype[Symbol.asyncIterator] is missing', async () => {
    const proto = ReadableStream.prototype as unknown as Record<PropertyKey, unknown>
    const descriptor = Object.getOwnPropertyDescriptor(proto, Symbol.asyncIterator)
    delete proto[Symbol.asyncIterator]

    try {
      const ctx = createContext()
      const events = defineInvokeEventa<number, ReadableStream<number>>('invoke:no-native-async-iterator')
      let receivedStream: ReadableStream<number> | undefined

      defineInvokeHandler(ctx, events, async (payload) => {
        receivedStream = payload
        let sum = 0
        for await (const value of payload) {
          sum += value
        }
        return sum
      })

      const invoke = defineInvoke(ctx, events)
      const input = new ReadableStream<number>({
        start(controller) {
          controller.enqueue(10)
          controller.enqueue(20)
          controller.enqueue(30)
          controller.close()
        },
      })

      expect(await invoke(input)).toBe(60)
      expect(receivedStream).toBeInstanceOf(ReadableStream)
      expect(receivedStream?.locked).toBe(false)
      expect(input.locked).toBe(false)
    }
    finally {
      if (descriptor) {
        Object.defineProperty(proto, Symbol.asyncIterator, descriptor)
      }
    }
  })

  it('releases reader lock on early break and preserves getReader when ReadableStream.prototype[Symbol.asyncIterator] is missing', async () => {
    const proto = ReadableStream.prototype as unknown as Record<PropertyKey, unknown>
    const descriptor = Object.getOwnPropertyDescriptor(proto, Symbol.asyncIterator)
    delete proto[Symbol.asyncIterator]

    try {
      const ctx = createContext()
      const breakEvents = defineInvokeEventa<number[], ReadableStream<number>>('invoke:no-native-async-iterator-break')
      let breakStream: ReadableStream<number> | undefined

      defineInvokeHandler(ctx, breakEvents, async (payload) => {
        breakStream = payload
        const seen: number[] = []
        for await (const value of payload) {
          seen.push(value)
          if (seen.length === 2) {
            break
          }
        }
        return seen
      })

      const input1 = new ReadableStream<number>({
        start(controller) {
          controller.enqueue(1)
          controller.enqueue(2)
          controller.enqueue(3)
          controller.close()
        },
      })

      expect(await defineInvoke(ctx, breakEvents)(input1)).toEqual([1, 2])
      expect(breakStream).toBeInstanceOf(ReadableStream)
      expect(breakStream?.locked).toBe(false)

      const readerEvents = defineInvokeEventa<number[], ReadableStream<number>>('invoke:no-native-async-iterator-reader')
      defineInvokeHandler(ctx, readerEvents, async (payload) => {
        const reader = payload.getReader()
        const seen: number[] = []
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) {
              break
            }
            seen.push(value)
          }
        }
        finally {
          reader.releaseLock()
        }
        return seen
      })

      const input2 = new ReadableStream<number>({
        start(controller) {
          controller.enqueue(4)
          controller.enqueue(5)
          controller.close()
        },
      })

      expect(await defineInvoke(ctx, readerEvents)(input2)).toEqual([4, 5])
    }
    finally {
      if (descriptor) {
        Object.defineProperty(proto, Symbol.asyncIterator, descriptor)
      }
    }
  })

  it('supports AsyncIterable sender and propagates request stream errors when ReadableStream.prototype[Symbol.asyncIterator] is missing', async () => {
    const proto = ReadableStream.prototype as unknown as Record<PropertyKey, unknown>
    const descriptor = Object.getOwnPropertyDescriptor(proto, Symbol.asyncIterator)
    delete proto[Symbol.asyncIterator]

    try {
      const ctx = createContext()
      const events = defineInvokeEventa<number, AsyncIterable<number>>('invoke:no-native-async-iterator-source-error')
      const failure = new Error('stream source failed')
      let handlerError: unknown
      let receivedStream: ReadableStream<number> | undefined
      let settleHandler!: () => void
      const handlerSettled = new Promise<void>((resolve) => {
        settleHandler = resolve
      })

      defineInvokeHandler(ctx, events, async (payload) => {
        receivedStream = payload as unknown as ReadableStream<number>
        try {
          for await (const _value of payload) {
            // Drain until the stream errors.
          }
        }
        catch (error) {
          handlerError = error
        }
        finally {
          settleHandler()
        }
        return 0
      })

      const request = (async function* () {
        yield 1
        throw failure
      }())

      await expect(defineInvoke(ctx, events)(request)).rejects.toBe(failure)
      await handlerSettled
      expect(handlerError).toBe(failure)
      expect(receivedStream).toBeInstanceOf(ReadableStream)
      expect(receivedStream?.locked).toBe(false)
    }
    finally {
      if (descriptor) {
        Object.defineProperty(proto, Symbol.asyncIterator, descriptor)
      }
    }
  })
})

describe('invoke-type-safety', () => {
  it('should maintain type constraints', () => {
    interface UserRequest {
      name: string
      email: string
    }

    interface UserResponse {
      id: string
      created: boolean
    }

    const events = defineInvokeEventa<UserResponse, UserRequest>()
    const serverCtx = createContext()
    const clientCtx = createContext()

    defineInvokeHandler(serverCtx, events, (req: UserRequest): UserResponse => ({
      id: `user-${req.name}`,
      created: true,
    }))

    const invoke = defineInvoke(clientCtx, events)

    expect(typeof invoke).toBe('function')
  })

  it('should return functions with correct types from defineInvoke when Req is a union type', () => {
    interface A { readonly __brand: unique symbol }
    interface B { readonly __brand: unique symbol }
    interface C { readonly __brand: unique symbol }

    const context = createContext()
    const invokeEventa = defineInvokeEventa<C, A | B>()
    const _invoke = defineInvoke(context, invokeEventa)

    type Expected = InvokeFunction<C, A | B, typeof context>
    expectTypeOf<typeof _invoke>().toEqualTypeOf<Expected>()
  })

  it('should return functions with correct types from defineInvoke when Res is a union type', () => {
    interface A { readonly __brand: unique symbol }
    interface B { readonly __brand: unique symbol }
    interface C { readonly __brand: unique symbol }

    const context = createContext()
    const invokeEventa = defineInvokeEventa<A | B, C>()
    const _invoke = defineInvoke(context, invokeEventa)

    type Expected = InvokeFunction<A | B, C, typeof context>
    expectTypeOf<typeof _invoke>().toEqualTypeOf<Expected>()
  })

  it('should keep stream input when Req is a ReadableStream', () => {
    const context = createContext()
    const invokeEventa = defineInvokeEventa<number, ReadableStream<number>>()
    const _invoke = defineInvoke(context, invokeEventa)

    type Expected = InvokeFunction<number, ReadableStream<number>, typeof context>
    expectTypeOf<typeof _invoke>().toEqualTypeOf<Expected>()
  })

  it('should default InvokeFunctionMap context generic and treat optional Req payloads as optional arguments', async () => {
    const ctx = createContext()
    const events = {
      list: defineInvokeEventa<string[], { path?: string } | undefined>('invoke:optional-req'),
      ping: defineInvokeEventa<string>('invoke:void-req'),
    }

    defineInvokeHandlers(ctx, events, {
      list: payload => [payload?.path ?? 'root'],
      ping: () => 'pong',
    })

    const api: InvokeFunctionMap<typeof events> = defineInvokes(ctx, events)
    expect(await api.list()).toEqual(['root'])
    expect(await api.list({ path: '/tmp' })).toEqual(['/tmp'])
    expect(await api.ping()).toBe('pong')
  })
})
