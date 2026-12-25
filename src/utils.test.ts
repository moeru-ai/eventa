import { describe, expect, it, vi } from 'vitest'

import { isAsyncIterable, isReadableStream, toAsyncIterable } from './utils'

describe('utils', () => {
  describe('isAsyncIterable', () => {
    it('returns true for async iterables', () => {
      async function* generator() {
        yield 1
      }

      expect(isAsyncIterable(generator())).toBe(true)
    })

    it('returns false for non-async-iterables', () => {
      expect(isAsyncIterable(null)).toBe(false)
      expect(isAsyncIterable(undefined)).toBe(false)
      expect(isAsyncIterable(123)).toBe(false)
      expect(isAsyncIterable('value')).toBe(false)
      expect(isAsyncIterable([1, 2, 3])).toBe(false)
      expect(isAsyncIterable({})).toBe(false)
    })

    it('returns true when Symbol.asyncIterator exists on an object', () => {
      const value = { [Symbol.asyncIterator]: 123 } as const
      expect(isAsyncIterable(value)).toBe(true)
    })
  })

  describe('isReadableStream', () => {
    it('returns true for ReadableStream instances', () => {
      const stream = new ReadableStream<number>({
        start(controller) {
          controller.enqueue(1)
          controller.close()
        },
      })

      expect(isReadableStream(stream)).toBe(true)
    })

    it('returns true for objects with a getReader function', () => {
      const value = { getReader: () => ({}) }
      expect(isReadableStream(value)).toBe(true)
    })

    it('returns false for non-stream values', () => {
      expect(isReadableStream(null)).toBe(false)
      expect(isReadableStream(undefined)).toBe(false)
      expect(isReadableStream(123)).toBe(false)
      expect(isReadableStream('stream')).toBe(false)
      expect(isReadableStream({})).toBe(false)
      expect(isReadableStream({ getReader: 123 })).toBe(false)
    })
  })

  describe('toAsyncIterable', () => {
    it('returns an existing AsyncIterable unchanged', async () => {
      async function* generator() {
        yield 'a'
        yield 'b'
      }

      const source = generator()
      const iterable = toAsyncIterable(source)
      expect(iterable).toBe(source)

      const seen: string[] = []
      for await (const item of iterable) {
        seen.push(item)
      }
      expect(seen).toEqual(['a', 'b'])
    })

    it('iterates a ReadableStream via getReader when Symbol.asyncIterator is missing and releases lock', async () => {
      const proto = ReadableStream.prototype as unknown as Record<PropertyKey, unknown>
      const descriptor = Object.getOwnPropertyDescriptor(proto, Symbol.asyncIterator)
      delete proto[Symbol.asyncIterator]

      try {
        const onCancel = vi.fn()
        const stream = new ReadableStream<number>({
          start(controller) {
            controller.enqueue(1)
            controller.enqueue(2)
            controller.enqueue(3)
            controller.close()
          },
          cancel: onCancel,
        })

        const seen: number[] = []
        for await (const item of toAsyncIterable(stream)) {
          seen.push(item)
        }

        expect(seen).toEqual([1, 2, 3])
        expect(stream.locked).toBe(false)
        expect(onCancel).not.toHaveBeenCalled()
      }
      finally {
        if (descriptor) {
          Object.defineProperty(proto, Symbol.asyncIterator, descriptor)
        }
      }
    })

    it('falls back to getReader when Symbol.asyncIterator is shadowed with undefined', async () => {
      const stream = new ReadableStream<string>({
        start(controller) {
          controller.enqueue('x')
          controller.enqueue('y')
          controller.close()
        },
      })
      Object.defineProperty(stream, Symbol.asyncIterator, {
        configurable: true,
        writable: true,
        value: undefined,
      })

      const seen: string[] = []
      for await (const item of toAsyncIterable(stream)) {
        seen.push(item)
      }

      expect(seen).toEqual(['x', 'y'])
      expect(stream.locked).toBe(false)
    })

    it('cancels the reader and releases the lock on early break', async () => {
      const proto = ReadableStream.prototype as unknown as Record<PropertyKey, unknown>
      const descriptor = Object.getOwnPropertyDescriptor(proto, Symbol.asyncIterator)
      delete proto[Symbol.asyncIterator]

      try {
        const onCancel = vi.fn()
        const stream = new ReadableStream<number>({
          start(controller) {
            controller.enqueue(1)
            controller.enqueue(2)
            controller.enqueue(3)
            controller.close()
          },
          cancel: onCancel,
        })

        const seen: number[] = []
        for await (const item of toAsyncIterable(stream)) {
          seen.push(item)
          if (item === 2) {
            break
          }
        }

        expect(seen).toEqual([1, 2])
        expect(onCancel).toHaveBeenCalledTimes(1)
        expect(stream.locked).toBe(false)
      }
      finally {
        if (descriptor) {
          Object.defineProperty(proto, Symbol.asyncIterator, descriptor)
        }
      }
    })

    it('cancels the reader and releases the lock when the loop body throws', async () => {
      const proto = ReadableStream.prototype as unknown as Record<PropertyKey, unknown>
      const descriptor = Object.getOwnPropertyDescriptor(proto, Symbol.asyncIterator)
      delete proto[Symbol.asyncIterator]

      try {
        const onCancel = vi.fn()
        const stream = new ReadableStream<number>({
          start(controller) {
            controller.enqueue(1)
            controller.enqueue(2)
            controller.close()
          },
          cancel: onCancel,
        })
        const consumerError = new Error('consumer failed')

        await expect((async () => {
          for await (const item of toAsyncIterable(stream)) {
            if (item === 1) {
              throw consumerError
            }
          }
        })()).rejects.toBe(consumerError)

        expect(onCancel).toHaveBeenCalledTimes(1)
        expect(stream.locked).toBe(false)
      }
      finally {
        if (descriptor) {
          Object.defineProperty(proto, Symbol.asyncIterator, descriptor)
        }
      }
    })

    it('propagates stream errors and releases the lock without calling cancel', async () => {
      const proto = ReadableStream.prototype as unknown as Record<PropertyKey, unknown>
      const descriptor = Object.getOwnPropertyDescriptor(proto, Symbol.asyncIterator)
      delete proto[Symbol.asyncIterator]

      try {
        const onCancel = vi.fn()
        const streamError = new Error('stream failed')
        let pulls = 0
        const stream = new ReadableStream<number>({
          pull(controller) {
            pulls += 1
            if (pulls === 1) {
              controller.enqueue(1)
              return
            }
            controller.error(streamError)
          },
          cancel: onCancel,
        })

        const seen: number[] = []
        await expect((async () => {
          for await (const item of toAsyncIterable(stream)) {
            seen.push(item)
          }
        })()).rejects.toBe(streamError)

        expect(seen).toEqual([1])
        expect(onCancel).not.toHaveBeenCalled()
        expect(stream.locked).toBe(false)
      }
      finally {
        if (descriptor) {
          Object.defineProperty(proto, Symbol.asyncIterator, descriptor)
        }
      }
    })

    it('throws TypeError for non-iterable, non-stream values', () => {
      expect(() => toAsyncIterable({} as unknown as AsyncIterable<unknown>)).toThrow(TypeError)
    })
  })
})
