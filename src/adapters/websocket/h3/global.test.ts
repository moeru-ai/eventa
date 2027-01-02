import type { Hooks, Message } from 'crossws'

import type { Eventa } from '../../../eventa'

import { plugin as ws } from 'crossws/server'
import { defineWebSocketHandler, H3, serve } from 'h3'
import { describe, expect, it, vi } from 'vitest'

import { defineEventa, defineInvoke, defineInvokeEventa, defineInvokeHandler, defineStreamInvoke, defineStreamInvokeHandler } from '../../../'
import { createUntil, randomBetween } from '../../../utils'
import { createContext } from '../native'
import { createGlobalContext, wsConnectedEvent, wsDisconnectedEvent, wsErrorEvent } from './global'

describe('h3 websocket adapter', { timeout: 2000 }, async () => {
  it('should create a h3 ws adapter and handle events with native', async (testCtx) => {
    const port = randomBetween(40000, 50000)
    const { websocketHandlers, context: ctx } = createGlobalContext()
    const app = new H3()
    app.get('/ws', defineWebSocketHandler(websocketHandlers))

    {
      const server = serve(app, {
        port,
        plugins: [ws({
          resolve: async (req) => {
            const response = (await app.fetch(req)) as Response & { crossws: Partial<Hooks> }
            return response.crossws
          },
        })],
      })
      testCtx.onTestFinished(() => {
        server.close()
      })
    }

    const opened = createUntil<void>()
    const wsConn = new WebSocket(`ws://localhost:${port}/ws`)
    wsConn.onopen = () => opened.handler()
    await opened.promise
    expect(wsConn.readyState).toBe(WebSocket.OPEN)

    const helloEvent = defineEventa<{ result: string }>('hello')

    const untilHelloEventTriggered1 = createUntil<void>()
    const handleHello = vi.fn()

    ctx.on(helloEvent, (payload, options) => {
      handleHello(payload, options)
      untilHelloEventTriggered1.handler()
    })

    // Native send
    wsConn.send(JSON.stringify({
      deliveryId: 'h3-native-inbound-delivery',
      hopsRemaining: 32,
      eventa: {
        id: helloEvent.id,
        type: helloEvent.type,
        body: { result: 'Hello' },
      },
    }))
    // Context passive send
    ctx.emit(helloEvent, { result: 'Hello' }, { raw: { message: { } as Message } })

    await untilHelloEventTriggered1.promise
    wsConn.close()

    expect(handleHello).toHaveBeenCalledTimes(1)
    expect(handleHello.mock.calls[0][0]).toEqual({ id: helloEvent.id, type: helloEvent.type, body: { result: 'Hello' } })
    expect(handleHello.mock.calls[0][1]).toBeTypeOf('object')
    expect(handleHello.mock.calls[0][1].raw).toBeTypeOf('object')
    expect(handleHello.mock.calls[0][1].raw).toHaveProperty('message')
  })

  it('should create a h3 ws adapter and handle events with context', async (testCtx) => {
    const port = randomBetween(40000, 50000)
    const { websocketHandlers, context: ctx } = createGlobalContext()
    const app = new H3()
    app.get('/ws', defineWebSocketHandler(websocketHandlers))

    {
      const server = serve(app, {
        port,
        plugins: [ws({
          resolve: async (req) => {
            const response = (await app.fetch(req)) as Response & { crossws: Partial<Hooks> }
            return response.crossws
          },
        })],
      })
      testCtx.onTestFinished(() => {
        server.close()
      })
    }

    const opened = createUntil<void>()
    const wsConn = new WebSocket(`ws://localhost:${port}/ws`)
    wsConn.onopen = () => opened.handler()
    await opened.promise
    expect(wsConn.readyState).toBe(WebSocket.OPEN)

    const helloEvent = defineEventa<{ result: string }>('hello')

    const untilHelloEventTriggered1 = createUntil<void>()
    const handleHello = vi.fn()

    ctx.on(helloEvent, (payload, options) => {
      handleHello(payload, options)
      untilHelloEventTriggered1.handler()
    })

    // Context passive send
    ctx.emit(helloEvent, { result: 'Hello' }, { raw: { message: { } as Message } })

    await untilHelloEventTriggered1.promise
    wsConn.close()

    expect(handleHello).toHaveBeenCalledTimes(1)
    expect(handleHello.mock.calls[0][0]).toEqual({ id: helloEvent.id, type: helloEvent.type, body: { result: 'Hello' } })
    expect(handleHello.mock.calls[0][1]).toBeTypeOf('object')
    expect(handleHello.mock.calls[0][1].raw).toBeTypeOf('object')
    expect(handleHello.mock.calls[0][1].raw).toHaveProperty('message')
  })

  it('should handle connection lifecycle events', async (testCtx) => {
    const port = randomBetween(40000, 50000)
    const { websocketHandlers, context: ctx } = createGlobalContext()
    const app = new H3()
    app.get('/ws', defineWebSocketHandler(websocketHandlers))

    {
      const server = serve(app, {
        port,
        plugins: [ws({
          resolve: async (req) => {
            const response = (await app.fetch(req)) as Response & { crossws: Partial<Hooks> }
            return response.crossws
          },
        })],
      })
      testCtx.onTestFinished(() => {
        server.close()
      })
    }

    const onConnect = vi.fn()
    const onError = vi.fn()
    const onDisconnect = vi.fn()

    const untilDisconnected = createUntil<void>()

    ctx.on(wsConnectedEvent, onConnect)
    ctx.on(wsErrorEvent, onError)
    ctx.on(wsDisconnectedEvent, (payload) => {
      onDisconnect(payload)
      untilDisconnected.handler()
    })

    const opened = createUntil<void>()
    const wsConn = new WebSocket(`ws://localhost:${port}/ws`)
    wsConn.onopen = () => opened.handler()
    await opened.promise
    expect(wsConn.readyState).toBe(WebSocket.OPEN)

    expect(onConnect).toHaveBeenCalledOnce()
    expect(onConnect.mock.calls[0][0]).toBeTypeOf('object')

    const connectData = onConnect.mock.calls[0][0] as Eventa<{ id: string }>

    expect(connectData.id).toBeTypeOf('string')
    expect(connectData.body).toBeTypeOf('object')
    expect(connectData.body?.id).not.equal('')

    const error = new Error('test error')
    ctx.emit(wsErrorEvent, { error })

    expect(onError).toHaveBeenCalledOnce()
    expect(onError.mock.calls[0][0]).toBeTypeOf('object')

    const errorData = onError.mock.calls[0][0] as Eventa<{ error: unknown }>

    expect(errorData.id).toBe(wsErrorEvent.id)
    expect(errorData.body).toMatchObject({ error })

    wsConn.close()
    await untilDisconnected.promise

    expect(onDisconnect).toHaveBeenCalledOnce()
    expect(onDisconnect.mock.calls[0][0]).toBeTypeOf('object')

    const disconnectData = onDisconnect.mock.calls[0][0] as Eventa<{ id: string }>

    expect(disconnectData.id).toBe(wsDisconnectedEvent.id)
    expect(disconnectData.body).toBeTypeOf('object')
    expect(disconnectData.body?.id).toBe(connectData.body?.id)
  })

  it('routes RPC responses, errors, and streams only to the requesting peer while keeping explicit broadcasts global', async (testCtx) => {
    const port = randomBetween(40000, 50000)
    const { websocketHandlers, context: ctx } = createGlobalContext()
    const app = new H3()
    app.get('/ws', defineWebSocketHandler(websocketHandlers))

    const server = serve(app, {
      port,
      plugins: [ws({
        resolve: async (req) => {
          const response = (await app.fetch(req)) as Response & { crossws: Partial<Hooks> }
          return response.crossws
        },
      })],
    })
    testCtx.onTestFinished(() => {
      server.close()
    })

    const connectClient = async () => {
      const opened = createUntil<void>()
      const rawFrames: string[] = []
      const socket = new WebSocket(`ws://localhost:${port}/ws`)
      socket.onopen = () => opened.handler()
      await opened.promise
      testCtx.onTestFinished(() => {
        socket.close()
      })
      const { context: clientCtx } = createContext(socket)
      const originalOnMessage = socket.onmessage
      socket.onmessage = (event) => {
        rawFrames.push(String(event.data))
        originalOnMessage?.call(socket, event)
      }
      return { socket, clientCtx, rawFrames }
    }

    const clientA = await connectClient()
    const clientB = await connectClient()
    // Clear any connection-time frames before assertions.
    await new Promise(resolve => setTimeout(resolve, 20))
    clientA.rawFrames.length = 0
    clientB.rawFrames.length = 0

    // 1. Unary RPC reply and peer identity preservation
    const secretRpc = defineInvokeEventa<{ secret: string }, { tenant: string }>('test:h3:global:secret-rpc')
    const seenPeerIds: Array<string | undefined> = []
    defineInvokeHandler(ctx, secretRpc, (req, options) => {
      seenPeerIds.push(options?.raw?.peer?.id)
      return { secret: `secret-for-${req.tenant}` }
    })

    const res = await defineInvoke(clientA.clientCtx, secretRpc)({ tenant: 'alpha' })
    expect(res).toEqual({ secret: 'secret-for-alpha' })
    expect(seenPeerIds).toHaveLength(1)
    expect(seenPeerIds[0]).toBeTruthy()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(clientB.rawFrames).toEqual([])

    // 2. RPC error reply stays private to the caller
    const failingRpc = defineInvokeEventa<string, string, { code: string }>('test:h3:global:failing-rpc')
    defineInvokeHandler(ctx, failingRpc, () => {
      throw Object.assign(new Error('tenant-alpha-private-error'), { code: 'TENANT_ALPHA_ONLY' })
    })

    await expect(defineInvoke(clientA.clientCtx, failingRpc)('go')).rejects.toMatchObject({ code: 'TENANT_ALPHA_ONLY' })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(clientB.rawFrames).toEqual([])

    // 3. Stream RPC chunks and stream-end stay private to the caller
    const streamRpc = defineInvokeEventa<string, string>('test:h3:global:stream-rpc')
    defineStreamInvokeHandler(ctx, streamRpc, async function* (req) {
      yield `${req}:chunk-1`
      yield `${req}:chunk-2`
    })

    const receivedChunks: string[] = []
    for await (const chunk of defineStreamInvoke(clientA.clientCtx, streamRpc)('alpha')) {
      receivedChunks.push(chunk)
    }
    expect(receivedChunks).toEqual(['alpha:chunk-1', 'alpha:chunk-2'])
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(clientB.rawFrames).toEqual([])

    // 4. Unscoped ReceiveEvent emit without raw.peer must never broadcast
    await ctx.emit(
      { ...secretRpc.receiveEvent, id: `${secretRpc.receiveEvent.id}-unscoped` },
      { invokeId: 'unscoped', content: { secret: 'must-not-leak' } },
    )
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(clientB.rawFrames).toEqual([])

    // 5. Explicit broadcast events still reach every connected peer
    const announcement = defineEventa<{ text: string }>('test:h3:global:announcement')
    const aGot = createUntil<{ text: string }>()
    const bGot = createUntil<{ text: string }>()
    clientA.clientCtx.on(announcement, event => aGot.handler(event.body!))
    clientB.clientCtx.on(announcement, event => bGot.handler(event.body!))

    await ctx.emit(announcement, { text: 'public-update' })
    await expect(aGot.promise).resolves.toEqual({ text: 'public-update' })
    await expect(bGot.promise).resolves.toEqual({ text: 'public-update' })
  })
})
