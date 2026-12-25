import type { Hooks } from 'crossws'

import type { PeerContext } from './peer'

import { plugin as ws } from 'crossws/server'
import { defineWebSocketHandler, H3, serve } from 'h3'
import { describe, expect, it, vi } from 'vitest'

import { defineEventa, defineInvoke, defineInvokeEventa, defineInvokeHandler } from '../../../'
import { createUntil, randomBetween } from '../../../utils'
import { createContext } from '../native'
import { createPeerHooks } from './peer'

describe('h3 websocket adapter', { timeout: 2000 }, async () => {
  it('should create a h3 ws adapter and handle events with native', async (testCtx) => {
    const port = randomBetween(40000, 50000)
    const app = new H3()

    const { untilLeastOneConnected, hooks } = createPeerHooks()
    app.get('/ws', defineWebSocketHandler(hooks))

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

    const { context: clientConnContext } = createContext(wsConn)
    const { context: serverPeerContext } = await untilLeastOneConnected

    // Hello
    {
      const helloEvent = defineEventa<{ result: string }>('hello')

      const untilHelloEventTriggered1 = createUntil<void>()
      const handleHello = vi.fn()

      serverPeerContext.on(helloEvent, (payload, options) => {
        handleHello(payload, options)
        untilHelloEventTriggered1.handler()
      })

      clientConnContext.emit(helloEvent, { result: 'Hello' })
      await untilHelloEventTriggered1.promise

      expect(handleHello).toHaveBeenCalledTimes(1)
      expect(handleHello.mock.calls[0][0].type).toEqual(helloEvent.type)
      expect(handleHello.mock.calls[0][0].body).toEqual({ result: 'Hello' })
      expect(handleHello.mock.calls[0][1]).toBeTypeOf('object')
      expect(handleHello.mock.calls[0][1].raw).toBeTypeOf('object')
      expect(handleHello.mock.calls[0][1].raw).toHaveProperty('message')
    }

    {
      const pingEvent = defineEventa('ping')
      const pongEvent = defineEventa('pong')

      const untilPingEventTriggered1 = createUntil<void>()
      const handlePing = vi.fn()
      const untilPongEventTriggered1 = createUntil<void>()
      const handlePong = vi.fn()

      serverPeerContext.on(pingEvent, () => {
        handlePing()
        untilPingEventTriggered1.handler()
        serverPeerContext.emit(pongEvent, undefined)
      })

      clientConnContext.on(pongEvent, () => {
        handlePong()
        untilPongEventTriggered1.handler()
      })

      clientConnContext.emit(pingEvent, undefined)
      await untilPingEventTriggered1.promise
      await untilPongEventTriggered1.promise

      expect(handlePing).toHaveBeenCalledTimes(1)
      expect(handlePong).toHaveBeenCalledTimes(1)
    }

    wsConn.close()
  })

  it('should be able to invoke', async (testCtx) => {
    const port = randomBetween(40000, 50000)
    const app = new H3()

    const { untilLeastOneConnected, hooks } = createPeerHooks()
    app.get('/ws', defineWebSocketHandler(hooks))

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

    const { context: clientConnContext } = createContext(wsConn)
    const { context: serverPeerContext } = await untilLeastOneConnected

    // Client invoke to server
    {
      const events = defineInvokeEventa<Promise<{ output: string }>, { input: number }>()
      const input = defineInvoke(clientConnContext, events)

      defineInvokeHandler(serverPeerContext, events, async (payload) => {
        return { output: String(payload.input) }
      })

      const res = await input({ input: 100 })
      expect(res.output).toEqual('100')
    }

    // Server invoke to client
    {
      const events = defineInvokeEventa<Promise<{ output: string }>, { input: number }>()
      const input = defineInvoke(serverPeerContext, events)

      defineInvokeHandler(clientConnContext, events, async (payload) => {
        return { output: String(payload.input) }
      })

      const res = await input({ input: 500 })
      expect(res.output).toEqual('500')
    }
  })

  // ROOT CAUSE:
  //
  // Before this fix, createPeerContext only wired the `message` hook, leaving
  // `close` and `error` to consumers. A server-side defineInvoke() back to a
  // client would hang forever when that peer disconnected, because nothing
  // aborted the peer's ctx.signal. This mismatched the native ws adapter's
  // self-aborting contract.
  //
  // We fixed this by wiring the `close` / `error` hooks directly in
  // createPeerContext to call ctx.abort(...) in addition to emitting the
  // business event — same shape as native ws onclose/onerror.
  it('issue: rejects pending server-side invoke when peer disconnects', async (testCtx) => {
    const port = randomBetween(40000, 50000)
    const app = new H3()

    const { untilLeastOneConnected, hooks } = createPeerHooks()
    app.get('/ws', defineWebSocketHandler(hooks))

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

    // Intentionally do NOT register a handler on the client side — the server
    // will issue an invoke that has no responder, so the only path out of
    // the pending promise is the disconnect-driven abort.
    createContext(wsConn)
    const { context: serverPeerContext } = await untilLeastOneConnected

    const events = defineInvokeEventa<string, string>('test:peer-abort-cascade')
    const invoke = defineInvoke(serverPeerContext, events)
    const pending = invoke('hello')

    // Drop the client side; crossws will fire the `close` hook on the server
    // peer; createPeerContext.hooks.close calls ctx.abort(...).
    wsConn.close()

    await expect(pending).rejects.toThrowError(/peer disconnected/i)
  })

  it('keeps concurrent peers isolated and aborts only the closed peer', async (testCtx) => {
    const port = randomBetween(40000, 50000)
    const app = new H3()
    const peerEcho = defineInvokeEventa<{ out: string }, { value: string }>('test:h3:multi-peer:echo')
    const serverPing = defineInvokeEventa<string, string>('test:h3:multi-peer:server-ping')
    const connectedPeers: PeerContext[] = []
    const peerBReady = createUntil<PeerContext>()

    const { hooks } = createPeerHooks({
      onContext(peerCtx) {
        const index = connectedPeers.length
        connectedPeers.push(peerCtx)
        defineInvokeHandler(peerCtx.context, peerEcho, req => ({ out: `peer-${index}:${req.value}` }))
        if (index === 1) {
          peerBReady.handler(peerCtx)
        }
      },
    })
    app.get('/ws', defineWebSocketHandler(hooks))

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
      const socket = new WebSocket(`ws://localhost:${port}/ws`)
      socket.onopen = () => opened.handler()
      await opened.promise
      testCtx.onTestFinished(() => {
        socket.close()
      })
      return { socket, ...createContext(socket) }
    }

    const clientA = await connectClient()
    const clientB = await connectClient()
    await peerBReady.promise

    // Both clients must work after clientB opens (regression for overwritten hook slots).
    const resA = await defineInvoke(clientA.context, peerEcho)({ value: 'from-a' })
    const resB = await defineInvoke(clientB.context, peerEcho)({ value: 'from-b' })
    expect(resA).toEqual({ out: 'peer-0:from-a' })
    expect(resB).toEqual({ out: 'peer-1:from-b' })

    // Closing clientA aborts only clientA's pending server-side invoke, leaving clientB healthy.
    const pendingOnA = defineInvoke(connectedPeers[0].context, serverPing)('ping-a')
    defineInvokeHandler(clientB.context, serverPing, req => `ack:${req}`)

    clientA.socket.close()
    await expect(pendingOnA).rejects.toThrowError(/peer disconnected/i)

    const ackB = await defineInvoke(connectedPeers[1].context, serverPing)('ping-b')
    expect(ackB).toBe('ack:ping-b')
    const resBAfterClose = await defineInvoke(clientB.context, peerEcho)({ value: 'still-alive' })
    expect(resBAfterClose).toEqual({ out: 'peer-1:still-alive' })
  })
})
