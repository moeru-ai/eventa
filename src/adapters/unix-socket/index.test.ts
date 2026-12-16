import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { connect, createServer, unixSocketDisconnectedEvent } from '.'
import { defineInvoke, defineInvokeHandler } from '../../invoke'
import { defineInvokeEventa } from '../../invoke-shared'
import { defineStreamInvoke, defineStreamInvokeHandler } from '../../stream'

async function createSocketPath() {
  const directory = await mkdtemp(join(tmpdir(), 'eventa-unix-socket-'))
  return { directory, path: join(directory, 'eventa.sock') }
}

describe('unix socket adapter', () => {
  it('routes unary and streaming invokes across a Unix socket', async () => {
    const { directory, path } = await createSocketPath()
    const unary = defineInvokeEventa<{ output: string }, { input: string }>('unix-socket:unary')
    const stream = defineInvokeEventa<number, number>('unix-socket:stream')
    let serverConnectionReady!: () => void
    const serverConnection = new Promise<void>((resolve) => {
      serverConnectionReady = resolve
    })
    const server = await createServer(path, ({ context }) => {
      defineInvokeHandler(context, unary, ({ input }) => ({ output: input.toUpperCase() }))
      defineStreamInvokeHandler(context, stream, async function* (count) {
        for (let value = 1; value <= count; value++)
          yield value
      })
      serverConnectionReady()
    })
    const client = await connect(path)

    try {
      await serverConnection
      await expect(defineInvoke(client.context, unary)({ input: 'hello' })).resolves.toEqual({ output: 'HELLO' })
      const received: number[] = []
      for await (const value of defineStreamInvoke(client.context, stream)(3))
        received.push(value)
      expect(received).toEqual([1, 2, 3])
    }
    finally {
      client.dispose()
      await server.close()
      await rm(directory, { force: true, recursive: true })
    }
  })

  it('aborts pending invokes when the peer disconnects', async () => {
    const { directory, path } = await createSocketPath()
    const pending = defineInvokeEventa<void, void>('unix-socket:pending')
    let serverConnectionReady!: () => void
    const serverConnection = new Promise<void>((resolve) => {
      serverConnectionReady = resolve
    })
    const server = await createServer(path, ({ context, dispose }) => {
      defineInvokeHandler(context, pending, async () => new Promise<void>(() => {}))
      serverConnectionReady()
      setTimeout(() => dispose(new Error('peer closed')), 0)
    })
    const client = await connect(path)
    const disconnected = vi.fn()
    client.context.on(unixSocketDisconnectedEvent, disconnected)

    try {
      await serverConnection
      await expect(defineInvoke(client.context, pending)()).rejects.toThrow(/Unix socket/i)
      expect(disconnected).toHaveBeenCalledOnce()
    }
    finally {
      client.dispose()
      await server.close()
      await rm(directory, { force: true, recursive: true })
    }
  })

  it('completes invokes larger than the socket highWaterMark without disposing the connection', async () => {
    const { directory, path } = await createSocketPath()
    const echo = defineInvokeEventa<{ length: number, head: string, tail: string }, { payload: string }>('unix-socket:large')
    let serverConnectionReady!: () => void
    const serverConnection = new Promise<void>((resolve) => {
      serverConnectionReady = resolve
    })
    const server = await createServer(path, ({ context }) => {
      defineInvokeHandler(context, echo, ({ payload }) => ({
        length: payload.length,
        head: payload.slice(0, 8),
        tail: payload.slice(-8),
      }))
      serverConnectionReady()
    })
    const client = await connect(path)
    const disconnected = vi.fn()
    client.context.on(unixSocketDisconnectedEvent, disconnected)

    try {
      await serverConnection
      const invokeEcho = defineInvoke(client.context, echo)
      // 192 KiB exceeds Node.js net.Socket default writableHighWaterMark (64 KiB)
      // while staying well within DEFAULT_MAX_FRAME_BYTES (1 MiB).
      const largePayload = `HEAD${'a'.repeat(192 * 1024)}TAIL`
      await expect(invokeEcho({ payload: largePayload })).resolves.toEqual({
        length: largePayload.length,
        head: 'HEADaaaa',
        tail: 'aaaaTAIL',
      })

      // Also verify a burst of concurrent writes exceeding highWaterMark succeeds.
      const chunk = 'b'.repeat(32 * 1024)
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, index) => invokeEcho({ payload: `${index}-${chunk}` })),
      )
      expect(results.map(result => result.length)).toEqual(Array.from({ length: 8 }, (_, index) => `${index}-${chunk}`.length))
      expect(disconnected).not.toHaveBeenCalled()
    }
    finally {
      client.dispose()
      await server.close()
      await rm(directory, { force: true, recursive: true })
    }
  })

  it('rejects and disconnects when an outbound frame exceeds maxFrameBytes', async () => {
    const { directory, path } = await createSocketPath()
    const echo = defineInvokeEventa<{ length: number }, { payload: string }>('unix-socket:oversize')
    let serverConnectionReady!: () => void
    const serverConnection = new Promise<void>((resolve) => {
      serverConnectionReady = resolve
    })
    const server = await createServer(path, ({ context }) => {
      defineInvokeHandler(context, echo, ({ payload }) => ({ length: payload.length }))
      serverConnectionReady()
    })
    const client = await connect(path, { maxFrameBytes: 1024 })

    try {
      await serverConnection
      await expect(defineInvoke(client.context, echo)({ payload: 'x'.repeat(2048) })).rejects.toThrow(/Unix socket/i)
    }
    finally {
      client.dispose()
      await server.close()
      await rm(directory, { force: true, recursive: true })
    }
  })
})
